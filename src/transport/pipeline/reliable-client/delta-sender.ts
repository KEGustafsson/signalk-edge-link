"use strict";

/**
 * Signal K Edge Link - reliable client delta sender.
 *
 * Extracted from the v2 client factory: payload shape helpers, path-latency
 * recording, and the full `sendDelta` send pipeline (sanitize → filter →
 * quantize → throttle → source elision → dedup → encode → compress → encrypt → packet → UDP →
 * retransmit-queue).
 *
 * @module transport/pipeline/reliable-client/delta-sender
 */

import { encryptBinary } from "../../../codec/crypto";
import { encodeDelta } from "../../../codec/path-dictionary";
import {
  filterDeltaPayload,
  quantizeDeltaPayload,
  sanitizeDeltaPayloadForSignalK,
  throttleDeltaPayload,
  type DeltaPayload
} from "../../../codec/delta-sanitizer";
import { dedupDeltaPayload, resetValueDedupState } from "../../../codec/value-dedup";
import { resetPathThrottleState } from "../../../codec/delta-sanitizer";
import { encodeCompactPayload } from "../../../codec/compact-delta";
import {
  elideRepeatedSourcesInPayload,
  resetSourceElision,
  sourceElisionStateFor
} from "../../../codec/source-elision";
import { deltaBuffer, compressPayload, encodeMsgpack } from "../../../codec/compression";
import {
  MAX_SAFE_UDP_PAYLOAD,
  SMART_BATCH_SMOOTHING,
  calculateMaxDeltasPerBatch,
  clampBytesPerDeltaSample
} from "../../../foundation/constants";
import type { Delta } from "../../../foundation/types";
import type { ClientContext } from "./context";
import { udpSendAsync } from "./lifecycle";
import { pruneRetransmitQueue } from "./reliability";
import {
  countFirstTransmission,
  hasHeldPackets,
  holdAfterFailure,
  holdAndFlush
} from "./local-send";

export function isSingleDeltaPayload(deltaPayload: DeltaPayload): deltaPayload is Delta {
  return !Array.isArray(deltaPayload) && Array.isArray((deltaPayload as Delta).updates);
}

export function deltaPayloadItems(deltaPayload: DeltaPayload): Delta[] {
  if (Array.isArray(deltaPayload)) {
    return deltaPayload;
  }
  if (isSingleDeltaPayload(deltaPayload)) {
    return [deltaPayload];
  }
  return Object.values(deltaPayload);
}

export function encodeDeltaPayload(deltaPayload: DeltaPayload): DeltaPayload {
  if (Array.isArray(deltaPayload)) {
    return deltaPayload.map(encodeDelta);
  }
  if (isSingleDeltaPayload(deltaPayload)) {
    return encodeDelta(deltaPayload);
  }
  return Object.fromEntries(
    Object.entries(deltaPayload).map(([key, value]) => [key, encodeDelta(value)])
  );
}

export function recordPathLatencies(ctx: ClientContext, deltaPayload: DeltaPayload): void {
  const monitoringHooks = ctx.mut.monitoringHooks;
  if (!monitoringHooks || !monitoringHooks.pathLatencyTracker) {
    return;
  }

  const now = Date.now();
  const deltas = deltaPayloadItems(deltaPayload);

  for (const delta of deltas) {
    if (!delta || !Array.isArray(delta.updates)) {
      continue;
    }

    for (const update of delta.updates) {
      const timestampMs = update && update.timestamp ? Date.parse(update.timestamp) : NaN;
      if (!Number.isFinite(timestampMs)) {
        continue;
      }

      const latencyMs = Math.max(0, now - timestampMs);
      const values = Array.isArray(update.values) ? update.values : [];
      for (const value of values) {
        if (value && typeof value.path === "string" && value.path.length > 0) {
          monitoringHooks.pathLatencyTracker.record(value.path, latencyMs);
        }
      }
    }
  }
}

/**
 * Apply the outbound delta transforms (sanitize → filter → quantize →
 * throttle → source elision → dedup → path-dictionary) and return the processed payload plus
 * the deduped payload (used for path stats / latency recording), or null when
 * the whole payload is dropped by a sanitize/filter/throttle stage.
 */
function prepareDeltaPayload(
  ctx: ClientContext,
  delta: Delta | Delta[]
): { processed: DeltaPayload; deduped: DeltaPayload } | null {
  const { app, state } = ctx;
  const options = state.options;
  if (!options) {
    return null;
  }

  const sanitizedDelta = sanitizeDeltaPayloadForSignalK(delta);
  if (sanitizedDelta === null) {
    app.debug("sendDelta skipped: no valid Signal K values");
    return null;
  }

  const filteredDelta = filterDeltaPayload(sanitizedDelta, options.pathFilter);
  if (filteredDelta === null) {
    app.debug("sendDelta skipped: all values removed by pathFilter");
    return null;
  }

  const quantizedDelta = quantizeDeltaPayload(filteredDelta, options.pathPrecision);

  const throttledDelta = throttleDeltaPayload(
    quantizedDelta,
    options.pathThrottle,
    ctx.throttleState
  );
  if (throttledDelta === null) {
    app.debug("sendDelta skipped: all values dropped by pathThrottle");
    return null;
  }

  // After filter and throttle, so an update they drop never marks its
  // structured source as sent.
  const elidedDelta = elideRepeatedSourcesInPayload(throttledDelta, sourceElisionStateFor(state));

  const dedupedDelta = options.useValueDedup
    ? dedupDeltaPayload(elidedDelta, ctx.dedupState)
    : elidedDelta;

  const processed = options.usePathDictionary ? encodeDeltaPayload(dedupedDelta) : dedupedDelta;
  return { processed, deduped: dedupedDelta };
}

