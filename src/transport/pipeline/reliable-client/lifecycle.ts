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
  HELLO_SAFE_BYTES,
  HELLO_RETRY_BASE_MS,
  HELLO_RETRY_MAX_MS
} from "../../../foundation/constants";
import { udpSendAsync as _udpSendAsyncShared } from "../../udp-socket-manager";
import type * as dgram from "dgram";
import { resolveSelfContext } from "../../../codec/metadata/collect";
import { encodeSenderIdentity } from "../../../codec/sender-identity";
import type { ClientContext } from "./context";
import { handleControlPacket } from "./control-packets";
import { fleetHelloFields, SHORT_FLEET_FIELDS } from "./fleet";
import { ackWaitMs } from "./reliability";
import { PATH_DICTIONARY_ID } from "../../../codec/path-dictionary";
import { resetValueDedupState } from "../../../codec/value-dedup";
import { resetPathThrottleState } from "../../../codec/delta-sanitizer";
import { resetSourceElision } from "../../../codec/source-elision";
import { serialDistance } from "../../../foundation/serial";

/** First retry of a failed bonding initialisation; doubles up to the max. */
const BONDING_INIT_RETRY_BASE_MS = 5000;
const BONDING_INIT_RETRY_MAX_MS = 60000;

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
 * The HELLO as of now. It names this run of the client, which all of its other packets are bound
 * to, and the oldest DATA that the client still has.
 *
 * `isShort`: without what is only for fleet data. A long filter for it can make a HELLO longer
 * than what some networks let through, and without a HELLO, the server takes nothing.
 */
function buildHello(ctx: ClientContext, isShort: boolean): Buffer {
  const { state, packetBuilder, retransmitQueue } = ctx;
  return packetBuilder.buildHelloPacket({
    clientId: state.instanceId || "",
    instanceId: state.instanceId || "",
    oldest: retransmitQueue.oldestSequence() ?? undefined,
    resync: ctx.mut.hasSwitchedLink,
    ...pathDictionaryHelloField(ctx),
    ...vesselHelloField(ctx),
    ...(isShort ? SHORT_FLEET_FIELDS : fleetHelloFields(ctx))
  });
}

/**
 * Send a HELLO packet. The server takes other packets of this client only from the address and
 * port that its last HELLO came from, and answers there. So callers MUST invoke this once after
 * socket creation and again after every socket recovery.
 */
