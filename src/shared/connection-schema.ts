/**
 * Single source of truth for the connection configuration schema.
 *
 * Both the backend `plugin.schema` in `src/index.ts` (used by Signal K's
 * default admin UI and served via the `/plugin-schema` route for default
 * extraction) and the frontend RJSF form in
 * `src/webapp/components/PluginConfigurationPanel.tsx` consume the fragments
 * exported here. Adding or editing a connection field must happen in this
 * module; the two consumers then render it identically.
 *
 * The fragments are typed as plain `Record<string, unknown>` so they can be
 * imported by both the server-side TypeScript build and the webapp build
 * without pulling `@rjsf/utils` into the server bundle. The webapp casts
 * results to `RJSFSchema` at call sites.
 */

import { PBKDF2_ITERATIONS } from "../foundation/crypto-constants";
import {
  FLEET_PATH_FILTER_MAX_PATTERNS,
  FLEET_PATH_PATTERN_MAX_LENGTH
} from "../foundation/constants";

export type SchemaFragment = Record<string, unknown>;

// ── Common (client + server) ──────────────────────────────────────────────────

/**
 * Options that only affect the SENDING side. Every consumer lives on the client
 * send path (delta-sender / metadata-sender / source-snapshot / v1-helpers);
 * the receiver auto-detects the wire encoding rather than reading config. They
 * are therefore offered in client mode only, and `sanitizeConnectionConfig`
 * strips them from server connections.
 */
export const SENDER_ONLY_KEYS = [
  "pathFilter",
  "pathPrecision",
  "pathThrottle",
  "brotliQuality",
  "useValueDedup",
  "useCompactDeltas",
  "heartbeatInterval"
] as const;

/** Just the sender-only entries, for the client branch of the schemas. */
export function senderOnlyProperties(): Record<string, SchemaFragment> {
  const out: Record<string, SchemaFragment> = {};
  for (const key of SENDER_ONLY_KEYS) {
    if (commonConnectionProperties[key]) out[key] = commonConnectionProperties[key];
  }
  return out;
}

/** `commonConnectionProperties` minus the sender-only entries. */
export function serverConnectionProperties(): Record<string, SchemaFragment> {
  const out: Record<string, SchemaFragment> = { ...commonConnectionProperties };
  for (const key of SENDER_ONLY_KEYS) {
    delete out[key];
  }
  return out;
}