/** Update the smart-batching rolling average + monitoring after a send. */
function updateSmartBatch(ctx: ClientContext, packetLength: number, sentCount: number): void {
  const { state, metricsApi } = ctx;
  const { metrics } = metricsApi;
  const deltaCount = Math.max(1, sentCount);
  const bytesPerDelta = clampBytesPerDeltaSample(packetLength / deltaCount);

  state.avgBytesPerDelta =
    (1 - SMART_BATCH_SMOOTHING) * state.avgBytesPerDelta + SMART_BATCH_SMOOTHING * bytesPerDelta;
  state.maxDeltasPerBatch = calculateMaxDeltasPerBatch(state.avgBytesPerDelta);

  metrics.smartBatching.avgBytesPerDelta = Math.round(state.avgBytesPerDelta);
  metrics.smartBatching.maxDeltasPerBatch = state.maxDeltasPerBatch;
}

/** Record monitoring capture/inspect/loss hooks for a sent DATA packet. */
function recordSentDataPacket(
  ctx: ClientContext,
  packet: Buffer,
  udpAddress: string,
  udpPort: number
): void {
  const monitoringHooks = ctx.mut.monitoringHooks;
  if (!monitoringHooks) {
    return;
  }
  const rinfo = { address: udpAddress, port: udpPort };
  if (monitoringHooks.packetCapture) {
    monitoringHooks.packetCapture.capture(packet, "send", rinfo);
  }
  if (monitoringHooks.packetInspector) {
    monitoringHooks.packetInspector.inspect(packet, "send", rinfo);
  }
  if (monitoringHooks.packetLossTracker) {
    monitoringHooks.packetLossTracker.record(false);
  }
}

/** Classify and report a sendDelta error to logging/metrics surfaces. */
function reportSendDeltaError(ctx: ClientContext, error: unknown): void {
  const { app, metricsApi } = ctx;
  const { recordError } = metricsApi;
  // `prepareDeltaPayload` has already recorded these values as sent. If the
  // failure happened before the packet was queued (compress/encrypt/encode),
  // nothing will ever carry them, and the cached baseline would silently
  // suppress the same values from the next delta. Resync rather than lose
  // them — the throttle deadband state and the source-elision state record
  // "sent" at the same point and fail the same way, so they reset alongside.
  resetValueDedupState(ctx.dedupState);
  resetPathThrottleState(ctx.throttleState);
  resetSourceElision(ctx.state);
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes("compress")) {
    app.error(`v2 compression error: ${msg}`);
    recordError("compression", `v2 compression error: ${msg}`);
  } else if (msg.includes("encrypt")) {
    app.error(`v2 encryption error: ${msg}`);
    recordError("encryption", `v2 encryption error: ${msg}`);
  } else {
    app.error(`v2 sendDelta error: ${msg}`);
    recordError("general", `v2 sendDelta error: ${msg}`);
  }
}

/**
 * Serialize → compress → encrypt → build the v2 DATA packet. Returns the
 * captured pre-build sequence (buildDataPacket advances it) and the packet.
 */
async function buildDataPacket(
  ctx: ClientContext,
  processedDelta: DeltaPayload,
  serialized: Buffer,
  secretKey: string
): Promise<{ seq: number; packet: Buffer }> {
  const { app, state, metricsApi, packetBuilder, stretchAsciiKey } = ctx;
  const { metrics } = metricsApi;
  const options = state.options!;

  const compressed = await compressPayload(
    serialized,
    options.useMsgpack ?? false,
    options.brotliQuality
  );
  const encrypted = encryptBinary(compressed, secretKey, { stretchAsciiKey });

  // Capture sequence before building (buildDataPacket advances it)
  const seq = packetBuilder.getCurrentSequence();
  const packet = packetBuilder.buildDataPacket(encrypted, {
    compressed: true,
    encrypted: true,
    messagepack: !!options.useMsgpack,
    pathDictionary: !!options.usePathDictionary
  });

  if (packet.length > MAX_SAFE_UDP_PAYLOAD) {
    app.debug(
      `Warning: v2 packet size ${packet.length} bytes exceeds safe MTU (${MAX_SAFE_UDP_PAYLOAD}), may fragment.`
    );
    metrics.smartBatching.oversizedPackets++;
  }
  return { seq, packet };
}

