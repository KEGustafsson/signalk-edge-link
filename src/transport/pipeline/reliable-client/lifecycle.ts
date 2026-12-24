"use strict";

/**
 * Signal K Edge Link - reliable client lifecycle + transport.
 *
 * Extracted from the reliable client factory: UDP send (bonding-aware),
 * congestion control timers, HELLO / heartbeat emission, and bonding
 * init/teardown.
 *
 * @module transport/pipeline/reliable-client/lifecycle
 */

import { BondingManager } from "../../bonding";
import {
  HELLO_REFRESH_INTERVAL_MS,
  HELLO_AFTER_SILENCE_MS,
  HELLO_REPEAT_MS,
  HELLO_REHANDSHAKE_ACK_IDLE_MS,
  HELLO_RETRY_BASE_MS,
  HELLO_RETRY_MAX_MS
} from "../../../foundation/constants";
import { udpSendAsync as _udpSendAsyncShared } from "../../udp-socket-manager";
import type * as dgram from "dgram";
import { resolveSelfContext } from "../../../codec/metadata/collect";
import { encodeSenderIdentity } from "../../../codec/sender-identity";
import type { ClientContext } from "./context";
import { handleControlPacket } from "./control-packets";
import { fleetHelloFields } from "./fleet";
import { ackWaitMs, startRecoveryBurstIfNeeded } from "./reliability";
import { resetValueDedupState } from "../../../codec/value-dedup";
import { resetPathThrottleState } from "../../../codec/delta-sanitizer";
import { resetSourceElision } from "../../../codec/source-elision";
import { PATH_DICTIONARY_ID } from "../../../codec/path-dictionary";

/** First retry of a failed bonding initialisation; doubles up to the max. */
const BONDING_INIT_RETRY_BASE_MS = 5000;
const BONDING_INIT_RETRY_MAX_MS = 60000;

/**
 * HELLO `resync` field while a link-switch resync is unconfirmed. The server
 * then drops its expected sequence and value-dedup cache for this peer; an
 * older server ignores the field.
 */
function resyncHelloField(ctx: ClientContext): { resync?: boolean } {
  return ctx.mut.pendingResync ? { resync: true } : {};
}

/**
 * Reset the sender-side baselines a resync HELLO asks the server to drop, so
 * the deltas that follow carry absolute values for every path and a full
 * source object for every source, as at every other baseline reset.
 */
function resetSendBaselines(ctx: ClientContext): void {
  resetValueDedupState(ctx.dedupState);
  resetPathThrottleState(ctx.throttleState);
  resetSourceElision(ctx.state);
}

/**
 * Send a message via UDP with retry logic (delegates to shared utility).
 * When bonding is active, uses the bonding manager's active socket+address.
 */
export function udpSendAsync(
  ctx: ClientContext,
  message: Buffer,
  host: string,
  port: number
): Promise<void> {
  const { app, state, metricsApi, setStatus, mut } = ctx;
  const { metrics, recordError } = metricsApi;
  let socket: dgram.Socket | undefined;
  let sendHost = host;
  let sendPort = port;

  if (mut.bondingManager) {
    // getActiveDestination() reads socket + address atomically so a failover
    // between two separate getActive*() calls cannot produce a mismatched
    // socket/destination pair.
    const dest = mut.bondingManager.getActiveDestination();
    socket = dest.socket ?? undefined;
    sendHost = dest.address;
    sendPort = dest.port;
  } else {
    socket = state.socketUdp ?? undefined;
  }

  if (!socket) {
    const error = new Error("UDP socket not initialized, cannot send message");
    app.error(error.message);
    setStatus("UDP socket not initialized - cannot send data", false);
    throw error;
  }

  return _udpSendAsyncShared(socket, message, sendHost, sendPort, {
    onRetry(retryCount: number, err: NodeJS.ErrnoException) {
      metrics.udpRetries++;
      app.debug(`UDP send error (${err.code}), retry ${retryCount}/${3}`);
    },
    onError(err: NodeJS.ErrnoException, retryCount: number) {
      // recordError("udpSend") increments metrics.udpSendErrors.
      app.error(`UDP send error to ${sendHost}:${sendPort} - ${err.message} (code: ${err.code})`);
      recordError("udpSend", `UDP send error: ${err.message} (${err.code})`);
      if (retryCount >= 3) {
        app.error("Max retries reached, packet dropped");
      }
    }
  });
}