export const commonConnectionProperties: Record<string, SchemaFragment> = {
  /**
   * Stable identity for a connection across saves.
   *
   * Declared here so connections authored in Signal K's built-in plugin UI get
   * one too. Without it only the Edge Link panel minted IDs, and the redacted-
   * secret restore on save had to fall back to matching by array index plus
   * name — which a rename breaks, so renaming a built-in-UI connection failed
   * with "has redacted secretKey, but no stored secretKey exists".
   *
   * Not operator-facing: hidden in the panel's ui:schema and assigned
   * automatically.
   */
  connectionId: {
    type: "string",
    title: "Connection ID",
    description:
      "Internal identifier used to match this connection across saves. Assigned automatically — leave blank.",
    maxLength: 80
  },
  name: {
    type: "string",
    title: "Connection Name",
    description:
      "Human-readable label for this connection (e.g. 'Shore Server', 'Sat Client'). Used to namespace config files and Signal K metrics paths.",
    default: "connection",
    maxLength: 40
  },
  serverType: {
    type: "string",
    title: "Operation Mode",
    description: "Select Server to receive data, or Client to send data.",
    default: "client",
    oneOf: [
      { const: "server", title: "Server Mode – Receive Data" },
      { const: "client", title: "Client Mode – Send Data" }
    ]
  },
  udpPort: {
    // "integer": validateConnectionConfig rejects a fractional port on save.
    type: "integer",
    title: "UDP Port",
    description: "UDP port for data transmission (must match on both ends).",
    default: 4446,
    minimum: 1024,
    maximum: 65535
  },
  secretKey: {
    type: "string",
    title: "Encryption Key",
    description:
      "32-byte secret key: 32-character ASCII, 64-character hex, or base64 (standard or URL-safe) encoding of 32 bytes.",
    minLength: 32,
    maxLength: 64,
    // 32-byte form: restrict to printable, non-whitespace ASCII so a pasted
    // key with stray newlines / control bytes is surfaced immediately
    // instead of silently breaking authentication. Hex (64) and base64 (43+,
    // standard `+/` or URL-safe `-_`) alternatives match their respective
    // alphabets — kept in sync with normalizeKey()/validateSecretKey().
    pattern: "^(?:[\\x21-\\x7E]{32}|[0-9a-fA-F]{64}|[A-Za-z0-9+/_-]{43}=?)$"
  },
  stretchAsciiKey: {
    type: "boolean",
    title: "Stretch 32-char ASCII Key (PBKDF2)",
    description: `When the secretKey is 32-character ASCII, route it through PBKDF2-SHA256 (${PBKDF2_ITERATIONS.toLocaleString("en-US")} iterations) to raise it to full 256-bit AES strength. Hex and base64 keys are unaffected. BOTH ENDS OF THE CONNECTION MUST USE THE SAME SETTING — otherwise authentication will fail and every packet will be dropped.`,
    default: false
  },
  authenticatedHeaders: {
    type: "boolean",
    title: "Authenticate Packet Headers (v3)",
    description:
      "Bind each DATA/METADATA packet header (type, flags, sequence, length) to the encrypted payload with an HMAC tag, preventing an on-path attacker from tampering with header fields such as the sequence number. Adds 16 bytes per packet. Enabled by default (v3). BOTH ENDS MUST USE THE SAME SETTING — otherwise authentication fails and every DATA and METADATA packet is dropped; only disable it if both peers are configured with it off.",
    default: true
  },
  epochBoundAuth: {
    type: "boolean",
    title: "Bind Authentication to Connection Epoch (v3)",
    description:
      "Additionally bind each packet's authentication tag to the connection epoch negotiated in the HELLO handshake, so a captured packet only authenticates inside the epoch it was sent in. This closes the remaining replay path, where a packet replayed from a spoofed source address the receiver has never seen lands on a fresh anti-replay guard that has no epoch to enforce against. Requires 'Authenticate Packet Headers'. Adds no bytes on the wire. Disabled by default. BOTH ENDS MUST USE THE SAME SETTING AND BOTH MUST RUN 4.0.0 OR LATER — an older peer computes the tag without the epoch, so every packet would be dropped. Enable it once your whole fleet is upgraded.",
    default: false
  },
  useMsgpack: {
    type: "boolean",
    title: "Use MessagePack",
    description:
      "Binary serialization for smaller payloads. v3 receivers detect it per packet; v1 needs the same setting on both ends.",
    default: false
  },
  useValueDedup: {
    type: "boolean",
    title: "Deduplicate Unchanged Values",
    description:
      "Replace outbound values that are identical to the previously sent value with a small " +
      "sentinel. The receiving server restores the value from its cache before injecting into Signal K. " +
      "Big win on rarely-changing status paths (modes, states, enums). " +
      "Client only, Advanced (v3) only: the server decodes it automatically and needs no setting, " +
      "but a server build without value dedup support injects the sentinel as the value.",
    default: false
  },
  useCompactDeltas: {
    type: "boolean",
    title: "Use Compact Delta Encoding",
    description:
      "Encode delta arrays as positional msgpack arrays instead of named JSON objects, " +
      "eliminating 70-100 bytes of repeated field names per delta. " +
      "Requires useMsgpack: true. Client only, Advanced (v3) only: the server decodes it " +
      "automatically and needs no setting.",
    default: false
  },
  pathFilter: {
    type: "object",
    title: "Path Filter",
    description:
      "Allowlist and/or blocklist of Signal K paths to forward over the link. " +
      "Filtered paths are dropped before any other processing, so they incur zero per-packet overhead. " +
      "allow: only paths matching at least one pattern are forwarded. " +
      "deny: paths matching any pattern are dropped (evaluated after allow). " +
      'Glob: "navigation.*" matches any path starting with "navigation."; ' +
      '"*" matches all paths; exact strings are matched literally. ' +
      "Local-only — the receiver is not affected.",
    properties: {
      allow: {
        type: "array",
        title: "Allow patterns",
        items: { type: "string", minLength: 1 }
      },
      deny: {
        type: "array",
        title: "Deny patterns",
        items: { type: "string", minLength: 1 }
      }
    },
    additionalProperties: false
  },
  brotliQuality: {
    // "integer", not "number": validateConnectionConfig requires an integer, so
    // a plain number input let the UI submit e.g. 6.5 with no client-side error
    // and then fail the save.
    type: "integer",
    title: "Brotli Quality (0-11)",
    description:
      "Compression quality for outbound packets. Higher values produce smaller packets at higher CPU cost. " +
      "0 = fastest, 11 = highest ratio (~3-5× CPU vs default 6). " +
      "Local-only setting — peers do not need to match. Default 6 (balanced).",
    default: 6,
    minimum: 0,
    maximum: 11
  },
  pathPrecision: {
    type: "object",
    title: "Per-Path Numeric Precision",
    description:
      "Round outbound numeric values to N decimal places, per Signal K path. " +
      'Example: { "navigation.speedOverGround": 2, "environment.outside.pressure": 0 }. ' +
      'Use dotted paths for nested values (e.g. "navigation.position.latitude"). ' +
      "LOSSY — the receiver sees the rounded value. Paths not listed are sent at full precision.",
    additionalProperties: { type: "integer", minimum: 0, maximum: 15 }
  },
  pathThrottle: {
    type: "object",
    title: "Per-Path Throttle / Deadband",
    description:
      "Drop outbound values that arrive too quickly (minIntervalMs) or whose absolute " +
      "change vs the previous sent value is below a threshold (deadband). Both rules " +
      "apply independently — a value passes only if BOTH allow it. " +
      'Example: { "propulsion.main.revolutions": { "minIntervalMs": 500 }, ' +
      '"electrical.batteries.house.voltage": { "minIntervalMs": 5000, "deadband": 0.05 } }. ' +
      "Paths not listed are not throttled.",
    additionalProperties: {
      type: "object",
      properties: {
        minIntervalMs: { type: "integer", minimum: 0, maximum: 3600000 },
        deadband: { type: "number", minimum: 0 }
      },
      additionalProperties: false
    }
  },
  usePathDictionary: {
    type: "boolean",
    title: "Use Path Dictionary",
    description:
      "Encode paths as numeric IDs for bandwidth savings. Sender-side; the receiver needs no matching setting.",
    default: false
  },
  protocolVersion: {
    type: "number",
    title: "Protocol Version",
    description:
      'Basic (v1): encrypted UDP. Advanced (v3): adds reliable delivery, bonding, metrics, and authenticated control packets. String aliases "basic" and "advanced" are accepted in config files. Must match on both ends.',
    default: 1,
    oneOf: [
      { const: 1, title: "Basic – Standard encrypted UDP (v1)" },
      { const: 3, title: "Advanced – Reliability, bonding, authenticated control (v3)" }
    ]
  }
};

