"use strict";

/**
 * Signal K Edge Link - Reliable Client Pipeline
 *
 * Handles delta transmission over the v3 reliable transport:
 * - Packet building with sequence numbers
 * - Encryption and compression (reuses v1 pipeline logic)
 * - UDP transmission
 * - Retransmission queue for reliability
 * - ACK/NAK handling for packet delivery confirmation
 *
 * Thin wiring layer: the inner operations live in ./reliable-client/* and take
 * a shared `ClientContext` as an explicit parameter. This factory constructs
 * the context and returns the public `ClientPipelineApi`.
 *
 * @module transport/pipeline/reliable-client
 */

import CircularBuffer from "../../foundation/circular-buffer";
import * as nodeCrypto from "node:crypto";
import * as path from "node:path";
import { PacketBuilder, PacketParser } from "../../codec/packet-codec";
import { RetransmitQueue } from "../reliability/retransmit-queue";
import { resetValueDedupState } from "../../codec/value-dedup";
import { resetPathThrottleState } from "../../codec/delta-sanitizer";
import { resetSourceElision } from "../../codec/source-elision";
import { MetricsPublisher } from "../metrics/publisher";
import { CongestionControl } from "../congestion";
import { BondingManager } from "../bonding";
import type {
  SignalKApp,
  MetricsApi,
  InstanceState,
  Delta,
  MonitoringState,
  MetaEntry
} from "../../foundation/types";
import * as dgram from "dgram";
import {
  ClientContext,
  buildReliabilitySettings,
  createMutableState,
  createThrottleState,
  createDedupState,
  LOSS_WINDOW_SIZE
} from "./reliable-client/context";
import { sendDelta } from "./reliable-client/delta-sender";
import { sendMetadata } from "./reliable-client/metadata-sender";
import { sendSourceSnapshot } from "./reliable-client/source-snapshot";
import { receiveACK, receiveNAK, stopRecoveryBurst } from "./reliable-client/reliability";
import { stopLocalSend } from "./reliable-client/local-send";
import { handleControlPacket } from "./reliable-client/control-packets";
import { startMetricsPublishing, stopMetricsPublishing } from "./reliable-client/metrics";
import {
  startCongestionControl,
  stopCongestionControl,
  sendHello,
  stopHelloRepeat,
  stopHelloRetry,
  stopHeartbeat,
  startHeartbeat,
  initBonding,
  retryBondingInit,
  resyncAfterLinkSwitch,
  stopBonding
} from "./reliable-client/lifecycle";
import { createFleetClientRuntime, sendFleetNak, stopFleetClient } from "./reliable-client/fleet";

/** Seed the four meta bandwidth counters so consumers see numeric zeros. */
function seedMetaBandwidthCounters(metrics: MetricsApi["metrics"]): void {
  const bw = metrics.bandwidth;
  if (!bw) {
    return;
  }
  if (bw.metaBytesOut === undefined) {
    bw.metaBytesOut = 0;
  }
  if (bw.metaPacketsOut === undefined) {
    bw.metaPacketsOut = 0;
  }
  if (bw.metaBytesIn === undefined) {
    bw.metaBytesIn = 0;
  }
  if (bw.metaPacketsIn === undefined) {
    bw.metaPacketsIn = 0;
  }
  if (bw.metaSnapshotsSent === undefined) {
    bw.metaSnapshotsSent = 0;
  }
  if (bw.metaDiffsSent === undefined) {
    bw.metaDiffsSent = 0;
  }
}

/** Build the v3 packet builder + parser for this session. */
function buildPacketCodecs(
  state: InstanceState,
  protocolVersion: number,
  stretchAsciiKey: boolean,
  connectionEpoch: number
): { packetBuilder: PacketBuilder; packetParser: PacketParser } {
  // Default ON (v3): authenticate DATA/METADATA headers unless explicitly
  // disabled. Both ends must agree (see connection schema).
  const authenticatedHeaders = state.options?.authenticatedHeaders !== false;
  // Opt-in: binds the auth tag to this connection's epoch. Both ends must
  // agree — a peer that does not know the flag computes the tag without the
  // epoch, so every packet would fail authentication.
  const epochBoundAuth = state.options?.epochBoundAuth === true;
  const secretKey = state.options?.secretKey ?? undefined;

  // Randomize the initial DATA sequence number per session start (anti-replay
  // hardening). An explicit numeric `options.initialSequence` forces a
  // deterministic start; it exists only as a test seam.
  const explicitInitialSequence = (state.options as { initialSequence?: unknown })?.initialSequence;
  const initialSequence = Number.isInteger(explicitInitialSequence)
    ? (explicitInitialSequence as number) >>> 0
    : nodeCrypto.randomInt(1, 0x80000000);

  return {
    packetBuilder: new PacketBuilder({
      protocolVersion,
      secretKey,
      stretchAsciiKey,
      authenticatedHeaders,
      epochBoundAuth,
      connectionEpoch,
      initialSequence
    }),
    packetParser: new PacketParser({
      secretKey,
      stretchAsciiKey,
      authenticatedHeaders,
      epochBoundAuth
    })
  };
}

