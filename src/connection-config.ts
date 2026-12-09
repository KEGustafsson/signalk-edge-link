"use strict";

import { validateSecretKey } from "./codec/crypto";
import { fleetPathFilterFits } from "./codec/fleet-identity";
import {
  FLEET_PATH_FILTER_MAX_PATTERNS,
  FLEET_PATH_PATTERN_MAX_LENGTH
} from "./foundation/constants";
import { SENDER_ONLY_KEYS } from "./shared/connection-schema";
import type {
  ConnectionConfig,
  BondingConfig,
  CongestionControlConfig,
  ReliabilityConfig,
  AlertThresholds,
  PathFilterConfig
} from "./foundation/types";

/** All recognised top-level keys for a ConnectionConfig object; unknown keys are stripped on sanitize. */
export const VALID_CONNECTION_KEYS: string[] = [
  "connectionId",
  "name",
  "serverType",
  "udpPort",
  "secretKey",
  "stretchAsciiKey",
  "authenticatedHeaders",
  "epochBoundAuth",
  "useMsgpack",
  "useValueDedup",
  "useCompactDeltas",
  "pathFilter",
  "usePathDictionary",
  "brotliQuality",
  "pathPrecision",
  "pathThrottle",
  "enableNotifications",
  "skipOwnData",
  "protocolVersion",
  "udpAddress",
  "helloMessageSender",
  "heartbeatInterval",
  "testAddress",
  "testPort",
  "pingIntervalTime",
  "requestFullStatusOnRestart",
  "reliability",
  "congestionControl",
  "bonding",
  "alertThresholds",
  "fleetSharing"
];

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidPort(value: unknown, min = 1): boolean {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= 65535;
}

function numberRangeError(
  object: Record<string, unknown> | undefined,
  key: string,
  min: number,
  max: number,
  label: string
): string | null {
  if (object && object[key] !== undefined) {
    if (
      !isFiniteNumber(object[key]) ||
      (object[key] as number) < min ||
      (object[key] as number) > max
    ) {
      return `${label} must be a number between ${min} and ${max}`;
    }
  }
  return null;
}

const FLEET_SERVER_ONLY_KEYS = ["scope", "includeServerVessel", "batchIntervalMs"];
const FLEET_KEYS = new Set(["enabled", "pathFilter", "maxBytesPerSec", ...FLEET_SERVER_ONLY_KEYS]);

function validatePatternList(value: unknown, label: string): string | null {
  if (!Array.isArray(value)) {
    return `${label} must be an array of strings`;
  }
  if (value.length > FLEET_PATH_FILTER_MAX_PATTERNS) {
    return `${label} allows at most ${FLEET_PATH_FILTER_MAX_PATTERNS} patterns`;
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string" || value[i].length === 0) {
      return `${label}[${i}] must be a non-empty string`;
    }
    if (value[i].length > FLEET_PATH_PATTERN_MAX_LENGTH) {
      return `${label}[${i}] is longer than ${FLEET_PATH_PATTERN_MAX_LENGTH} characters`;
    }
  }
  return null;
}

/**
 * `sentInHello` marks a client filter: it travels in the encrypted HELLO
 * identity, so it must also fit that field (protocol-v3-spec §15.2).
 */
