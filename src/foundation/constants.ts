"use strict";

// Delta and timing
export const DEFAULT_DELTA_TIMER = 1000; // milliseconds

/**
 * Accepted range for an operator-supplied `deltaTimer`.
 *
 * Shared by the route validator, the config-file watcher, and the startup
 * load so a value the runtime will accept is exactly the value the API and
 * the watcher accept. They disagreed before: startup enforced only the lower
 * bound, so a hand-edited file could drive the batch timer far outside the
 * range and then get reverted by the very next file-change event.
 */
export const DELTA_TIMER_MIN_MS = 100;
export const DELTA_TIMER_MAX_MS = 10000;
export const PING_TIMEOUT_BUFFER = 10000; // milliseconds - extra buffer for ping timeout
export const MILLISECONDS_PER_MINUTE = 60000;
export const MAX_DELTAS_BUFFER_SIZE = 1000; // prevent memory leaks
export const DELTA_BUFFER_DROP_RATIO = 0.5; // fraction of buffer dropped on overflow
export const MAX_DELTAS_PER_PACKET = 500; // max deltas to process from a single received packet

// File watching
export const FILE_WATCH_DEBOUNCE_DELAY = 300; // milliseconds
export const CONTENT_HASH_ALGORITHM = "md5"; // Faster than SHA-256 for file change detection
export const WATCHER_RECOVERY_DELAY = 5000; // milliseconds

// UDP and network
export const MAX_SAFE_UDP_PAYLOAD = 1400; // Maximum safe UDP payload size (avoid fragmentation)
/** Largest payload one IPv4 UDP datagram can carry (65535 - 8 UDP - 20 IP header bytes). */
export const MAX_UDP_DATAGRAM_PAYLOAD = 65507;
// Assumed minimum compression ratio for source-snapshot chunking. The greedy
// fill packs up to MAX_SAFE_UDP_PAYLOAD * this factor of *uncompressed* bytes
// per chunk; the verification loop builds the real (compressed+encrypted) packet
// and splits any chunk that still exceeds the MTU, so this only trades a few
// extra packets (if too low) vs. a few extra verification splits (if too high).
export const SOURCE_SNAPSHOT_COMPRESSION_BUDGET_FACTOR = 4;
export const BROTLI_QUALITY_HIGH = 6; // Balanced quality: ~90% of max compression at ~10% of the CPU cost
export const BROTLI_QUALITY_MIN = 0; // Fastest, lowest ratio
export const BROTLI_QUALITY_MAX = 11; // Highest ratio, ~3-5× more CPU than quality 6
export const UDP_RETRY_MAX = 3; // Maximum UDP send retries
export const UDP_RETRY_DELAY = 100; // milliseconds - base retry delay
export const UDP_SEND_TIMEOUT_MS = 5000; // Maximum ms to wait for socket.send() callback

// Smart batching - prevent UDP packets from exceeding MTU
export const SMART_BATCH_SAFETY_MARGIN = 0.85; // Target 85% of MTU (leaves room for variance)
export const SMART_BATCH_SMOOTHING = 0.2; // Rolling average weight (20% new, 80% old)
export const SMART_BATCH_INITIAL_ESTIMATE = 200; // Initial bytes-per-delta estimate
export const SMART_BATCH_MIN_DELTAS = 1; // Always allow at least 1 delta per packet
export const SMART_BATCH_MAX_DELTAS = 50; // Cap to prevent excessive batching latency

// Rate limiting
export const RATE_LIMIT_WINDOW = 60000; // 1 minute
// Web UI polls multiple endpoints in v2 mode, so this must allow
// normal dashboard usage without triggering false-positive 429s.
export const RATE_LIMIT_MAX_REQUESTS = 120; // 120 requests per minute per IP
// Cap on distinct rate-limit identities held in memory. The periodic cleanup
// only runs while the plugin is started, but the routes keep serving while it
// is stopped; without a cap each distinct client key seen in that state would
// stay in the map forever.
export const RATE_LIMIT_MAX_KEYS = 10000;