// ── Client-only transport / reachability fields ───────────────────────────────

/**
 * v1-only ping monitor fields. reliable v3 derives RTT from HEARTBEAT/ACK exchanges
 * inside the reliable pipeline, so the external ping monitor (and these
 * fields) is not used for protocolVersion >= 2.
 */
export const v1ClientPingProperties: Record<string, SchemaFragment> = {
  testAddress: {
    type: "string",
    title: "Connectivity Test Address (v1 only)",
    description: "Host used for reachability checks (e.g. 8.8.8.8). v1 only.",
    default: "127.0.0.1"
  },
  testPort: {
    type: "integer",
    title: "Connectivity Test Port (v1 only)",
    description: "Port used for reachability checks (e.g. 53, 80, or 443). v1 only.",
    default: 80,
    minimum: 1,
    maximum: 65535
  },
  pingIntervalTime: {
    type: "number",
    title: "Check Interval (minutes, v1 only)",
    description: "Frequency of network reachability checks. v1 only.",
    default: 1,
    minimum: 0.1,
    maximum: 60
  }
};

export const clientTransportProperties: Record<string, SchemaFragment> = {
  udpAddress: {
    type: "string",
    title: "Server Address",
    description: "IP address or hostname of the remote Signal K endpoint.",
    default: "127.0.0.1"
  },
  helloMessageSender: {
    type: "integer",
    title: "Heartbeat Interval (seconds)",
    description: "Send periodic heartbeat messages to keep NAT/firewall mappings alive.",
    default: 60,
    minimum: 10,
    maximum: 3600
  },
  heartbeatInterval: {
    type: "number",
    title: "NAT Keepalive Heartbeat Interval (ms)",
    description:
      "Reliable protocol v3 only. How often to send UDP heartbeat packets for NAT traversal. Typical NAT timeouts range from 30s to 120s.",
    default: 25000,
    minimum: 5000,
    maximum: 120000
  }
};