function validateFleetPathFilter(
  value: unknown,
  label: string,
  sentInHello: boolean
): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${label} must be an object`;
  }
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (key !== "allow" && key !== "deny") {
      return `${label}.${key} is not a supported property`;
    }
    const error = validatePatternList(list, `${label}.${key}`);
    if (error) {
      return error;
    }
  }
  if (sentInHello && !fleetPathFilterFits(value as PathFilterConfig)) {
    return `${label} is too large to send in HELLO; use fewer or shorter patterns`;
  }
  return null;
}

function integerRangeError(value: unknown, min: number, max: number, label: string): string | null {
  if (value === undefined) {
    return null;
  }
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    return `${label} must be an integer between ${min} and ${max}`;
  }
  return null;
}

/**
 * Validate `fleetSharing` (protocol-v3-spec §15). Server-only keys are
 * rejected on a client so an operator cannot believe they take effect there.
 */
function validateFleetSharing(
  conn: Record<string, unknown>,
  p: string,
  serverType: string
): string | null {
  if (conn.fleetSharing === undefined) {
    return null;
  }
  const fleet = conn.fleetSharing as Record<string, unknown>;
  if (!fleet || typeof fleet !== "object" || Array.isArray(fleet)) {
    return `${p}fleetSharing must be an object`;
  }
  for (const key of Object.keys(fleet)) {
    if (!FLEET_KEYS.has(key)) {
      return `${p}fleetSharing.${key} is not a supported property`;
    }
    if (serverType === "client" && FLEET_SERVER_ONLY_KEYS.includes(key)) {
      return `${p}fleetSharing.${key} is only supported in server mode`;
    }
  }
  if (fleet.enabled !== undefined && typeof fleet.enabled !== "boolean") {
    return `${p}fleetSharing.enabled must be a boolean`;
  }
  if (fleet.scope !== undefined && fleet.scope !== "fleet" && fleet.scope !== "all") {
    return `${p}fleetSharing.scope must be 'fleet' or 'all'`;
  }
  if (fleet.includeServerVessel !== undefined && typeof fleet.includeServerVessel !== "boolean") {
    return `${p}fleetSharing.includeServerVessel must be a boolean`;
  }
  const pathError =
    fleet.pathFilter === undefined
      ? null
      : validateFleetPathFilter(
          fleet.pathFilter,
          `${p}fleetSharing.pathFilter`,
          serverType === "client"
        );
  const rangeError =
    pathError ??
    integerRangeError(fleet.maxBytesPerSec, 256, 1048576, `${p}fleetSharing.maxBytesPerSec`) ??
    integerRangeError(fleet.batchIntervalMs, 100, 10000, `${p}fleetSharing.batchIntervalMs`);
  if (rangeError) {
    return rangeError;
  }
  if (fleet.enabled === true) {
    const pv = conn.protocolVersion;
    if (pv === undefined || pv === 1 || pv === "basic") {
      return `${p}fleetSharing requires protocolVersion 3`;
    }
    const bonding = conn.bonding as Record<string, unknown> | undefined;
    if (serverType === "client" && bonding && bonding.enabled === true) {
      return `${p}fleetSharing is not supported together with bonding`;
    }
  }
  return null;
}

/** Validates an `alertThresholds` object; shared with POST /monitoring/alerts. */
export function validateAlertThresholds(value: unknown, p = ""): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${p}alertThresholds must be an object`;
  }
  const validMetrics = ["rtt", "packetLoss", "retransmitRate", "jitter", "queueDepth"];
  for (const [metric, threshold] of Object.entries(value as Record<string, unknown>)) {
    if (!validMetrics.includes(metric)) {
      return `${p}alertThresholds: unknown metric '${metric}'`;
    }
    if (!threshold || typeof threshold !== "object" || Array.isArray(threshold)) {
      return `${p}alertThresholds.${metric} must be an object`;
    }
    const t = threshold as Record<string, unknown>;
    if (t.warning !== undefined && !isFiniteNumber(t.warning)) {
      return `${p}alertThresholds.${metric}.warning must be a finite number`;
    }
    if (t.critical !== undefined && !isFiniteNumber(t.critical)) {
      return `${p}alertThresholds.${metric}.critical must be a finite number`;
    }
    // Domain-specific range checks
    const ratioMetrics = ["packetLoss", "retransmitRate"];
    if (ratioMetrics.includes(metric)) {
      if (t.warning !== undefined && ((t.warning as number) < 0 || (t.warning as number) > 1)) {
        return `${p}alertThresholds.${metric}.warning must be between 0 and 1`;
      }
      if (t.critical !== undefined && ((t.critical as number) < 0 || (t.critical as number) > 1)) {
        return `${p}alertThresholds.${metric}.critical must be between 0 and 1`;
      }
    } else {
      // rtt, jitter, queueDepth must be positive
      if (t.warning !== undefined && (t.warning as number) <= 0) {
        return `${p}alertThresholds.${metric}.warning must be > 0`;
      }
      if (t.critical !== undefined && (t.critical as number) <= 0) {
        return `${p}alertThresholds.${metric}.critical must be > 0`;
      }
    }
    if (
      t.warning !== undefined &&
      t.critical !== undefined &&
      (t.warning as number) > (t.critical as number)
    ) {
      return `${p}alertThresholds.${metric}.warning must be <= critical`;
    }
  }
  return null;
}