// Congestion control (AIMD algorithm)
export const CONGESTION_MIN_DELTA_TIMER = 100; // Minimum delta timer (ms)
export const CONGESTION_MAX_DELTA_TIMER = 5000; // Maximum delta timer (ms)
export const CONGESTION_TARGET_RTT = 200; // Target RTT threshold (ms)
export const CONGESTION_ADJUST_INTERVAL = 5000; // Interval between adjustments (ms)
export const CONGESTION_MAX_ADJUSTMENT = 0.2; // Maximum adjustment per step (20%)
export const CONGESTION_SMOOTHING_FACTOR = 0.2; // EMA smoothing factor (20% new, 80% old)
export const CONGESTION_LOSS_THRESHOLD_LOW = 0.01; // Below this loss → increase rate
export const CONGESTION_LOSS_THRESHOLD_HIGH = 0.05; // Above this loss → decrease rate
export const CONGESTION_RTT_MULTIPLIER_HIGH = 1.5; // RTT > target * 1.5 → decrease rate
export const CONGESTION_INCREASE_FACTOR = 0.95; // Additive increase: timer *= 0.95
export const CONGESTION_DECREASE_FACTOR = 1.5; // Multiplicative decrease: timer *= 1.5

// Connection bonding
export const BONDING_HEALTH_CHECK_INTERVAL = 1000; // Health check interval (ms)
export const BONDING_RTT_THRESHOLD = 500; // RTT threshold for failover (ms)
export const BONDING_LOSS_THRESHOLD = 0.1; // Packet loss threshold for failover (10%)
export const BONDING_FAILBACK_DELAY = 30000; // Delay before failback (ms) - prevents oscillation
export const BONDING_FAILOVER_MIN_DWELL = 5000; // Min time on primary before a soft (degradation) failover - prevents flapping
export const BONDING_HEARTBEAT_TIMEOUT = 5000; // Heartbeat response timeout (ms)
export const BONDING_FAILBACK_RTT_HYSTERESIS = 0.8; // Failback requires RTT < threshold * 0.8
export const BONDING_FAILBACK_LOSS_HYSTERESIS = 0.5; // Failback requires loss < threshold * 0.5
export const BONDING_HEALTH_WINDOW_SIZE = 10; // Number of RTT samples to keep
export const BONDING_RTT_EMA_ALPHA = 0.2; // Exponential moving average alpha for RTT

// Server session limits
export const MAX_CLIENT_SESSIONS = 100; // Max concurrent client sessions per server instance
/** One more from an IP address with so many takes no place of others whose data arrives. */
export const MANY_SESSIONS_AT_ADDRESS = 50;
/** A client's reported link quality counts as current for this long (ms). */
export const REMOTE_TELEMETRY_TTL_MS = 15_000;
export const UDP_RATE_LIMIT_WINDOW = 1000; // Per-client UDP rate limit window (ms)
export const UDP_RATE_LIMIT_MAX_PACKETS = 200; // Max DATA packets per client per window

// Max missing sequences carried in a single NAK datagram. Each sequence is 4
// bytes; capping at 256 keeps the NAK payload (1024 B) plus header/auth-tag
// comfortably under MAX_SAFE_UDP_PAYLOAD so a large coalesced loss batch is
// split across MTU-safe datagrams instead of one oversized, fragmenting packet.
export const MAX_NAK_SEQUENCES_PER_PACKET = 256;

// Anti-replay (H3): how far from the next sequence of a client a packet can be to be told
// as its own, when packets got lost or it is sent again. The server knows the client's
// next sequence from its last HELLO and the DATA since. The window of its session goes as
// far back, and so does a client's window for FLEET_DATA.
export const REPLAY_WINDOW_SIZE = 1024;
// How many packets behind its newest one a client can still resend: a full
// retransmit queue, whose configurable maximum is 50000.
export const MAX_RESENT_PACKETS = 65_536;
// How many client runs the server remembers for this. They outlive their sessions, and
// one that has a session is never forgotten, so this is above MAX_CLIENT_SESSIONS.
export const MAX_CLIENT_RUNS = 256;

// Decompression safety
export const MAX_DECOMPRESSED_SIZE = 10 * 1024 * 1024; // 10 MB - reject decompression bombs
// After decompression, cap the JSON/MessagePack parse size to prevent multi-second stalls
// caused by deeply-nested objects within the allowed 10 MB decompression window.
export const MAX_PARSE_PAYLOAD_SIZE = 512 * 1024; // 512 KB

// Metrics
export const METRICS_PUBLISH_INTERVAL = 1000; // Interval (ms) for publishing metrics to Signal K
export const BANDWIDTH_HISTORY_MAX = 60; // Keep 60 data points (5 minutes at 5s intervals)

/**
 * Shortest window a bandwidth rate may be computed over.
 *
 * Rate sampling is destructive — it advances the byte cursors — so every
 * caller consumes the bytes seen since the previous call. The pipelines
 * already sample on a 1 s timer; a metrics scrape or UI poll landing just
 * after a tick would otherwise divide a few milliseconds of traffic and
 * publish ~0 B/s on a fully loaded link. Below this window the last computed
 * rate is returned unchanged instead.
 */