// ── reliable v3 reliability (client pipeline — retransmit queue) ────────────────────

export const clientReliabilityProperty: SchemaFragment = {
  type: "object",
  title: "Reliability Settings (reliable protocol v3 only)",
  description:
    "Requires reliable protocol v3. Controls retransmit queue behavior and packet retry limits.",
  properties: {
    retransmitQueueSize: {
      type: "number",
      title: "Retransmit Queue Size",
      description: "Maximum number of sent packets stored for potential retransmission.",
      default: 5000,
      minimum: 100,
      maximum: 50000
    },
    maxRetransmits: {
      type: "number",
      title: "Max Retransmit Attempts",
      description: "Maximum resend attempts before a packet is dropped from the retransmit queue.",
      default: 3,
      minimum: 1,
      maximum: 20
    },
    retransmitMaxAge: {
      type: "number",
      title: "Retransmit Max Age (ms)",
      description: "Expire stale unacknowledged packets older than this age.",
      default: 120000,
      minimum: 1000,
      maximum: 300000
    },
    retransmitMinAge: {
      type: "number",
      title: "Retransmit Min Age (ms)",
      description: "Minimum packet age before expiration is allowed.",
      default: 10000,
      minimum: 200,
      maximum: 30000
    },
    retransmitRttMultiplier: {
      type: "number",
      title: "RTT Expiry Multiplier",
      description: "Dynamic expiry age = RTT × this multiplier.",
      default: 12,
      minimum: 2,
      maximum: 20
    },
    ackIdleDrainAge: {
      type: "number",
      title: "ACK Idle Drain Age (ms)",
      description: "If ACKs are idle longer than this, expiry becomes more aggressive.",
      default: 20000,
      minimum: 500,
      maximum: 30000
    },
    forceDrainAfterAckIdle: {
      type: "boolean",
      title: "Force Drain After ACK Idle",
      description: "When enabled, clear retransmit queue if no ACKs arrive for too long.",
      default: false
    },
    forceDrainAfterMs: {
      type: "number",
      title: "Force Drain Timeout (ms)",
      description: "ACK idle duration before force-draining retransmit queue to zero.",
      default: 45000,
      minimum: 2000,
      maximum: 120000
    },
    recoveryBurstEnabled: {
      type: "boolean",
      title: "Recovery Burst Enabled",
      description: "When ACKs return after outage, rapidly retransmit queued packets to catch up.",
      default: true
    },
    recoveryBurstSize: {
      type: "number",
      title: "Recovery Burst Size",
      description: "Max queued packets to retransmit per recovery burst cycle.",
      default: 100,
      minimum: 10,
      maximum: 1000
    },
    recoveryBurstIntervalMs: {
      type: "number",
      title: "Recovery Burst Interval (ms)",
      description: "Interval between recovery burst cycles while backlog exists.",
      default: 200,
      minimum: 50,
      maximum: 5000
    },
    recoveryAckGapMs: {
      type: "number",
      title: "Recovery ACK Gap (ms)",
      description: "Minimum ACK silence before triggering fast recovery bursts.",
      default: 4000,
      minimum: 500,
      maximum: 120000
    }
  }
};

// ── fleet sharing (reliable protocol v3, protocol-v3-spec §15) ───────────────

/**
 * A fresh object per use: the server and client fleet schemas both embed it,
 * and the Signal K plugin checker (and JSON storage) treat a shared object as
 * a repeated reference.
 */
function fleetPatternList(title: string): SchemaFragment {
  return {
    type: "array",
    title,
    maxItems: FLEET_PATH_FILTER_MAX_PATTERNS,
    items: { type: "string", minLength: 1, maxLength: FLEET_PATH_PATTERN_MAX_LENGTH }
  };
}

function fleetPathFilterProperty(): SchemaFragment {
  return {
    type: "object",
    title: "Fleet Path Filter",
    description:
      'Glob allowlist/blocklist, same syntax as pathFilter ("navigation.*", "*", exact paths). ' +
      "Paths under networking.edgeLink.* are never shared.",
    properties: {
      allow: fleetPatternList("Allow patterns"),
      deny: fleetPatternList("Deny patterns")
    },
    additionalProperties: false
  };
}