/** Build the congestion controller, defaulting the nominal timer from state. */
function buildCongestionControl(state: InstanceState): CongestionControl {
  const rawCongestionConfig = (state.options && state.options.congestionControl) || {};
  return new CongestionControl({
    ...rawCongestionConfig,
    nominalDeltaTimer:
      rawCongestionConfig.nominalDeltaTimer !== undefined
        ? rawCongestionConfig.nominalDeltaTimer
        : state.deltaTimerTime
  });
}

/** Construct the shared client context (dependencies + reliability config). */
function buildClientContext(
  app: SignalKApp,
  state: InstanceState,
  metricsApi: MetricsApi
): ClientContext {
  const { metrics } = metricsApi;
  const setStatus = app.setPluginStatus || app.setProviderStatus || (() => {});
  // The reliable pipeline serves protocol v3 only (v2 was removed); control
  // packets are always HMAC-authenticated.
  const protocolVersion = 3;
  const stretchAsciiKey = !!state.options?.stretchAsciiKey;

  // Resolved before the codecs so an epoch-bound auth tag can be computed from
  // the same value the HELLO advertises to the peer.
  const connectionEpoch =
    typeof state.connectionEpoch === "number" && Number.isFinite(state.connectionEpoch)
      ? state.connectionEpoch
      : Date.now();

  const { packetBuilder, packetParser } = buildPacketCodecs(
    state,
    protocolVersion,
    stretchAsciiKey,
    connectionEpoch
  );

  // Built before the queue so the drop listener below can capture them: a
  // packet that leaves the queue unacknowledged may never have reached the
  // peer, and the dedup baseline it established has to be dropped with it or
  // every later sentinel for those paths expands to a stale value. The
  // throttle deadband state has the same failure mode — a value recorded as
  // "sent" that never arrived would suppress every later value within the
  // deadband of it — so it resets alongside. A structured source the packet
  // carried may not have arrived either, so the next update carries each one
  // again instead of a reference the receiver may be unable to resolve.
  const dedupState = createDedupState();
  const throttleState = createThrottleState();
  const lossWindow = new CircularBuffer<boolean>(LOSS_WINDOW_SIZE);

  // Reliability: extract config once to avoid repetitive deep-access chains
  const reliabilityConfig = (state.options && state.options.reliability) || {};
  const retransmitQueue = new RetransmitQueue({
    maxSize: reliabilityConfig.retransmitQueueSize ?? 5000,
    maxRetransmits: reliabilityConfig.maxRetransmits ?? 3,
    // Each queued packet reports one outcome to calculatePacketLoss when it
    // leaves the queue. A drop is a loss; during a blackout it is the only
    // loss signal there is.
    onPacketDropped: (sequence, reason) => {
      resetValueDedupState(dedupState);
      resetPathThrottleState(throttleState);
      resetSourceElision(state);
      lossWindow.push(true);
      app.debug(`v2 dedup/throttle baseline reset: seq=${sequence} ${reason} without delivery`);
    },
    // Delivered as first sent, or only after a retransmit (a loss).
    onPacketAcknowledged: (_sequence, attempts) => {
      lossWindow.push(attempts > 0);
    }
  });

  // Reliability metrics
  metrics.retransmissions = metrics.retransmissions || 0;
  metrics.queueDepth = metrics.queueDepth || 0;
  metrics.rtt = metrics.rtt || 0;
  metrics.jitter = metrics.jitter || 0;

  // Network metrics publisher (namespaced per instance when instanceId is set)
  const metricsPublisher = new MetricsPublisher(app, {
    pathPrefix: state.instanceId
      ? `networking.edgeLink.${state.instanceId}`
      : "networking.edgeLink",
    sourceLabel: state.instanceId ? `signalk-edge-link:${state.instanceId}` : "signalk-edge-link"
  });

  const congestionControl = buildCongestionControl(state);

  seedMetaBandwidthCounters(metrics);

  return {
    app,
    state,
    metricsApi,
    setStatus,
    throttleState,
    dedupState,
    protocolVersion,
    stretchAsciiKey,
    // Persisted monotonic epoch resolved at client start (survives an RTC-less
    // reboot). Falls back to Date.now() for callers that build the context
    // without going through the start path (e.g. unit tests).
    connectionEpoch,
    clientTelemetrySource: "signalk-edge-link-client-telemetry",
    packetBuilder,
    packetParser,
    retransmitQueue,
    metricsPublisher,
    congestionControl,
    reliability: buildReliabilitySettings(reliabilityConfig),
    // RTT tracking for jitter (CircularBuffer gives O(1) push w/ auto-eviction)
    rttSamples: new CircularBuffer<number>(10),
    lossWindow,
    fleet: null,
    mut: createMutableState()
  };
}