/** Validates `bonding.failover` thresholds; shared with POST /bonding, which passes an empty label. */
export function validateBondingFailover(value: unknown, label = "bonding.failover"): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${label} must be an object`;
  }
  const failoverChecks: [string, number, number][] = [
    ["rttThreshold", 100, 5000],
    ["lossThreshold", 0.01, 0.5],
    ["healthCheckInterval", 500, 10000],
    ["failbackDelay", 5000, 300000],
    ["heartbeatTimeout", 1000, 30000]
  ];
  for (const [key, min, max] of failoverChecks) {
    const error = numberRangeError(
      value as Record<string, unknown>,
      key,
      min,
      max,
      label ? `${label}.${key}` : key
    );
    if (error) {
      return error;
    }
  }
  return null;
}

/** Coerce legacy boolean `serverType` values to `"server"` / `"client"` strings. */
export function normalizeServerType(serverType: unknown): string | undefined {
  if (serverType === true) {
    return "server";
  }
  if (serverType === false) {
    return "client";
  }
  return serverType as string | undefined;
}

/** Returns the first structural violation as a human-readable string, or null when the config is valid; called at save time and before activation so the error surface is consistent. */
export function validateConnectionConfig(connection: unknown, prefix = ""): string | null {
  if (!connection || typeof connection !== "object" || Array.isArray(connection)) {
    return `${prefix || "connection"} must be an object`;
  }

  const conn = connection as Record<string, unknown>;
  const p = prefix;
  const serverType = normalizeServerType(conn.serverType);

  if (serverType !== "server" && serverType !== "client") {
    return `${p}serverType must be 'server' or 'client'`;
  }

  if (conn.epochBoundAuth !== undefined && typeof conn.epochBoundAuth !== "boolean") {
    return `${p}epochBoundAuth must be a boolean`;
  }

  if (serverType === "server") {
    if (conn.congestionControl !== undefined) {
      return `${p}congestionControl is not supported in server mode`;
    }
    if (conn.bonding !== undefined) {
      return `${p}bonding is not supported in server mode`;
    }
    if (conn.alertThresholds !== undefined) {
      return `${p}alertThresholds is not supported in server mode`;
    }
    if (conn.skipOwnData !== undefined) {
      return `${p}skipOwnData is not supported in server mode`;
    }
  }

  if (!isValidPort(conn.udpPort, 1024)) {
    return `${p}udpPort must be an integer between 1024 and 65535`;
  }
  try {
    validateSecretKey(conn.secretKey as string);
  } catch (error: unknown) {
    return `${p}${error instanceof Error ? error.message : String(error)}`;
  }

  // Cast to unknown to accept string aliases at the validation boundary.
  const _rawPv: unknown = conn.protocolVersion;
  if (
    _rawPv !== undefined &&
    _rawPv !== 1 &&
    _rawPv !== 2 &&
    _rawPv !== 3 &&
    _rawPv !== "basic" &&
    _rawPv !== "advanced"
  ) {
    return `${p}protocolVersion must be 1 or 3 (legacy 2 is accepted and coerced to 3; aliases: "basic" / "advanced")`;
  }
  if (conn.useMsgpack !== undefined && typeof conn.useMsgpack !== "boolean") {
    return `${p}useMsgpack must be a boolean`;
  }
  if (conn.useValueDedup !== undefined && typeof conn.useValueDedup !== "boolean") {
    return `${p}useValueDedup must be a boolean`;
  }
  if (conn.useCompactDeltas !== undefined && typeof conn.useCompactDeltas !== "boolean") {
    return `${p}useCompactDeltas must be a boolean`;
  }
  // Resolve string aliases before version-gated feature checks.
  const _pv =
    _rawPv === "basic" ? 1 : _rawPv === "advanced" ? 3 : typeof _rawPv === "number" ? _rawPv : 1;
  // Gated on the RESOLVED version: `Number("basic")` is NaN, and `NaN < 2` is
  // false, so checking the raw field let `protocolVersion: "basic"` carry
  // epochBoundAuth straight past this gate onto the v1 pipeline.
  if (conn.epochBoundAuth === true) {
    if (conn.authenticatedHeaders === false) {
      return `${p}epochBoundAuth requires authenticatedHeaders (the epoch is bound into that same tag)`;
    }
    if (_pv < 2) {
      return `${p}epochBoundAuth requires protocolVersion 3`;
    }
  }
  if (conn.useValueDedup === true && _pv < 2) {
    return `${p}useValueDedup is only supported on reliable protocolVersion 3`;
  }
  if (conn.useCompactDeltas === true) {
    if (_pv < 2) {
      return `${p}useCompactDeltas is only supported on reliable protocolVersion 3`;
    }
    if (conn.useMsgpack !== true) {
      return `${p}useCompactDeltas requires useMsgpack to be enabled`;
    }
  }
  if (conn.pathFilter !== undefined) {
    if (
      typeof conn.pathFilter !== "object" ||
      conn.pathFilter === null ||
      Array.isArray(conn.pathFilter)
    ) {
      return `${p}pathFilter must be an object`;
    }
    const pf = conn.pathFilter as Record<string, unknown>;
    for (const key of Object.keys(pf)) {
      if (key !== "allow" && key !== "deny") {
        return `${p}pathFilter.${key} is not a supported property`;
      }
    }
    for (const key of ["allow", "deny"] as const) {
      if (pf[key] !== undefined) {
        if (!Array.isArray(pf[key])) {
          return `${p}pathFilter.${key} must be an array of strings`;
        }
        const arr = pf[key] as unknown[];
        for (let i = 0; i < arr.length; i++) {
          if (typeof arr[i] !== "string" || (arr[i] as string).length === 0) {
            return `${p}pathFilter.${key}[${i}] must be a non-empty string`;
          }
        }
      }
    }
  }
  if (conn.brotliQuality !== undefined) {
    const q = conn.brotliQuality;
    if (!Number.isInteger(q) || (q as number) < 0 || (q as number) > 11) {
      return `${p}brotliQuality must be an integer between 0 and 11`;
    }
  }
  if (conn.pathPrecision !== undefined) {
    if (
      typeof conn.pathPrecision !== "object" ||
      conn.pathPrecision === null ||
      Array.isArray(conn.pathPrecision)
    ) {
      return `${p}pathPrecision must be an object mapping path to integer 0..15`;
    }
    for (const [path, decimals] of Object.entries(conn.pathPrecision as Record<string, unknown>)) {
      if (!Number.isInteger(decimals) || (decimals as number) < 0 || (decimals as number) > 15) {
        return `${p}pathPrecision["${path}"] must be an integer between 0 and 15`;
      }
    }
  }
  if (conn.pathThrottle !== undefined) {
    if (
      typeof conn.pathThrottle !== "object" ||
      conn.pathThrottle === null ||
      Array.isArray(conn.pathThrottle)
    ) {
      return `${p}pathThrottle must be an object mapping path to a rule`;
    }
    for (const [path, rule] of Object.entries(conn.pathThrottle as Record<string, unknown>)) {
      if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
        return `${p}pathThrottle["${path}"] must be an object`;
      }
      const r = rule as Record<string, unknown>;
      for (const key of Object.keys(r)) {
        if (key !== "minIntervalMs" && key !== "deadband") {
          return `${p}pathThrottle["${path}"].${key} is not a supported property`;
        }
      }
      if (r.minIntervalMs !== undefined) {
        if (
          !Number.isInteger(r.minIntervalMs) ||
          (r.minIntervalMs as number) < 0 ||
          (r.minIntervalMs as number) > 3_600_000
        ) {
          return `${p}pathThrottle["${path}"].minIntervalMs must be an integer between 0 and 3600000`;
        }
      }
      if (r.deadband !== undefined) {
        if (!isFiniteNumber(r.deadband) || (r.deadband as number) < 0) {
          return `${p}pathThrottle["${path}"].deadband must be a non-negative number`;
        }
      }
    }
  }
  if (conn.usePathDictionary !== undefined && typeof conn.usePathDictionary !== "boolean") {
    return `${p}usePathDictionary must be a boolean`;
  }
  if (conn.stretchAsciiKey !== undefined && typeof conn.stretchAsciiKey !== "boolean") {
    return `${p}stretchAsciiKey must be a boolean`;
  }
  if (conn.authenticatedHeaders !== undefined && typeof conn.authenticatedHeaders !== "boolean") {
    return `${p}authenticatedHeaders must be a boolean`;
  }
  if (conn.enableNotifications !== undefined && typeof conn.enableNotifications !== "boolean") {
    return `${p}enableNotifications must be a boolean`;
  }
  if (conn.skipOwnData !== undefined && typeof conn.skipOwnData !== "boolean") {
    return `${p}skipOwnData must be a boolean`;
  }
  if (
    conn.name !== undefined &&
    (typeof conn.name !== "string" || (conn.name as string).length > 40)
  ) {
    return `${p}name must be a string of at most 40 characters`;
  }
  if (conn.connectionId !== undefined) {
    if (typeof conn.connectionId !== "string") {
      return `${p}connectionId must be a non-empty string of at most 80 characters`;
    }
    const trimmedConnectionId = conn.connectionId.trim();
    if (!trimmedConnectionId || trimmedConnectionId.length > 80) {
      return `${p}connectionId must be a non-empty string of at most 80 characters`;
    }
  }

  // Timing bounds mirrored from the shared UI schema (connection-schema.ts) so
  // API config writes cannot create ping/HELLO/heartbeat timers outside the
  // documented/UI ranges. Runtime code uses these values directly for timers.
  if (conn.helloMessageSender !== undefined) {
    if (
      !Number.isInteger(conn.helloMessageSender) ||
      (conn.helloMessageSender as number) < 10 ||
      (conn.helloMessageSender as number) > 3600
    ) {
      return `${p}helloMessageSender must be an integer between 10 and 3600 (seconds)`;
    }
  }
  const heartbeatIntervalError = numberRangeError(
    conn,
    "heartbeatInterval",
    5000,
    120000,
    `${p}heartbeatInterval`
  );
  if (heartbeatIntervalError) {
    return heartbeatIntervalError;
  }

  if (serverType === "client") {
    if (!conn.udpAddress || typeof conn.udpAddress !== "string") {
      return `${p}udpAddress is required in client mode`;
    }
    // testAddress / testPort / pingIntervalTime feed the v1 ping monitor.
    // reliable v3 pipelines derive RTT from HEARTBEAT exchanges and never construct
    // a ping monitor, so the fields are required for v1 clients and must be
    // absent for reliable v3 clients to keep configs unambiguous.
    const isLegacyV1Client = _pv < 2;
    if (isLegacyV1Client) {
      if (!conn.testAddress || typeof conn.testAddress !== "string") {
        return `${p}testAddress is required in v1 client mode`;
      }
      if (!isValidPort(conn.testPort, 1)) {
        return `${p}testPort must be between 1 and 65535 in v1 client mode`;
      }
      if (conn.pingIntervalTime !== undefined) {
        if (
          !isFiniteNumber(conn.pingIntervalTime) ||
          (conn.pingIntervalTime as number) < 0.1 ||
          (conn.pingIntervalTime as number) > 60
        ) {
          return `${p}pingIntervalTime must be a number between 0.1 and 60 (minutes)`;
        }
      }
    } else {
      if (conn.testAddress !== undefined) {
        return `${p}testAddress is only supported on v1 clients (protocolVersion 1)`;
      }
      if (conn.testPort !== undefined) {
        return `${p}testPort is only supported on v1 clients (protocolVersion 1)`;
      }
      if (conn.pingIntervalTime !== undefined) {
        return `${p}pingIntervalTime is only supported on v1 clients (protocolVersion 1)`;
      }
    }
  }

  if (conn.alertThresholds !== undefined) {
    const alertError = validateAlertThresholds(conn.alertThresholds, p);
    if (alertError) {
      return alertError;
    }
  }

  if (conn.reliability !== undefined) {
    if (
      !conn.reliability ||
      typeof conn.reliability !== "object" ||
      Array.isArray(conn.reliability)
    ) {
      return `${p}reliability must be an object`;
    }
    const reliability = conn.reliability as Record<string, unknown>;
    const reliabilityChecks =
      serverType === "server"
        ? ([
            ["ackInterval", 20, 5000, `${p}reliability.ackInterval`],
            ["ackResendInterval", 100, 10000, `${p}reliability.ackResendInterval`],
            ["nakTimeout", 20, 5000, `${p}reliability.nakTimeout`],
            // Receiver side, like nakTimeout: it bounds how long this node
            // keeps re-requesting a gap before advancing past it.
            ["maxNakRounds", 1, 25, `${p}reliability.maxNakRounds`]
          ] as [string, number, number, string][])
        : ([
            ["retransmitQueueSize", 100, 50000, `${p}reliability.retransmitQueueSize`],
            ["maxRetransmits", 1, 20, `${p}reliability.maxRetransmits`],
            ["retransmitMaxAge", 1000, 300000, `${p}reliability.retransmitMaxAge`],
            ["retransmitMinAge", 200, 30000, `${p}reliability.retransmitMinAge`],
            ["retransmitRttMultiplier", 2, 20, `${p}reliability.retransmitRttMultiplier`],
            ["ackIdleDrainAge", 500, 30000, `${p}reliability.ackIdleDrainAge`],
            ["forceDrainAfterMs", 2000, 120000, `${p}reliability.forceDrainAfterMs`],
            ["recoveryBurstSize", 10, 1000, `${p}reliability.recoveryBurstSize`],
            ["recoveryBurstIntervalMs", 50, 5000, `${p}reliability.recoveryBurstIntervalMs`],
            ["recoveryAckGapMs", 500, 120000, `${p}reliability.recoveryAckGapMs`]
          ] as [string, number, number, string][]);
    for (const [key, min, max, label] of reliabilityChecks) {
      const error = numberRangeError(reliability, key, min, max, label);
      if (error) {
        return error;
      }
    }
    if (
      reliability.forceDrainAfterAckIdle !== undefined &&
      typeof reliability.forceDrainAfterAckIdle !== "boolean"
    ) {
      return `${p}reliability.forceDrainAfterAckIdle must be a boolean`;
    }
    if (
      reliability.recoveryBurstEnabled !== undefined &&
      typeof reliability.recoveryBurstEnabled !== "boolean"
    ) {
      return `${p}reliability.recoveryBurstEnabled must be a boolean`;
    }
    if (
      reliability.retransmitMinAge !== undefined &&
      reliability.retransmitMaxAge !== undefined &&
      (reliability.retransmitMinAge as number) > (reliability.retransmitMaxAge as number)
    ) {
      return `${p}reliability.retransmitMinAge must be <= retransmitMaxAge`;
    }
  }

  if (conn.bonding !== undefined) {
    if (!conn.bonding || typeof conn.bonding !== "object" || Array.isArray(conn.bonding)) {
      return `${p}bonding must be an object`;
    }
    const bonding = conn.bonding as Record<string, unknown>;
    if (bonding.enabled !== undefined && typeof bonding.enabled !== "boolean") {
      return `${p}bonding.enabled must be a boolean`;
    }
    if (bonding.mode !== undefined && bonding.mode !== "main-backup") {
      return `${p}bonding.mode must be 'main-backup'`;
    }
    for (const linkKey of ["primary", "backup"]) {
      if (bonding[linkKey] !== undefined) {
        const link = bonding[linkKey] as Record<string, unknown>;
        if (!link || typeof link !== "object" || Array.isArray(link)) {
          return `${p}bonding.${linkKey} must be an object`;
        }
        if (link.address !== undefined && typeof link.address !== "string") {
          return `${p}bonding.${linkKey}.address must be a string`;
        }
        if (link.port !== undefined && !isValidPort(link.port, 1024)) {
          return `${p}bonding.${linkKey}.port must be between 1024 and 65535`;
        }
        if (link.interface !== undefined && typeof link.interface !== "string") {
          return `${p}bonding.${linkKey}.interface must be a string`;
        }
        // A given link object replaces the udpAddress/udpPort fallback whole
        // (start-client.ts), so a missing port sends to port undefined and a
        // missing address sends to localhost. v1 never starts bonding.
        if (
          _pv >= 2 &&
          bonding.enabled === true &&
          (typeof link.address !== "string" ||
            link.address.trim() === "" ||
            link.port === undefined)
        ) {
          return `${p}bonding.${linkKey}.address and bonding.${linkKey}.port are required when bonding is enabled`;
        }
      }
    }
    // Validate that primary and backup links are different
    const primaryLink = bonding.primary as Record<string, unknown> | undefined;
    const backupLink = bonding.backup as Record<string, unknown> | undefined;
    if (primaryLink && backupLink) {
      const sameAddress =
        primaryLink.address !== undefined &&
        backupLink.address !== undefined &&
        primaryLink.address === backupLink.address;
      const samePort =
        primaryLink.port !== undefined &&
        backupLink.port !== undefined &&
        primaryLink.port === backupLink.port;
      if (sameAddress && samePort) {
        return `${p}bonding primary and backup links must use different address:port combinations`;
      }
    }
    // Without an explicit backup the client falls back to udpPort + 1, which
    // does not exist when udpPort is already the highest port. A backup object
    // replaces the fallback whole, so it must name both address and port.
    // Basic (v1) never starts bonding, so the check does not apply there.
    if (
      _pv >= 2 &&
      bonding.enabled === true &&
      conn.udpPort === 65535 &&
      (!backupLink ||
        typeof backupLink.address !== "string" ||
        backupLink.address.trim() === "" ||
        backupLink.port === undefined)
    ) {
      return `${p}bonding.backup.address and bonding.backup.port are required when udpPort is 65535 (the default backup port udpPort + 1 is out of range)`;
    }
    if (bonding.failover !== undefined) {
      const failoverError = validateBondingFailover(bonding.failover, `${p}bonding.failover`);
      if (failoverError) {
        return failoverError;
      }
    }
  }

  if (conn.congestionControl !== undefined) {
    if (
      !conn.congestionControl ||
      typeof conn.congestionControl !== "object" ||
      Array.isArray(conn.congestionControl)
    ) {
      return `${p}congestionControl must be an object`;
    }
    const congestionControl = conn.congestionControl as Record<string, unknown>;
    const congestionChecks: [string, number, number, string][] = [
      ["targetRTT", 50, 2000, `${p}congestionControl.targetRTT`],
      ["nominalDeltaTimer", 100, 10000, `${p}congestionControl.nominalDeltaTimer`],
      ["minDeltaTimer", 50, 1000, `${p}congestionControl.minDeltaTimer`],
      ["maxDeltaTimer", 1000, 30000, `${p}congestionControl.maxDeltaTimer`]
    ];
    for (const [key, min, max, label] of congestionChecks) {
      const error = numberRangeError(congestionControl, key, min, max, label);
      if (error) {
        return error;
      }
    }
    if (congestionControl.enabled !== undefined && typeof congestionControl.enabled !== "boolean") {
      return `${p}congestionControl.enabled must be a boolean`;
    }
    if (
      congestionControl.minDeltaTimer !== undefined &&
      congestionControl.maxDeltaTimer !== undefined &&
      (congestionControl.minDeltaTimer as number) > (congestionControl.maxDeltaTimer as number)
    ) {
      return `${p}congestionControl.minDeltaTimer must be <= maxDeltaTimer`;
    }
  }

  return validateFleetSharing(conn, p, serverType);
}

/** Normalises a persisted config entry — strips unknown keys, fills in defaults, and rewrites legacy field names — so the rest of the runtime can assume a canonical ConnectionConfig shape without defensive checks. */
export function sanitizeConnectionConfig(connection: unknown): Partial<ConnectionConfig> {
  if (!connection || typeof connection !== "object") {
    return {};
  }

  const conn = connection as Record<string, unknown>;
  const serverType = normalizeServerType(conn.serverType);
  const out: Record<string, unknown> = {};
  for (const key of VALID_CONNECTION_KEYS) {
    if (conn[key] !== undefined) {
      out[key] = conn[key];
    }
  }

  // Coerce string aliases ("basic"→1, "advanced"→3) before the numeric
  // back-compat coercion below, so a stored "advanced" never passes through
  // as the number 2 and gets silently upgraded again.
  if (out.protocolVersion === "basic") {
    out.protocolVersion = 1;
  } else if (out.protocolVersion === "advanced") {
    out.protocolVersion = 3;
  }

  // Config back-compat (doc 08 Q3): protocol v2 was removed from the wire. A
  // stored protocolVersion of 2 is accepted and coerced to v3 so existing
  // config files keep loading and speak the HMAC-authenticated v3 protocol.
  if (out.protocolVersion === 2) {
    out.protocolVersion = 3;
  }

  if (typeof out.connectionId === "string") {
    out.connectionId = out.connectionId.trim();
  }

  if (serverType !== undefined) {
    out.serverType = serverType;
  }

  if (serverType === "server") {
    delete out.udpAddress;
    delete out.helloMessageSender;
    delete out.testAddress;
    delete out.testPort;
    delete out.pingIntervalTime;
    delete out.congestionControl;
    delete out.bonding;
    delete out.alertThresholds;
    delete out.skipOwnData;
    // Sender-only options. Every consumer is on the client send path; the
    // receiver auto-detects the wire encoding instead of consulting config
    // (decodeDelta/undedupDelta run unconditionally). Retaining them on a
    // server connection let an operator set e.g. pathFilter and reasonably
    // believe inbound data was being filtered, which it never was.
    //
    // Driven off the same SENDER_ONLY_KEYS the config schema uses to decide
    // which fields a server connection even offers, so the two cannot drift into
    // a UI that shows a field this function then silently discards.
    for (const key of SENDER_ONLY_KEYS) {
      delete out[key];
    }
  } else if (serverType === "client") {
    // v1 ping-monitor fields are not used by reliable v3 clients; strip them so
    // upgrades from v1 don't carry unused config forward.
    const protocolVersion = typeof out.protocolVersion === "number" ? out.protocolVersion : 1;
    if (protocolVersion >= 2) {
      delete out.testAddress;
      delete out.testPort;
      delete out.pingIntervalTime;
    }
  }

  return out as Partial<ConnectionConfig>;
}

/** Slugify a connection name to a lowercase, hyphen-separated identifier. */
export function slugifyConnectionName(name: unknown): string {
  if (!name || typeof name !== "string") {
    return "connection";
  }

  return (
    (name as string)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "connection"
  );
}

/** Derive stable, collision-free instance IDs (slugified names) for an array of connection configs. */
export function deriveConnectionIds(connections: Array<Partial<ConnectionConfig>>): string[] {
  const used = new Set<string>();
  return connections.map((config) => {
    const base = slugifyConnectionName(config && config.name ? config.name : "connection");
    if (!used.has(base)) {
      used.add(base);
      return base;
    }

    let suffix = 1;
    while (used.has(`${base}-${suffix}`)) {
      suffix++;
    }

    const id = `${base}-${suffix}`;
    used.add(id);
    return id;
  });
}

/** Return the index of the connection whose derived instance ID matches `instanceId`, or -1. */
export function findConnectionIndexByInstanceId(
  connections: Array<Partial<ConnectionConfig>>,
  instanceId: string
): number {
  const ids = deriveConnectionIds(connections);
  return ids.findIndex((id) => id === instanceId);
}

/** Check that no two server-mode connections share the same UDP port; returns an error string or null. */
export function validateUniqueServerPorts(
  connections: Array<Partial<ConnectionConfig>>
): string | null {
  const serverPorts = connections
    .filter((connection) => connection && normalizeServerType(connection.serverType) === "server")
    .map((connection) => Number(connection.udpPort))
    .filter((port) => Number.isInteger(port));

  const duplicates = serverPorts.filter((port, index) => serverPorts.indexOf(port) !== index);
  if (duplicates.length > 0) {
    return `Duplicate server ports are not allowed: ${[...new Set(duplicates)].join(", ")}`;
  }
  return null;
}