export const serverFleetSharingProperty: SchemaFragment = {
  type: "object",
  title: "Fleet Sharing (reliable protocol v3 only)",
  description:
    "Send each client the other clients' vessel data over the session the client opened. " +
    "Clients need no inbound port. A client never receives its own vessel. " +
    "Clients must also enable fleet sharing.",
  properties: {
    enabled: { type: "boolean", title: "Enable fleet sharing", default: false },
    scope: {
      type: "string",
      title: "Scope",
      description:
        "fleet: only vessels declared by clients of this server connection. " +
        "all: every vessel in this server's Signal K tree, including AIS targets.",
      enum: ["fleet", "all"],
      default: "fleet"
    },
    includeServerVessel: {
      type: "boolean",
      title: "Include this server's own vessel",
      description: "Also share this server's own vessel, for a hub that is itself a vessel.",
      default: false
    },
    pathFilter: fleetPathFilterProperty(),
    maxBytesPerSec: {
      type: "integer",
      title: "Max bytes per second per client",
      description:
        "Fleet data budget per client. Over budget, values wait and only the newest value per path is sent.",
      default: 8192,
      minimum: 256,
      maximum: 1048576
    },
    batchIntervalMs: {
      type: "integer",
      title: "Batch interval (ms)",
      description: "How often coalesced fleet values are flushed to each client.",
      default: 1000,
      minimum: 100,
      maximum: 10000
    }
  }
};

export const clientFleetSharingProperty: SchemaFragment = {
  type: "object",
  title: "Fleet Sharing (reliable protocol v3 only)",
  description:
    "Receive other vessels' data from the server over this connection. The server must enable fleet sharing too. " +
    "Not available with bonding.",
  properties: {
    enabled: { type: "boolean", title: "Enable fleet sharing", default: false },
    pathFilter: fleetPathFilterProperty(),
    maxBytesPerSec: {
      type: "integer",
      title: "Requested max bytes per second",
      description:
        "Ceiling this client asks for. The server uses the lower of this and its own limit. Empty = server limit.",
      minimum: 256,
      maximum: 1048576
    }
  }
};

// ── reliable v3 reliability (server pipeline — ACK/NAK timing) ──────────────────────

export const requestFullStatusOnRestartProperty: SchemaFragment = {
  type: "boolean",
  title: "Request Full Status on Server Start (reliable protocol v3 only)",
  description:
    "When enabled, the server sends a request to each client on first contact asking it to replay its complete current values snapshot. This rebuilds the server's state immediately after a restart instead of waiting for incremental deltas to arrive.",
  default: false
};

export const serverReliabilityProperty: SchemaFragment = {
  type: "object",
  title: "Reliability Settings (reliable protocol v3 only)",
  description: "Requires reliable protocol v3. Controls ACK/NAK timing for reliable delivery.",
  properties: {
    ackInterval: {
      type: "number",
      title: "ACK Interval (ms)",
      description: "How often server sends cumulative ACK updates.",
      default: 100,
      minimum: 20,
      maximum: 5000
    },
    ackResendInterval: {
      type: "number",
      title: "ACK Resend Interval (ms)",
      description: "Re-send duplicate ACK periodically to recover from lost ACK packets.",
      default: 1000,
      minimum: 100,
      maximum: 10000
    },
    nakTimeout: {
      type: "number",
      title: "NAK Timeout (ms)",
      description: "Delay before requesting retransmission for missing sequence numbers.",
      default: 100,
      minimum: 20,
      maximum: 5000
    },
    // Receiver-side, so it belongs beside the other ACK/NAK timings. Offering
    // it on client connections let an operator set a value that
    // validateConnectionConfig only accepts in server mode and that no client
    // code path reads — a setting that appeared to save and did nothing.
    maxNakRounds: {
      type: "number",
      title: "Max NAK Rounds",
      description:
        "Receiver side: how many times a missing packet is re-requested before the window advances past it. Should exceed the sender's Max Retransmit Attempts, since a lost NAK still consumes a round.",
      default: 5,
      minimum: 1,
      maximum: 25
    }
  }
};

// ── reliable v3 congestion control (client) ─────────────────────────────────────────