export async function sendHello(
  ctx: ClientContext,
  udpAddress: string,
  udpPort: number
): Promise<void> {
  const { app, state, mut, packetBuilder } = ctx;

  // A new handshake attempt supersedes any in-flight retry schedule.
  stopHelloRetry(ctx);
  mut.helloAcknowledged = false;
  mut.helloRetryDelay = HELLO_RETRY_BASE_MS;
  mut.lastHelloSentAt = performance.now();

  let isLong = false;
  try {
    const hello = buildHello(ctx, false);
    isLong = hello.length > HELLO_SAFE_BYTES;
    mut.helloSince = packetBuilder.getLastHelloTimestamp();
    await udpSendAsync(ctx, hello, udpAddress, udpPort);
    state.lastPacketTime = performance.now();
    app.debug("v3 HELLO sent");
  } catch (err: unknown) {
    app.debug(`v3 HELLO send failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // A single lost datagram would otherwise leave the server without anything from this client.
  // Keep retrying until the server answers.
  scheduleHelloRetry(ctx, udpAddress, udpPort, isLong);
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
 * Whether an ACK is the first answer to the last HELLO: then the server knows where this client
 * is now. `answered` names the HELLO that the server has had last, by the low 32 bits of its
 * timestamp. If that is an earlier one, the ACK can be a recorded one, or a repeated one that has
 * come the way which the client used before.
 */
export function isAnswerToHello(ctx: ClientContext, answered: number): boolean {
  const { mut, packetBuilder } = ctx;
  if (mut.helloAcknowledged) return false;
  const latest = packetBuilder.getLastHelloTimestamp();
  if (serialDistance(mut.helloSince, answered) > latest - mut.helloSince) return false;
  mut.helloAcknowledged = true;
  mut.hasSwitchedLink = false;
  stopHelloRetry(ctx);
  ctx.app.debug("v3 HELLO handshake confirmed");
  return true;
}

/**
 * Say HELLO again when the server does not acknowledge DATA any more.
 *
 * It can have restarted, and does not know this client then. Or a router has given the client
 * another address or port, and the server does not know whose packets come from there. It takes
 * none of them until a HELLO arrives, and nothing but its silence tells. When it answers, the
 * client sends again what was not acknowledged (receiveACK).
 *
 * Called from the metrics tick. In any other case, the HELLO only tells the server not to wait for
 * what this client no longer has.
 */
export function maybeRehandshake(ctx: ClientContext): void {
  const { state, mut } = ctx;
  if (state.stopped || !mut.helloAcknowledged) return;

  const options = state.options;
  if (!options || !options.udpAddress) return;

  // Waiting time, not time since the last ACK: a quiet period before the
  // first packet after it is not silence from the server. Nor does it end when
  // the queue is empty: what was in it can have expired without an ACK.
  if (ackWaitMs(ctx) < HELLO_AFTER_SILENCE_MS) return;
  // The server can know this client and still wait for a packet that is lost for good.
  if (performance.now() - mut.lastHelloSentAt < HELLO_AFTER_SILENCE_MS) return;

  ctx.app.debug(`v3 no ACK for ${HELLO_AFTER_SILENCE_MS}ms with packets outstanding — HELLO again`);
  // Resets `helloAcknowledged` and restarts the retry chain.
  void sendHello(ctx, options.udpAddress, options.udpPort);
}

function scheduleHelloRetry(
  ctx: ClientContext,
  udpAddress: string,
  udpPort: number,
  isLong: boolean
): void {
  const { app, state, mut } = ctx;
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
        // The long one can have got lost by chance, and only that one brings fleet data. If the
        // network never lets it through, the short one before it is enough for the rest.
        const forms = isLong ? [true, false] : [false];
        await Promise.all(
          forms.map((isShort) => udpSendAsync(ctx, buildHello(ctx, isShort), udpAddress, udpPort))
        );
        state.lastPacketTime = performance.now();
        mut.lastHelloSentAt = performance.now();
        app.debug(`v3 HELLO retried (backoff ${mut.helloRetryDelay}ms)`);
      } catch (err: unknown) {
        app.debug(`v3 HELLO retry failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      mut.helloRetryDelay = Math.min(mut.helloRetryDelay * 2, HELLO_RETRY_MAX_MS);
      scheduleHelloRetry(ctx, udpAddress, udpPort, isLong);
    })();
  }, mut.helloRetryDelay);

  // Never hold the event loop open for a retry.
  if (typeof mut.helloRetryTimer?.unref === "function") {
    mut.helloRetryTimer.unref();
  }
}

/**
 * Re-send HELLO on a fixed cadence. A server that has restarted learns of an idle client by it,
 * which has nothing to be acknowledged, and any server the name of the vessel, if that was not
 * known yet or has changed.
 */
export function maybeRefreshHello(ctx: ClientContext, udpAddress: string, udpPort: number): void {
  const { state, mut } = ctx;
  if (state.stopped) return;
  if (performance.now() - mut.lastHelloSentAt < HELLO_REFRESH_INTERVAL_MS) return;
  ctx.app.debug("v3 periodic HELLO refresh");
  void sendHello(ctx, udpAddress, udpPort);
}

/**
 * Go on over the other link after a bonding failover or failback. When the server has answered
 * there, the client sends again what the old link left unacknowledged (receiveACK).
 *
 * The other link usually ends at another server connection. That does not know the last values
 * and sources, so they are sent in full again.
 */
export async function resyncAfterLinkSwitch(
  ctx: ClientContext,
  udpAddress: string,
  udpPort: number
): Promise<void> {
  ctx.mut.hasSwitchedLink = true;
  resetValueDedupState(ctx.dedupState);
  resetPathThrottleState(ctx.throttleState);
  resetSourceElision(ctx.state);
  await sendHello(ctx, udpAddress, udpPort);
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
      state.lastPacketTime = performance.now();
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