export const BANDWIDTH_RATE_MIN_INTERVAL_MS = 500;

/**
 * Spacing between {@link BANDWIDTH_HISTORY_MAX} history points.
 *
 * Fixed so the 60-slot buffer really does span 5 minutes. Appending on every
 * sample instead let request traffic add points, which both shortened the
 * window and made the UI chart's x-axis depend on how often it was polled.
 */
export const BANDWIDTH_HISTORY_INTERVAL_MS = 5000;
export const PATH_STATS_MAX_SIZE = 500; // Max tracked paths in pathStats Map (prevent unbounded growth)

// Outbound bandwidth-optimization per-(context,path) caches. Bounded with
// LRU eviction so a link that sees many distinct paths (e.g. N2K source-address
// churn or many vessel contexts) cannot grow these maps without limit. The
// cap is far above the unique-path count of a normal boat, so eviction is a
// safety valve rather than a routine event.
export const VALUE_DEDUP_CACHE_MAX = 10000; // Max (context,path) entries in the dedup cache
export const PATH_THROTTLE_STATE_MAX = 10000; // Max (context,path) entries in the throttle state

// Outbound delta deduplication. signalk-server's subscriptionmanager can
// deliver the same cached/live pair about one fixed-policy window apart;
// 1500 ms catches that without suppressing legitimate periodic resends.
export const OUTBOUND_DUPLICATE_SUPPRESS_MS = 1500;
export const SUPPRESSED_DUPLICATE_STATS_MAX_SIZE = 50;
export const OUTBOUND_DEDUPE_CLEANUP_INTERVAL_MS = 1000;
export const OUTBOUND_DEDUPE_MAX_ENTRIES = 5000;

// Source replication registry. 7-day TTL chosen to retain records across a
// typical maintenance gap; 5000 records covers the busiest production
// boats observed with N2K source-address rotation churn.
export const SOURCE_REGISTRY_MAX_RECORDS = 5000;
export const SOURCE_REGISTRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A structured `source` longer than this as JSON is always sent as an object
// and never referenced by digest (codec/source-elision.ts); typical NMEA 2000
// sources are a few hundred characters. The receiver's digest cache is capped
// in entries and in total length across all clients, each entry counting its
// key (client, digest) plus the source's JSON.
export const SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH = 2048;
export const SOURCE_REF_CACHE_MAX_ENTRIES = 5000;
export const SOURCE_REF_CACHE_MAX_JSON_LENGTH = 4 * 1024 * 1024;
// Minimum time between the FULL_STATUS_REQUESTs a server sends one client
// session because a source reference it received was unknown.
export const SOURCE_REF_RESEND_REQUEST_INTERVAL_MS = 1000;

// Source snapshot replication (per-peer source tree)
export const SOURCE_SNAPSHOT_INTERVAL_MS = 60_000;
export const SOURCE_SNAPSHOT_MAX_PROVIDERS = 256;
export const SOURCE_SNAPSHOT_MAX_KEY_LENGTH = 128;
export const SOURCE_SNAPSHOT_MAX_STRING_LENGTH = 1024;
export const SOURCE_SNAPSHOT_MAX_DEPTH = 8;
// Per-container limits inside a provider — without these, an authorised
// peer could stay within depth/string rules and still force large
// allocations by sending one extremely wide array or object.
export const SOURCE_SNAPSHOT_MAX_ARRAY_LENGTH = 256;
export const SOURCE_SNAPSHOT_MAX_OBJECT_KEYS = 256;

// Delta send retry behaviour
export const DELTA_SEND_MAX_RETRIES = 1;
export const DELTA_SEND_RETRY_BACKOFF_MS = 100;

// Full-status snapshot replay backpressure
export const SNAPSHOT_REPLAY_CHUNK_SIZE = 50; // Yield to event loop every N deltas

// HELLO payload bound (UDP MTU is already a soft cap; reject anything larger)
export const HELLO_PAYLOAD_MAX_BYTES = 4096;

// HELLO handshake retry. HELLO is unacknowledged at the packet level and a
// single lost datagram leaves the server with no epoch for this peer, which
// disables anti-replay enforcement for the session and drops its telemetry as
// unidentified. Retry with exponential backoff until any control packet proves
// the server has seen this source port.
export const HELLO_RETRY_BASE_MS = 1000;
export const HELLO_RETRY_MAX_MS = 30000;

/**
 * How long a server does not answer a new client that has not said HELLO, if that can have
 * got lost. Without an answer it comes again, after 1, 3 and 7 s.
 */
export const HELLO_WAIT_MS = 10000;