export const congestionControlProperty: SchemaFragment = {
  type: "object",
  title: "Dynamic Congestion Control (reliable protocol v3 only)",
  description:
    "Requires reliable protocol v3. AIMD algorithm to dynamically adjust send rate based on network conditions.",
  properties: {
    enabled: {
      type: "boolean",
      title: "Enable Congestion Control",
      description: "Automatically adjust delta timer based on RTT and packet loss.",
      default: false
    },
    targetRTT: {
      type: "number",
      title: "Target RTT (ms)",
      description: "RTT threshold above which send rate is reduced.",
      default: 200,
      minimum: 50,
      maximum: 2000
    },
    nominalDeltaTimer: {
      type: "number",
      title: "Nominal Delta Timer (ms)",
      description: "Preferred steady-state send interval.",
      default: 1000,
      minimum: 100,
      maximum: 10000
    },
    minDeltaTimer: {
      type: "number",
      title: "Minimum Delta Timer (ms)",
      description: "Fastest allowed send interval.",
      default: 100,
      minimum: 50,
      maximum: 1000
    },
    maxDeltaTimer: {
      type: "number",
      title: "Maximum Delta Timer (ms)",
      description: "Slowest allowed send interval.",
      default: 5000,
      minimum: 1000,
      maximum: 30000
    }
  }
};

// ── reliable v3 connection bonding (client) ─────────────────────────────────────────

export const bondingProperty: SchemaFragment = {
  type: "object",
  title: "Connection Bonding (reliable protocol v3 only)",
  description:
    "Requires reliable protocol v3. Dual-link bonding with automatic failover between primary and backup connections.",
  properties: {
    enabled: {
      type: "boolean",
      title: "Enable Connection Bonding",
      description: "Enable dual-link bonding with automatic failover.",
      default: false
    },
    mode: {
      type: "string",
      title: "Bonding Mode",
      description: "Bonding operating mode.",
      default: "main-backup",
      oneOf: [
        {
          const: "main-backup",
          title: "Main/Backup – Failover to backup when primary degrades"
        }
      ]
    },
    primary: {
      type: "object",
      title: "Primary Link",
      description: "Primary connection (e.g. LTE modem).",
      properties: {
        address: { type: "string", title: "Server Address", default: "127.0.0.1" },
        port: {
          type: "integer",
          title: "UDP Port",
          default: 4446,
          minimum: 1024,
          maximum: 65535
        },
        interface: {
          type: "string",
          title: "Bind Interface (optional)",
          description: "Network interface IP to bind to."
        }
      }
    },
    backup: {
      type: "object",
      title: "Backup Link",
      description: "Backup connection (e.g. Starlink, satellite).",
      properties: {
        address: { type: "string", title: "Server Address", default: "127.0.0.1" },
        port: {
          type: "integer",
          title: "UDP Port",
          default: 4447,
          minimum: 1024,
          maximum: 65535
        },
        interface: {
          type: "string",
          title: "Bind Interface (optional)",
          description: "Network interface IP to bind to."
        }
      }
    },
    failover: {
      type: "object",
      title: "Failover Thresholds",
      description: "Configure when failover is triggered.",
      properties: {
        rttThreshold: {
          type: "number",
          title: "RTT Threshold (ms)",
          default: 500,
          minimum: 100,
          maximum: 5000
        },
        lossThreshold: {
          type: "number",
          title: "Packet Loss Threshold (0-1)",
          default: 0.1,
          minimum: 0.01,
          maximum: 0.5
        },
        healthCheckInterval: {
          type: "number",
          title: "Health Check Interval (ms)",
          default: 1000,
          minimum: 500,
          maximum: 10000
        },
        failbackDelay: {
          type: "number",
          title: "Failback Delay (ms)",
          default: 30000,
          minimum: 5000,
          maximum: 300000
        },
        heartbeatTimeout: {
          type: "number",
          title: "Heartbeat Timeout (ms)",
          default: 5000,
          minimum: 1000,
          maximum: 30000
        }
      }
    }
  }
};

// ── Client-only notifications toggle ──────────────────────────────────────────

export const enableNotificationsProperty: SchemaFragment = {
  type: "boolean",
  title: "Enable Signal K Notifications",
  description: "Emit Signal K notifications for alerts and failover events.",
  default: false
};

// ── Client-only: skip forwarding plugin-generated data ────────────────────────