export function startCongestionControl(ctx: ClientContext): void {
  const { app, state, congestionControl, mut } = ctx;
  if (mut.congestionAdjustInterval) {
    return;
  }

  mut.congestionAdjustInterval = setInterval(() => {
    const oldTimer = congestionControl.getCurrentDeltaTimer();
    const newTimer = congestionControl.adjust();
    if (newTimer !== oldTimer) {
      app.debug(
        `Congestion control: delta timer ${oldTimer} -> ${newTimer}ms (avgRTT=${Math.round(congestionControl.getAvgRTT())}ms, avgLoss=${(congestionControl.getAvgLoss() * 100).toFixed(2)}%)`
      );
      state.deltaTimerTime = newTimer;
    }
  }, 1000);
}

export function stopCongestionControl(ctx: ClientContext): void {
  const { mut } = ctx;
  if (mut.congestionAdjustInterval) {
    clearInterval(mut.congestionAdjustInterval);
    mut.congestionAdjustInterval = null;
  }
}

/**
 * HELLO `pathDictionary` field: the local table's identifier, sent only when
 * DATA paths are dictionary-encoded, so the server can report a mismatch.
 */
function pathDictionaryHelloField(ctx: ClientContext): { pathDictionary?: string } {
  return ctx.state.options?.usePathDictionary ? { pathDictionary: PATH_DICTIONARY_ID } : {};
}

/** HELLO `vessel` field: which boat this is, once Signal K knows. */
function vesselHelloField({ app, state }: ClientContext): { vessel?: string } {
  const { secretKey, stretchAsciiKey } = state.options ?? {};
  if (!secretKey) return {};
  const vessel = encodeSenderIdentity(
    resolveSelfContext(app),
    app.getSelfPath?.("name"),
    secretKey,
    { stretchAsciiKey: !!stretchAsciiKey }
  );
  return vessel === null ? {} : { vessel };
}

/**
 * Send a HELLO packet to identify this client to the server. Callers MUST
 * invoke this once after socket creation and again after every socket
 * recovery, otherwise the server drops every client-published telemetry delta.
 */