/**
 * ACK silence after which a confirmed handshake is treated as stale and the
 * client re-HELLOs.
 *
 * Confirming the handshake once is not enough: the peer can lose the session
 * it confirmed. A server restart clears its epoch and replay-guard state, and
 * a NAT/CGNAT rebind moves the client to a source port the server has never
 * handshaked. In both cases every DATA packet is then refused — on the
 * epoch-bound path it fails authentication, on the legacy path it trips the
 * unhandshaked-port rule — so no ACK is ever produced and nothing else would
 * ever prompt another HELLO. The link stays dead until the process restarts.
 *
 * Sized well above the ACK cadence and the recovery-burst window so a merely
 * quiet link is never mistaken for a lost session.
 */
export const HELLO_REHANDSHAKE_ACK_IDLE_MS = 30000;

/** A server that answers after this long a silence gets one more HELLO: it may see a new client. */
export const HELLO_AFTER_SILENCE_MS = 5000;

/** It is repeated once after this long, as links are often lossy after an outage. */
export const HELLO_REPEAT_MS = 30000;

/**
 * Cadence for re-sending HELLO on a live link.
 *
 * HELLO_REHANDSHAKE_ACK_IDLE_MS only covers the silent-failure case. A server
 * that restarts in under that threshold while client traffic keeps flowing
 * re-mints the session from the first DATA packet — with no client identity
 * and epoch 0 — and resumes ACKing immediately, so the idle trigger never
 * fires. Telemetry then stays unattributed and anti-replay stays disarmed for
 * the remaining life of the connection. A periodic HELLO (idempotent
 * server-side) bounds that window to this cadence at the cost of one small
 * packet.
 */
export const HELLO_REFRESH_INTERVAL_MS = 300000;

// Enhanced monitoring
export const MONITORING_HEATMAP_BUCKETS = 60; // Number of time buckets for packet loss heatmap
export const MONITORING_HEATMAP_BUCKET_DURATION = 5000; // Duration of each bucket (5 seconds)
export const MONITORING_RETRANSMIT_HISTORY_SIZE = 120; // Retransmission rate history entries (10 minutes at 5s)
export const MONITORING_PATH_LATENCY_WINDOW = 50; // Latency samples per path
export const MONITORING_ALERT_COOLDOWN = 60000; // Alert cooldown period (1 minute)
export const PACKET_CAPTURE_MAX_PACKETS = 1000; // Max packets in capture buffer
export const PACKET_INSPECTOR_MAX_CLIENTS = 5; // Max concurrent WebSocket inspector clients

/**
 * Calculates max deltas per batch based on average bytes per delta
 * @param avgBytes - Average bytes per delta
 * @returns Clamped max deltas per batch
 */
export function calculateMaxDeltasPerBatch(avgBytes: number): number {
  const raw = Math.floor((MAX_SAFE_UDP_PAYLOAD * SMART_BATCH_SAFETY_MARGIN) / avgBytes);
  return Math.max(SMART_BATCH_MIN_DELTAS, Math.min(SMART_BATCH_MAX_DELTAS, raw));
}

/**
 * Clamp a single bytes-per-delta observation before it feeds the smart-batch
 * EMA. Aggressive per-path throttling/dedup can collapse a batch to a single
 * delta whose packet is dominated by fixed overhead (compression header,
 * crypto IV + auth tag) or that is itself oversized. Without a bound, one such
 * outlier sample can drag the rolling average to an extreme and keep the
 * batcher mis-sized long after the burst passes. Clamping each sample to
 * [1, MAX_SAFE_UDP_PAYLOAD] keeps the EMA stable while still letting it track
 * genuine payload-size shifts.
 *
 * @param bytesPerDelta - Raw observation (packet bytes / deltas in packet)
 * @returns Sample clamped to a sane range
 */
export function clampBytesPerDeltaSample(bytesPerDelta: number): number {
  if (!Number.isFinite(bytesPerDelta) || bytesPerDelta < 1) return 1;
  return Math.min(MAX_SAFE_UDP_PAYLOAD, bytesPerDelta);
}

/**
 * Version stamped into a saved plugin configuration.
 *
 * Exists so a future release can tell which shape a stored config was written
 * in and migrate it. Bump it only alongside a migration that handles the
 * previous value.
 */
export const CURRENT_CONFIG_SCHEMA_VERSION = 1;

// ── Fleet sharing (protocol-v3-spec §15) ─────────────────────────────────────