export const skipOwnDataProperty: SchemaFragment = {
  type: "boolean",
  title: "Skip Plugin's Own Data",
  description:
    "Do not forward data this plugin publishes locally over the link: strips entries under 'networking.edgeLink.*'. This setting keeps RTT paths ('networking.modem.rtt', 'networking.edgeLink.rtt' and their per-instance forms) so both ends keep link-health visibility, leaves other 'networking.modem.*' paths intact, and does not stop the Advanced (v3) telemetry packet. A pathFilter can still remove any of them.",
  default: false
};

// ── reliable v3 monitoring alert thresholds (client) ────────────────────────────────

export const alertThresholdsProperty: SchemaFragment = {
  type: "object",
  title: "Monitoring Alert Thresholds (reliable protocol v3 only)",
  description: "Customize warning/critical thresholds for network monitoring alerts.",
  properties: {
    rtt: {
      type: "object",
      title: "RTT Thresholds",
      properties: {
        warning: { type: "number", title: "Warning RTT (ms)", default: 300 },
        critical: { type: "number", title: "Critical RTT (ms)", default: 800 }
      }
    },
    packetLoss: {
      type: "object",
      title: "Packet Loss Thresholds",
      properties: {
        warning: { type: "number", title: "Warning Loss Ratio", default: 0.03 },
        critical: { type: "number", title: "Critical Loss Ratio", default: 0.1 }
      }
    },
    retransmitRate: {
      type: "object",
      title: "Retransmit Rate Thresholds",
      properties: {
        warning: { type: "number", title: "Warning Retransmit Ratio", default: 0.05 },
        critical: { type: "number", title: "Critical Retransmit Ratio", default: 0.15 }
      }
    },
    jitter: {
      type: "object",
      title: "Jitter Thresholds",
      properties: {
        warning: { type: "number", title: "Warning Jitter (ms)", default: 100 },
        critical: { type: "number", title: "Critical Jitter (ms)", default: 300 }
      }
    },
    queueDepth: {
      type: "object",
      title: "Queue Depth Thresholds",
      properties: {
        warning: { type: "number", title: "Warning Queue Depth", default: 100 },
        critical: { type: "number", title: "Critical Queue Depth", default: 500 }
      }
    }
  }
};

// validateConnectionConfig requires a given bonding link's address and port
// only on a reliable (v2+) connection with bonding enabled: a link object
// replaces the udpAddress/udpPort fallback whole. v1 ignores bonding, and a
// disabled bonding block may keep an incomplete link.
const bondingEnabledCondition: SchemaFragment = {
  properties: { enabled: { const: true } },
  required: ["enabled"]
};
// The validator trims the address, so a blank one is missing too. A fresh
// object per link: the plugin schema must not reference one object twice.
const requiredBondingLink = (): SchemaFragment => ({
  properties: { address: { pattern: "\\S" } },
  required: ["address", "port"]
});
const bondingLinksRequired: SchemaFragment = {
  properties: {
    primary: requiredBondingLink(),
    backup: requiredBondingLink()
  }
};

/** Bonding as the webapp offers it: only on reliable connections. */
const reliableBondingProperty: SchemaFragment = {
  ...bondingProperty,
  if: bondingEnabledCondition,
  then: bondingLinksRequired
};

/** The same requirement on a connection whose protocol version may be v1. */
const clientBondingLinkRequirement: SchemaFragment = {
  if: {
    properties: {
      protocolVersion: { anyOf: [{ type: "number", minimum: 2 }, { const: "advanced" }] },
      bonding: bondingEnabledCondition
    },
    required: ["protocolVersion", "bonding"]
  },
  then: { properties: { bonding: bondingLinksRequired } }
};

// ── Builder consumed by the backend (`plugin.schema` in src/index.ts) ─────────

/**
 * Build the `connections[]` item schema used by Signal K's default admin UI
 * and served via `GET /plugin-schema`. Client-only fields live under
 * `dependencies.serverType.oneOf` so they appear only in client mode.
 */