export async function sendHello(
  ctx: ClientContext,
  udpAddress: string,
  udpPort: number,
  options: { resync?: boolean } = {}
): Promise<void> {
  const { app, state, packetBuilder, protocolVersion, connectionEpoch, mut } = ctx;

  // A new handshake attempt supersedes any in-flight retry schedule.
  stopHelloRetry(ctx);
  mut.helloAcknowledged = false;
  mut.helloRetryDelay = HELLO_RETRY_BASE_MS;
  mut.lastHelloSentAt = Date.now();
  if (options.resync) {
    mut.pendingResync = true;
  }
  if (mut.pendingResync) {
    resetSendBaselines(ctx);
  }

  try {
    const helloPacket = packetBuilder.buildHelloPacket({
      protocolVersion,
      clientId: state.instanceId || "",
      instanceId: state.instanceId || "",
      epoch: connectionEpoch,
      ...pathDictionaryHelloField(ctx),
      ...vesselHelloField(ctx),
      ...fleetHelloFields(ctx),
      ...resyncHelloField(ctx)
    });
    await udpSendAsync(ctx, helloPacket, udpAddress, udpPort);
    state.lastPacketTime = Date.now();
    app.debug("v3 HELLO sent");
  } catch (err: unknown) {
    app.debug(`v3 HELLO send failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // HELLO is unacknowledged at the packet level, so a single lost datagram
  // would otherwise leave the server with no epoch for this peer for the life
  // of the session — anti-replay stays disarmed and telemetry is dropped as
  // unidentified. Keep retrying until a control packet proves otherwise.
  scheduleHelloRetry(ctx, udpAddress, udpPort);
}

/** Cancel any pending HELLO retry. */
export function stopHelloRetry(ctx: ClientContext): void {
  const { mut } = ctx;
  if (mut.helloRetryTimer) {
    clearTimeout(mut.helloRetryTimer);
    mut.helloRetryTimer = null;
  }
}

/**
 * Mark the HELLO handshake confirmed. Any control packet from the server proves
 * it has a session bound to this source port, which is exactly what HELLO
 * establishes.
 */
export function confirmHelloAcknowledged(ctx: ClientContext): void {
  const { mut } = ctx;
  mut.serverConfirmed = true;
  if (mut.helloAcknowledged) return;
  mut.helloAcknowledged = true;
  mut.pendingResync = false;
  stopHelloRetry(ctx);
  ctx.app.debug("v3 HELLO handshake confirmed");
}

/**
 * Re-run the handshake when a previously confirmed session has gone silent.
 *
 * `confirmHelloAcknowledged` latches, which is right for the initial handshake
 * but leaves no way back if the *peer* loses the session afterwards — a server
 * restart drops its epoch and replay-guard state, and a NAT rebind moves us to
 * a source port it never handshaked. Either way the server refuses every DATA
 * packet and therefore never sends the ACK that would tell us something is
 * wrong, so silence is the only signal available.
 *
 * Called from the metrics tick. Sending a redundant HELLO is cheap and
 * idempotent server-side; staying silent is not recoverable.
 */
export function maybeRehandshake(ctx: ClientContext): void {
  const { state, mut } = ctx;
  if (state.stopped || !mut.helloAcknowledged) return;
  if (ctx.protocolVersion < 3) return;

  const options = state.options;
  if (!options || !options.udpAddress) return;

  // Only meaningful once we have actually sent something the peer owed an ACK
  // for. An idle client with an empty queue has nothing to diagnose.
  if (ctx.retransmitQueue.getSize() === 0) return;

  // Waiting time, not time since the last ACK: a quiet period before the
  // first packet after it is not silence from the server.
  if (ackWaitMs(ctx) < HELLO_REHANDSHAKE_ACK_IDLE_MS) return;

  ctx.app.debug(
    `v3 no ACK for ${HELLO_REHANDSHAKE_ACK_IDLE_MS}ms with packets outstanding — re-running HELLO handshake`
  );
  // Resets `helloAcknowledged` and restarts the retry chain.
  void sendHello(ctx, options.udpAddress, options.udpPort);
}

/**
 * Introduce this client once more when the server answers after a silence.
 *
 * An outage or a change of network can leave the server with a new session that
 * DATA created. It acknowledges that DATA, which ends the HELLO retries, while
 * no HELLO got through: the server would not know who sends, and drop the
 * telemetry, until the next periodic HELLO.
 *
 * @param waitedMs - ackWaitMs before the ACK that just arrived
 */
export function greetAfterSilence(ctx: ClientContext, waitedMs: number): void {
  const { state, mut } = ctx;
  if (state.stopped || mut.pipelineStopped || ctx.protocolVersion < 3) return;
  if (waitedMs < HELLO_AFTER_SILENCE_MS) return;
  // An ACK that was not accepted did not end the wait.
  if (ackWaitMs(ctx) >= waitedMs || !state.options?.udpAddress) return;
  ctx.app.debug(`v3 server answers after ${Math.round(waitedMs)}ms — sending HELLO again`);
  void sendHello(ctx, state.options.udpAddress, state.options.udpPort);
  // The next ACK ends its retries as well, whether it arrived or not.
  stopHelloRepeat(ctx);
  mut.helloRepeatTimer = setTimeout(() => {
    mut.helloRepeatTimer = null;
    if (state.stopped || mut.pipelineStopped || !state.options?.udpAddress) return;
    void sendHello(ctx, state.options.udpAddress, state.options.udpPort);
  }, HELLO_REPEAT_MS);
  mut.helloRepeatTimer.unref?.();
}

/** Cancel the repeat of a HELLO sent after a silence. */
export function stopHelloRepeat({ mut }: ClientContext): void {
  if (mut.helloRepeatTimer) clearTimeout(mut.helloRepeatTimer);
  mut.helloRepeatTimer = null;
}

function scheduleHelloRetry(ctx: ClientContext, udpAddress: string, udpPort: number): void {
  const { app, state, packetBuilder, protocolVersion, connectionEpoch, mut } = ctx;
  // This pipeline's own flag as well as `state.stopped`: a HELLO still in
  // flight at stop() gets here after a restart has cleared the shared flag,
  // and must not rearm retries on the stopped pipeline.
  const stopped = () => mut.helloAcknowledged || mut.pipelineStopped || state.stopped;
  if (stopped()) return;

  mut.helloRetryTimer = setTimeout(() => {
    mut.helloRetryTimer = null;
    if (stopped()) return;

    (async () => {
      try {
        if (mut.pendingResync) {
          // The server resets its dedup cache on every resync HELLO it sees,
          // so the client's baseline has to restart with each one.
          resetSendBaselines(ctx);
        }
        const helloPacket = packetBuilder.buildHelloPacket({
          protocolVersion,
          clientId: state.instanceId || "",
          instanceId: state.instanceId || "",
          epoch: connectionEpoch,
          ...pathDictionaryHelloField(ctx),
          ...vesselHelloField(ctx),
          ...fleetHelloFields(ctx),
          ...resyncHelloField(ctx)
        });
        await udpSendAsync(ctx, helloPacket, udpAddress, udpPort);
        state.lastPacketTime = Date.now();
        mut.lastHelloSentAt = Date.now();
        app.debug(`v3 HELLO retried (backoff ${mut.helloRetryDelay}ms)`);
      } catch (err: unknown) {
        app.debug(`v3 HELLO retry failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      mut.helloRetryDelay = Math.min(mut.helloRetryDelay * 2, HELLO_RETRY_MAX_MS);
      scheduleHelloRetry(ctx, udpAddress, udpPort);
    })();
  }, mut.helloRetryDelay);

  // Never hold the event loop open for a retry.
  if (typeof mut.helloRetryTimer?.unref === "function") {
    mut.helloRetryTimer.unref();
  }
}