export const FLEET_CAPABILITY = "fleet-v1";
/** Server re-sends HELLO_ACK to an accepted session idle this long. */
export const FLEET_KEEPALIVE_MS = 20000;
/** Client re-sends HELLO when no fleet packet arrived for this long. */
export const FLEET_LIVENESS_TIMEOUT_MS = 60000;
/** HELLOs without a HELLO_ACK before the client reports `not-offered`. */
export const FLEET_HELLO_ATTEMPTS_BEFORE_NOT_OFFERED = 3;
/**
 * How long a client keeps NAKing a fleet gap before giving up on it: at least
 * the server's whole recovery (2 s × (3 + 1) retransmit chances), so a lost
 * packet ends delivered or abandoned on the server, never ACKed past.
 */
export const FLEET_NAK_WINDOW_MS = 8000;
/** Contexts a client remembers as learned from the fleet (§15.7). */
export const FLEET_LEARNED_MAX = 10000;
/** A learned context is forgotten after this long without a fleet packet. */
export const FLEET_LEARNED_TTL_MS = 24 * 60 * 60 * 1000;
/** A server remembers which members relay a context for this long (§15.6). */
export const FLEET_RELAY_MEMORY_MS = 24 * 60 * 60 * 1000;
/** Contexts whose relaying members a server remembers. */
export const FLEET_RELAY_MAX_CONTEXTS = 20000;
/** The learned-context set is saved to disk at most this often. */
export const FLEET_LEARNED_SAVE_INTERVAL_MS = 60000;
/** Minimum spacing of join snapshots per session. */
export const FLEET_SNAPSHOT_MIN_INTERVAL_MS = 10000;
/** Retransmit FLEET_DATA still unacknowledged after this long. */
export const FLEET_RETRANSMIT_AFTER_MS = 2000;
/**
 * A FLEET_NAK resends a packet at most this often. The client repeats its
 * NAK every nakTimeout until the gap fills; without the spacing those
 * repeats would spend every retransmit within one round trip, inside the
 * same burst of loss.
 */
export const FLEET_NAK_RETRANSMIT_MIN_MS = 1000;
/** Retransmits per FLEET_DATA packet. Values are coalesced and re-sent when
 *  they change, so a packet lost three times is cheaper to drop than to chase. */
export const FLEET_MAX_RETRANSMITS = 3;
/** Per-session FLEET_DATA retransmit queue capacity. */
export const FLEET_RETRANSMIT_QUEUE_SIZE = 512;
/** Values packed into one FLEET_DATA packet. */
export const FLEET_VALUES_PER_PACKET = 40;
/** Minimum spacing between FLEET_ACKs sent by a client. */
export const FLEET_ACK_MIN_INTERVAL_MS = 200;
/** Inbound FLEET_DATA packets per second a client accepts. */
export const FLEET_MAX_INBOUND_PACKETS_PER_SEC = 200;
/** Maximum base64 length of the encrypted HELLO `fleet` field. */
export const FLEET_IDENTITY_MAX_LENGTH = 2048;
/** Limits on each fleet `pathFilter` list; validation and the HELLO decoder share them. */
export const FLEET_PATH_FILTER_MAX_PATTERNS = 32;
export const FLEET_PATH_PATTERN_MAX_LENGTH = 128;
/** Maximum missing sequences in one FLEET_NAK. */
export const FLEET_MAX_NAK_SEQUENCES = 64;
/**
 * A client takes a FLEET_DATA so far ahead of the one it expects for a new start, and
 * asks for nothing before it (SequenceTracker: more than 1024).
 */
export const FLEET_STREAM_SKIP = 1025;
/** Default and bounds for the per-session fleet byte rate. */
export const FLEET_DEFAULT_MAX_BYTES_PER_SEC = 8192;
export const FLEET_MIN_MAX_BYTES_PER_SEC = 256;
export const FLEET_MAX_MAX_BYTES_PER_SEC = 1048576;
/** Default and bounds for the fleet flush interval. */
export const FLEET_DEFAULT_BATCH_INTERVAL_MS = 1000;
export const FLEET_MIN_BATCH_INTERVAL_MS = 100;
export const FLEET_MAX_BATCH_INTERVAL_MS = 10000;
/** Loss-adaptive fleet rate: multiplicative decrease on loss, at most once
 *  per backoff interval; additive recovery per second once loss stops. */
export const FLEET_RATE_BACKOFF_FACTOR = 0.7;
export const FLEET_RATE_MIN_FACTOR = 0.1;
export const FLEET_RATE_BACKOFF_INTERVAL_MS = 1000;
export const FLEET_RATE_RECOVERY_DELAY_MS = 2000;
export const FLEET_RATE_RECOVERY_PER_SEC = 0.05;
/** Path prefix never shared over the fleet channel (link telemetry). */
export const FLEET_EXCLUDED_PATH_PREFIX = "networking.edgeLink.";