/** Post-send bookkeeping: monitoring, byte counters, queue pruning, batching. */
function recordDataSend(
  ctx: ClientContext,
  seq: number,
  packet: Buffer,
  udpAddress: string,
  udpPort: number,
  sentCount: number
): void {
  const { app, metricsApi, retransmitQueue } = ctx;
  const { metrics } = metricsApi;

  recordSentDataPacket(ctx, packet, udpAddress, udpPort);
  countFirstTransmission(ctx, seq, packet, false);

  // The queue entry is added before the send (see sendDelta) so a failed send
  // stays recoverable; here we only maintain depth and age-pruning.
  metrics.queueDepth = retransmitQueue.getSize();
  pruneRetransmitQueue(ctx, "send");

  updateSmartBatch(ctx, packet.length, sentCount);

  app.debug(`v2 sent: seq=${seq}, ${Math.max(1, sentCount)} deltas, ${packet.length} bytes`);
}

/**
 * Process, serialize and build the DATA packet. Errors here happen before the
 * packet is queued, so they reset the dedup/throttle baselines and rethrow for
 * the batcher to retry.
 */
async function prepareDataPacket(
  ctx: ClientContext,
  delta: Delta | Delta[],
  secretKey: string
): Promise<{ seq: number; packet: Buffer; sentCount: number } | null> {
  const { state, metricsApi } = ctx;
  const { metrics, trackPathStats } = metricsApi;
  try {
    const prepared = prepareDeltaPayload(ctx, delta);
    if (prepared === null || !state.options) {
      return null;
    }
    const { processed: processedDelta, deduped: dedupedDelta } = prepared;

    // Serialize to buffer — compact mode requires msgpack (no gain in JSON)
    const serialized =
      state.options.useCompactDeltas && state.options.useMsgpack
        ? encodeMsgpack(encodeCompactPayload(processedDelta))
        : deltaBuffer(processedDelta, state.options.useMsgpack);

    metrics.bandwidth.bytesOutRaw += serialized.length;

    const sentItems = deltaPayloadItems(dedupedDelta);
    for (const item of sentItems) {
      trackPathStats(item, serialized.length / sentItems.length);
    }
    recordPathLatencies(ctx, dedupedDelta);

    const { seq, packet } = await buildDataPacket(ctx, processedDelta, serialized, secretKey);
    return { seq, packet, sentCount: sentItems.length };
  } catch (error: unknown) {
    reportSendDeltaError(ctx, error);
    throw error;
  }
}

/**
 * Compress, encrypt, wrap in v2 packet, and send delta data via UDP.
 * Pipeline: Serialize → Compress → Encrypt → PacketBuild → Store in retransmit queue → Send
 */
export async function sendDelta(
  ctx: ClientContext,
  delta: Delta | Delta[],
  secretKey: string,
  udpAddress: string,
  udpPort: number
): Promise<void> {
  const { app, state, metricsApi } = ctx;
  const { metrics } = metricsApi;
  if (!state.options) {
    app.debug("sendDelta called but plugin is stopped, ignoring");
    return;
  }

  const built = await prepareDataPacket(ctx, delta, secretKey);
  if (built === null) {
    return;
  }
  const { seq, packet, sentCount } = built;

  // Enqueue BEFORE sending. `buildDataPacket` has already consumed the
  // sequence number, so if the send throws (EMSGSIZE, ENOBUFS after retries,
  // socket closed mid-send, send timeout) and we enqueued afterwards, the
  // packet would be neither sent nor recoverable: the server sees a gap it
  // NAKs forever and the client cannot answer, freezing the cumulative ACK.
  // Queued-then-failed is recoverable — the next NAK retransmits it.
  ctx.retransmitQueue.add(seq, packet);
  // The wait for an ACK starts with the first packet sent while nothing was
  // unanswered, not at the last ACK before a quiet period.
  ctx.mut.unansweredSince ??= performance.now();
  metrics.queueDepth = ctx.retransmitQueue.getSize();
  // The deltas now belong to the queue, which retransmits or reports them.
  metrics.deltasSent++;

  const target = { address: udpAddress, port: udpPort };
  const onSent = (sentSeq: number, sentPacket: Buffer, count: number): void => {
    recordDataSend(ctx, sentSeq, sentPacket, udpAddress, udpPort, count);
    state.lastPacketTime = Date.now();
  };
  // An earlier packet has not left this host yet: go out after it, in order.
  if (hasHeldPackets(ctx)) {
    await holdAndFlush(ctx, seq, sentCount, target, onSent);
    return;
  }

  try {
    await udpSendAsync(ctx, packet, udpAddress, udpPort);
  } catch (error: unknown) {
    // Not rethrown: the batcher would resend these deltas under a new
    // sequence while this copy stays queued, and the server would later
    // deliver both. The same packet is retried locally, before later DATA.
    const msg = error instanceof Error ? error.message : String(error);
    app.error(`v2 DATA seq=${seq} send failed, retrying before later DATA: ${msg}`);
    holdAfterFailure(ctx, seq, sentCount, target, onSent);
    return;
  }

  onSent(seq, packet, sentCount);
}