/**
 * Re-send HELLO on a fixed cadence so a server that lost its session state
 * without going silent regains this client's identity and anti-replay epoch.
 * `maybeRehandshake` only covers the silent case: a server restarted faster
 * than the ACK-idle threshold (or a session idle-expired and re-minted by
 * DATA) resumes ACKing immediately, so the idle triggers never fire and the
 * re-minted session keeps no client identity and epoch 0 — telemetry
 * unattributed, anti-replay disarmed — for the life of the connection.
 */
export function maybeRefreshHello(ctx: ClientContext, udpAddress: string, udpPort: number): void {
  const { state, mut } = ctx;
  if (state.stopped || ctx.protocolVersion < 3) return;
  if (Date.now() - mut.lastHelloSentAt < HELLO_REFRESH_INTERVAL_MS) return;
  ctx.app.debug("v3 periodic HELLO refresh");
  void sendHello(ctx, udpAddress, udpPort);
}

/**
 * Re-handshake after a bonding failover or failback. The session behind the
 * new link may hold an expected sequence and value-dedup cache from before the
 * last switch, so the HELLO asks the server to resync, the client restarts its
 * own dedup/throttle baselines, and a recovery burst resends what the old link
 * left unacknowledged.
 */
export async function resyncAfterLinkSwitch(
  ctx: ClientContext,
  udpAddress: string,
  udpPort: number
): Promise<void> {
  await sendHello(ctx, udpAddress, udpPort, { resync: true });
  // The pipeline's own flag too: a restart of the connection while the HELLO
  // was in flight clears the shared state.stopped.
  if (ctx.state.stopped || ctx.mut.pipelineStopped) return;
  startRecoveryBurstIfNeeded(ctx, Infinity, { address: udpAddress, port: udpPort });
}