/** Send-path public API (deltas, metadata, source snapshots, handlers). */
function buildSendApi(ctx: ClientContext) {
  return {
    sendDelta(delta: Delta | Delta[], secretKey: string, udpAddress: string, udpPort: number) {
      return sendDelta(ctx, delta, secretKey, udpAddress, udpPort);
    },
    sendMetadata(
      entries: MetaEntry[],
      kind: "snapshot" | "diff",
      secretKey: string,
      udpAddress: string,
      udpPort: number
    ) {
      return sendMetadata(ctx, entries, kind, secretKey, udpAddress, udpPort);
    },
    sendSourceSnapshot(
      sources: Record<string, unknown>,
      secretKey: string,
      udpAddress: string,
      udpPort: number
    ) {
      return sendSourceSnapshot(ctx, sources, secretKey, udpAddress, udpPort);
    },
    setMetaRequestHandler(handler: (() => void) | null) {
      ctx.mut.metaRequestHandler = handler;
    },
    setFullStatusRequestHandler(handler: (() => void) | null) {
      ctx.mut.fullStatusRequestHandler = handler;
    },
    sendHello(udpAddress: string, udpPort: number, options?: { resync?: boolean }) {
      return sendHello(ctx, udpAddress, udpPort, options);
    },
    resyncAfterLinkSwitch(udpAddress: string, udpPort: number) {
      return resyncAfterLinkSwitch(ctx, udpAddress, udpPort);
    },
    startHeartbeat(udpAddress: string, udpPort: number, options?: { heartbeatInterval?: number }) {
      return startHeartbeat(ctx, udpAddress, udpPort, options);
    }
  };
}

/** Accessor + receive + lifecycle public API. */
function buildControlApi(ctx: ClientContext) {
  return {
    getPacketBuilder(): PacketBuilder {
      return ctx.packetBuilder;
    },
    getRetransmitQueue(): RetransmitQueue {
      return ctx.retransmitQueue;
    },
    getMetricsPublisher(): MetricsPublisher {
      return ctx.metricsPublisher;
    },
    getCongestionControl(): CongestionControl {
      return ctx.congestionControl;
    },
    getBondingManager(): BondingManager | null {
      return ctx.mut.bondingManager;
    },
    receiveACK(parsed: Parameters<typeof receiveACK>[1], rinfo: dgram.RemoteInfo) {
      return receiveACK(ctx, parsed, rinfo);
    },
    receiveNAK(parsed: Parameters<typeof receiveNAK>[1], udpAddress: string, udpPort: number) {
      return receiveNAK(ctx, parsed, udpAddress, udpPort);
    },
    handleControlPacket(msg: Buffer, rinfo: dgram.RemoteInfo) {
      return handleControlPacket(ctx, msg, rinfo);
    },
    startMetricsPublishing() {
      return startMetricsPublishing(ctx);
    },
    stopMetricsPublishing() {
      return stopMetricsPublishing(ctx);
    },
    startCongestionControl() {
      return startCongestionControl(ctx);
    },
    stopCongestionControl() {
      return stopCongestionControl(ctx);
    },
    initBonding(bondingConfig: Record<string, unknown>) {
      return initBonding(ctx, bondingConfig);
    },
    retryBondingInit(
      bondingConfig: Record<string, unknown>,
      onReady: (manager: BondingManager) => void
    ) {
      return retryBondingInit(ctx, bondingConfig, onReady);
    },
    stopBonding() {
      return stopBonding(ctx);
    },
    stop() {
      ctx.mut.pipelineStopped = true;
      stopLocalSend(ctx);
      stopRecoveryBurst(ctx, "pipeline stop");
      stopHelloRetry(ctx);
      stopHelloRepeat(ctx);
      stopHeartbeat(ctx);
      stopMetricsPublishing(ctx);
      stopCongestionControl(ctx);
      stopBonding(ctx);
      stopFleetClient(ctx);
    },
    setMonitoring(hooks: MonitoringState | null) {
      ctx.mut.monitoringHooks = hooks;
    }
  };
}

/**
 * Where this instance keeps the contexts it learned from the fleet, next to
 * its subscription and delta-timer files; null when the app has no data dir.
 */
function learnedContextsFile(app: SignalKApp, state: InstanceState): string | null {
  if (state.runtimeDir) {
    return path.join(state.runtimeDir, "fleet-learned.json");
  }
  if (typeof app.getDataDirPath !== "function" || !state.instanceId) {
    return null;
  }
  try {
    return path.join(app.getDataDirPath(), "instances", state.instanceId, "fleet-learned.json");
  } catch {
    return null;
  }
}

/**
 * Creates the reliable (v3) client pipeline
 * @param app       - SignalK app object (for logging)
 * @param state     - Shared mutable state
 * @param metricsApi - Metrics API from lib/metrics.js
 * @returns Pipeline API
 */
function createPipelineV2Client(app: SignalKApp, state: InstanceState, metricsApi: MetricsApi) {
  const ctx = buildClientContext(app, state, metricsApi);
  ctx.fleet = createFleetClientRuntime(
    state,
    (missing) => sendFleetNak(ctx, missing),
    learnedContextsFile(app, state)
  );
  return { ...buildSendApi(ctx), ...buildControlApi(ctx) };
}

export { createPipelineV2Client };