export function buildConnectionItemSchema(): SchemaFragment {
  return {
    type: "object",
    title: "Connection",
    required: ["serverType", "udpPort", "secretKey"],
    // Sender-only options are attached to the client branch below instead of
    // the shared property set, so server mode does not advertise settings its
    // runtime ignores.
    properties: serverConnectionProperties(),
    dependencies: {
      serverType: {
        oneOf: [
          {
            properties: {
              serverType: { enum: ["server"] },
              requestFullStatusOnRestart: requestFullStatusOnRestartProperty,
              reliability: serverReliabilityProperty,
              fleetSharing: serverFleetSharingProperty
            }
          },
          {
            properties: {
              serverType: { enum: ["client"] },
              ...senderOnlyProperties(),
              ...clientTransportProperties,
              ...v1ClientPingProperties,
              reliability: clientReliabilityProperty,
              congestionControl: congestionControlProperty,
              bonding: bondingProperty,
              enableNotifications: enableNotificationsProperty,
              skipOwnData: skipOwnDataProperty,
              alertThresholds: alertThresholdsProperty,
              fleetSharing: clientFleetSharingProperty
            },
            // testAddress/testPort/pingIntervalTime are validated as v1-only by
            // validateConnectionConfig — they are exposed in the schema so
            // legacy v1 clients can still set them, but they are not required
            // because reliable v3 clients omit them entirely.
            required: ["udpAddress"],
            ...clientBondingLinkRequirement
          }
        ]
      }
    }
  };
}

// ── Builder consumed by the webapp (PluginConfigurationPanel.tsx) ─────────────

/**
 * The handful of fields a user needs to bring a link up. Everything else is
 * tuning with safe defaults and is hidden behind the form's "Advanced
 * settings" toggle (see {@link buildWebappConnectionSchema}'s `advanced` flag).
 */
export const ESSENTIAL_COMMON_KEYS = [
  "name",
  "serverType",
  "udpPort",
  "secretKey",
  "protocolVersion"
] as const;

/**
 * Build the flat per-connection schema consumed by the webapp RJSF form.
 * Unlike the backend variant this is a flat object that is rebuilt whenever
 * the user toggles `serverType`, `protocolVersion`, or the "Advanced settings"
 * disclosure so RJSF re-renders with the right subset of fields.
 *
 * @param advanced - When false, only the essential fields are returned so the
 *   form stays approachable; when true (default) the full field set is exposed.
 *   Hidden fields are never stripped from the stored config — the panel merges
 *   only the keys the active schema manages.
 */
export function buildWebappConnectionSchema(
  isClient: boolean,
  protocolVersion: number | undefined,
  advanced: boolean = true
): SchemaFragment {
  if (!advanced) {
    const basicProps: Record<string, SchemaFragment> = {};
    for (const key of ESSENTIAL_COMMON_KEYS) {
      basicProps[key] = commonConnectionProperties[key];
    }
    const basicRequired = ["serverType", "udpPort", "secretKey"];
    if (isClient) {
      basicProps.udpAddress = clientTransportProperties.udpAddress;
      basicRequired.push("udpAddress");
    }
    return { type: "object", required: basicRequired, properties: basicProps };
  }

  const isReliableProtocol = Number(protocolVersion) >= 2;
  // Sender-only options are meaningless on a server connection (see
  // SENDER_ONLY_KEYS); offering them there would let an operator configure e.g.
  // pathFilter and believe inbound data was being filtered.
  const props: Record<string, SchemaFragment> = isClient
    ? { ...commonConnectionProperties }
    : serverConnectionProperties();
  const required = ["serverType", "udpPort", "secretKey"];

  // useValueDedup / useCompactDeltas are reliable-transport (v3) features; the
  // backend validator rejects them on v1. Remove them from the v1 form so the
  // UI never offers a toggle that would fail validation on save.
  if (!isReliableProtocol) {
    delete props.useValueDedup;
    delete props.useCompactDeltas;
  }

  if (isClient) {
    Object.assign(props, clientTransportProperties);
    props.enableNotifications = enableNotificationsProperty;
    props.skipOwnData = skipOwnDataProperty;
    required.push("udpAddress");
    if (isReliableProtocol) {
      props.reliability = clientReliabilityProperty;
      props.congestionControl = congestionControlProperty;
      props.bonding = reliableBondingProperty;
      props.alertThresholds = alertThresholdsProperty;
      props.fleetSharing = clientFleetSharingProperty;
    } else {
      // v1 client only: external ping monitor for RTT. reliable v3 measures RTT
      // via HEARTBEAT, so these fields are removed entirely from the schema.
      Object.assign(props, v1ClientPingProperties);
      required.push("testAddress", "testPort");
    }
  } else if (isReliableProtocol) {
    props.requestFullStatusOnRestart = requestFullStatusOnRestartProperty;
    props.reliability = serverReliabilityProperty;
    props.fleetSharing = serverFleetSharingProperty;
  }

  return { type: "object", required, properties: props };
}