export function startHeartbeat(
  ctx: ClientContext,
  udpAddress: string,
  udpPort: number,
  options?: { heartbeatInterval?: number }
): { stop: () => void } {
  const { app, state, packetBuilder, mut } = ctx;
  const HEARTBEAT_INTERVAL = (options && options.heartbeatInterval) || 25000; // default 25 seconds

  // Idempotent, and owned by `mut` so pipeline.stop() clears it even when the
  // caller discards the returned handle.
  stopHeartbeat(ctx);
  const timer = setInterval(async () => {
    // A stop() that raced this interval's creation would otherwise leave it
    // sending real UDP traffic with no handle left to clear it.
    if (state.stopped) {
      stopHeartbeat(ctx);
      return;
    }
    try {
      const heartbeatPacket = packetBuilder.buildHeartbeatPacket();
      await udpSendAsync(ctx, heartbeatPacket, udpAddress, udpPort);
      state.lastPacketTime = Date.now();
      app.debug("v3 heartbeat sent (NAT keepalive)");
    } catch (err: unknown) {
      app.debug(`v3 heartbeat send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // A stop can land while this tick was awaiting the send; a HELLO refresh
    // from a disowned tick would re-arm the retry chain after pipeline.stop().
    if (mut.heartbeatTimer !== timer) {
      return;
    }
    maybeRefreshHello(ctx, udpAddress, udpPort);
  }, HEARTBEAT_INTERVAL);
  mut.heartbeatTimer = timer;

  return {
    stop() {
      stopHeartbeat(ctx);
    }
  };
}

/** Clear the heartbeat interval (safe no-op when none is running). */
export function stopHeartbeat(ctx: ClientContext): void {
  const { mut } = ctx;
  if (mut.heartbeatTimer) {
    clearInterval(mut.heartbeatTimer);
    mut.heartbeatTimer = null;
  }
}

export async function initBonding(
  ctx: ClientContext,
  bondingConfig: Record<string, unknown>
): Promise<BondingManager> {
  const { app, metricsPublisher, mut } = ctx;
  const bondingManager = new BondingManager(
    bondingConfig as unknown as {
      mode?: string;
      primary: { address: string; port: number; interface?: string };
      backup: { address: string; port: number; interface?: string };
      failover?: Record<string, unknown>;
      instanceId?: string;
      notificationsEnabled?: boolean;
    },
    app
  );
  mut.bondingManager = bondingManager;
  bondingManager.setMetricsPublisher(metricsPublisher);

  bondingManager.onControlPacket((linkName: string, msg: Buffer, rinfo: dgram.RemoteInfo) => {
    if (!mut.bondingManager) {
      return;
    }
    // Pass the datagram's actual source through. Deriving it from the link's
    // configured address instead made `isExpectedPeer` compare the peer against
    // itself, so it always matched and the off-path spoofing check silently did
    // nothing on bonded connections. The link name decides whether the packet
    // counts as proof that the active link works.
    handleControlPacket(ctx, msg, rinfo, linkName);
  });

  try {
    await bondingManager.initialize();
    mut.bondingError = null;
    return bondingManager;
  } catch (error: unknown) {
    mut.bondingError = error instanceof Error ? error.message : String(error);
    // Initialization may throw after partially opening sockets. Clear the
    // shared reference so later sends cannot route through a half-built
    // manager, and best-effort stop the failed instance to release resources.
    if (mut.bondingManager === bondingManager) {
      mut.bondingManager = null;
    }
    try {
      bondingManager.stop();
    } catch (stopError: unknown) {
      app.debug(
        `Bonding cleanup after failed initialize failed: ${
          stopError instanceof Error ? stopError.message : String(stopError)
        }`
      );
    }
    throw error;
  }
}

/**
 * Retry a failed bonding initialisation with capped exponential backoff, for
 * example while a link interface has no address yet. `onReady` runs once the
 * manager is up; pipeline stop() cancels the retry via stopBonding().
 */
export function retryBondingInit(
  ctx: ClientContext,
  bondingConfig: Record<string, unknown>,
  onReady: (manager: BondingManager) => void,
  delayMs = BONDING_INIT_RETRY_BASE_MS
): void {
  const { app, mut } = ctx;
  stopBondingRetry(ctx);
  // This pipeline's own flag, not `state.stopped`: a stop and restart while
  // an initialisation is awaited reset the shared flag, and a retry kept here
  // would run against the old pipeline next to the new one's manager.
  const stopped = () => mut.pipelineStopped || ctx.state.stopped;
  if (stopped()) return;
  const timer = setTimeout(async () => {
    if (mut.bondingRetryTimer !== timer) return;
    mut.bondingRetryTimer = null;
    if (stopped()) return;
    try {
      const manager = await initBonding(ctx, bondingConfig);
      if (stopped()) {
        stopBonding(ctx);
        return;
      }
      app.debug("[Bonding] initialised on retry");
      onReady(manager);
    } catch (err: unknown) {
      if (stopped()) return;
      const next = Math.min(delayMs * 2, BONDING_INIT_RETRY_MAX_MS);
      app.debug(
        `[Bonding] initialisation retry failed (next in ${next}ms): ${err instanceof Error ? err.message : String(err)}`
      );
      retryBondingInit(ctx, bondingConfig, onReady, next);
    }
  }, delayMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  mut.bondingRetryTimer = timer;
}

function stopBondingRetry(ctx: ClientContext): void {
  const { mut } = ctx;
  if (mut.bondingRetryTimer) {
    clearTimeout(mut.bondingRetryTimer);
    mut.bondingRetryTimer = null;
  }
}

export function stopBonding(ctx: ClientContext): void {
  const { mut } = ctx;
  stopBondingRetry(ctx);
  if (mut.bondingManager) {
    mut.bondingManager.stop();
    mut.bondingManager = null;
  }
}
