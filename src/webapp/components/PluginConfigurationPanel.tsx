import React from "react";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Form from "@rjsf/core";
import validator from "@rjsf/validator-ajv8";
import { RJSFSchema, UiSchema, ValidatorType, getDefaultFormState } from "@rjsf/utils";
import { apiFetch, getAuthToken, MANAGEMENT_TOKEN_ERROR_MESSAGE } from "../utils/apiFetch";
import { readErrorMessage } from "../hooks/useApi";
import {
  buildWebappConnectionSchema,
  commonConnectionProperties
} from "../../shared/connection-schema";
import { parseFlag } from "../../shared/flag";
import { ErrorBoundary } from "./ErrorBoundary";
import { TokenPrompt } from "./TokenPrompt";
import {
  forgetStoredToken,
  readRuntimeAuthConfig,
  readStoredToken,
  storeToken
} from "../utils/authToken";
import {
  comeBack,
  forgetNotice,
  lastSaveHasEnded,
  readNotice,
  reopenSettings,
  tellLater,
  trackSave
} from "../utils/lastSave";
// API_BASE is a plain string constant bundled into the federated remote (it is
// not a shared singleton), so importing it from utils is safe.
import { API_BASE } from "../utils";
// Type-only import (erased at build time, so it adds no runtime coupling to the
// federated remote) — derive the UI connection type from the canonical backend
// config shape so the form is typed against the real fields.
import type { ConnectionConfig } from "../../foundation/types/config";

// ── Stable ID helper ──────────────────────────────────────────────────────────
// Each connection object carries a frontend-only `_id` for use as React key.
// `connectionId` is persisted so redacted secrets can survive identity edits.

let _idSeq = 0;
function makeId(): string {
  return `skel-${Date.now()}-${++_idSeq}`;
}

// ── Types ─────────────────────────────────────────────────────────────────────

// Derived from the canonical ConnectionConfig so the known fields (including
// bonding, congestionControl, reliability, alertThresholds, pathFilter, the
// reliable-only toggles, etc.) are typed against the backend truth. `_id` is a
// frontend-only React key; `serverType` is widened to string because the form
// holds in-progress values, and the index signature keeps RJSF-driven extras
// permissive.
type ConnectionData = Partial<Omit<ConnectionConfig, "serverType">> & {
  _id: string;
  serverType?: string;
  [key: string]: unknown;
};

type ConnectionFormData = Partial<ConnectionData> & Record<string, unknown>;

interface ConnectionFormChangeEvent {
  formData?: ConnectionFormData;
}

interface SaveStatus {
  type: "saving" | "success" | "error";
  message: string;
}

// ── Default config factories ──────────────────────────────────────────────────

function defaultClientConnection(name?: string): ConnectionData {
  const id = makeId();
  return {
    _id: id,
    connectionId: id,
    name: name || "client",
    serverType: "client",
    udpPort: 4446,
    secretKey: "",
    stretchAsciiKey: false,
    useMsgpack: false,
    usePathDictionary: false,
    enableNotifications: false,
    skipOwnData: false,
    protocolVersion: 1,
    udpAddress: "127.0.0.1",
    helloMessageSender: 60,
    testAddress: "127.0.0.1",
    testPort: 80,
    pingIntervalTime: 1
  };
}

function defaultServerConnection(name?: string): ConnectionData {
  const id = makeId();
  return {
    _id: id,
    connectionId: id,
    name: name || "server",
    serverType: "server",
    udpPort: 4446,
    secretKey: "",
    stretchAsciiKey: false,
    useMsgpack: false,
    usePathDictionary: false,
    protocolVersion: 1
  };
}

interface Settings {
  connections: ConnectionData[];
  managementApiToken: string;
  requireManagementApiToken: boolean;
  expandedIndex: number | null;
}

// After a save, Signal K opens its page again, and with it a new panel. That one goes on with these
// settings, as if it had stayed on screen. It makes no request for them, because the save can have
// changed the token that the server asks for.
let justSaved: Settings | null = null;

function handOver(settings: Settings): void {
  justSaved = settings;
  // Later, somebody else can have changed them.
  setTimeout(() => {
    if (justSaved === settings) justSaved = null;
  }, 10_000);
}

/** For a message above the form. The button to save is below it, often out of sight of that. */
function scrollToIt(message: HTMLElement | null): void {
  message?.scrollIntoView?.({ block: "nearest" });
}

// The GET response carries the redacted form of a stored managementApiToken.
const REDACTED_SECRET = "[redacted]";

/**
 * After a save that changed managementApiToken, store it in this browser so
 * the restarted plugin's requests authenticate. Not when the server reports
 * SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN: that token still wins, so replacing the
 * browser's working token with the saved one would lock the panel out.
 * Returns what to tell the user.
 */
function adoptSavedToken(
  token: string,
  {
    envOverrides,
    restarting,
    switchedOff,
    before
  }: { envOverrides: boolean; restarting: boolean; switchedOff: boolean; before: string[] }
): string {
  if (envOverrides) {
    return "The token was saved, but the server's SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN environment variable takes priority, so the server keeps enforcing that one. This browser keeps its current token.";
  }
  if (switchedOff) {
    return "The server asks for the new management token from now on, so this page will ask you for it.";
  }
  if (!restarting) {
    // Saved without a restart: the running plugin keeps enforcing its current
    // token, so storing the new one now would lock this browser out.
    return "The token was saved but takes effect when the plugin restarts. This browser keeps its current token until then and asks for the new one once the server requires it.";
  }
  if (!["", token, ...before].includes(readStoredToken())) {
    return "Another tab of this browser has stored another management token during the save, so this one was not stored.";
  }
  if (!storeToken(token)) {
    return "This browser refused to store the new management token (storage disabled or private mode). Set window.__EDGE_LINK_AUTH__.token instead.";
  }
  return getAuthToken() === token
    ? `The new management token was stored in this browser (localStorage key "${readRuntimeAuthConfig().localStorageKey}") so later requests authenticate. Use "Forget stored token" to remove it.`
    : "The new management token was stored in this browser. But a token from window.__EDGE_LINK_AUTH__ or the address of this page has priority, so change it there, too.";
}

/**
 * Rewrite the legacy values the backend accepts (normalizeServerType and the
 * protocolVersion aliases in src/connection-config.ts) into the forms the
 * panel's schema and mode checks understand. Without this `serverType: true`
 * rendered as a client and `protocolVersion: "advanced"` as an unknown value.
 */
function normalizeLoadedConnection<T extends Record<string, unknown>>(conn: T): T {
  const out: Record<string, unknown> = { ...conn };
  if (out.serverType === true) out.serverType = "server";
  else if (out.serverType === false) out.serverType = "client";
  if (out.protocolVersion === "basic") out.protocolVersion = 1;
  else if (out.protocolVersion === "advanced" || out.protocolVersion === 2) out.protocolVersion = 3;
  return out as T;
}

/** Attach a stable _id to loaded connections that don't already have one. */
function withId(conn: Omit<ConnectionData, "_id"> & { _id?: string }): ConnectionData {
  const connectionId =
    typeof conn.connectionId === "string" && conn.connectionId.trim()
      ? conn.connectionId.trim()
      : conn._id || makeId();
  return {
    ...conn,
    _id: conn._id || connectionId,
    connectionId
  } as ConnectionData;
}

// Fill schema defaults into loaded form data so RJSF has nothing to augment on
// mount — otherwise RJSF fires a synthetic onChange for every field that is
// defined in the schema but absent from the persisted config (e.g.
// stretchAsciiKey on pre-existing connections), which would trip the dirty flag
// and surface "Unsaved changes" immediately after a fresh load.
function withSchemaDefaults(conn: ConnectionData): ConnectionData {
  const isClient = conn.serverType !== "server";
  const schema = buildWebappConnectionSchema(isClient, conn.protocolVersion) as RJSFSchema;
  const { _id, ...formData } = conn;
  const enriched = getDefaultFormState(validator, schema, formData) as Record<string, unknown>;
  return { ...(enriched as Omit<ConnectionData, "_id">), _id };
}

// Deep equality that is insensitive to key insertion order (unlike
// JSON.stringify). Used to decide whether an RJSF onChange carries a real
// field-level difference.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}

function connectionsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) {
      return false;
    }
    const av = a[k];
    const bv = b[k];
    if (av === bv) {
      continue;
    }
    if (av !== null && bv !== null && typeof av === "object" && typeof bv === "object") {
      if (stableStringify(av) !== stableStringify(bv)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

// ── Schema ────────────────────────────────────────────────────────────────────
// Single source of truth for field definitions: src/shared/connection-schema.ts
// (also consumed by plugin.schema in src/index.ts).

// `ui:order` must cover EVERY property the schema can produce: RJSF throws
// "uiSchema order list does not contain property 'x'" and the whole panel fails
// to render. The trailing "*" is the guard — it absorbs any property not named
// explicitly, so adding a field to the shared schema can never again break the
// config UI. Named entries still control the order; "*" only decides where the
// unnamed remainder lands. `__tests__/PluginConfigurationPanel.test.js` asserts
// full explicit coverage so new fields get placed deliberately rather than
// silently drifting to the end.
const uiSchemaClient: UiSchema = {
  "ui:order": [
    // Hidden (see the connectionId ui:widget below), but ui:order must still
    // list every schema property or RJSF throws.
    "connectionId",
    "name",
    "serverType",
    "udpAddress",
    "udpPort",
    "secretKey",
    "stretchAsciiKey",
    "protocolVersion",
    "useMsgpack",
    "useValueDedup",
    "useCompactDeltas",
    "pathFilter",
    "brotliQuality",
    "pathPrecision",
    "pathThrottle",
    "usePathDictionary",
    "testAddress",
    "testPort",
    "pingIntervalTime",
    "helloMessageSender",
    "heartbeatInterval",
    "reliability",
    "congestionControl",
    "bonding",
    "skipOwnData",
    "enableNotifications",
    "alertThresholds",
    "fleetSharing",
    "*"
  ],
  // Assigned automatically to keep a connection identifiable across saves;
  // nothing for an operator to set, so it is not rendered.
  connectionId: { "ui:widget": "hidden" },
  secretKey: {
    "ui:widget": "password",
    "ui:help": "Use 32-character ASCII, 64-character hex, or base64 (standard or URL-safe)"
  },
  stretchAsciiKey: { "ui:help": "Only applies to 32-char ASCII keys. Must match on both peers." },
  serverType: { "ui:widget": "select" },
  reliability: {
    "ui:classNames": "skel-optional-group"
  },
  congestionControl: {
    "ui:classNames": "skel-optional-group"
  },
  bonding: {
    "ui:classNames": "skel-optional-group"
  },
  alertThresholds: {
    "ui:classNames": "skel-optional-group"
  },
  fleetSharing: {
    "ui:classNames": "skel-optional-group"
  }
};

const uiSchemaServer: UiSchema = {
  // Sender-only fields (useValueDedup, useCompactDeltas, pathFilter,
  // brotliQuality, pathPrecision, pathThrottle) are deliberately absent: a
  // server connection no longer offers them, so listing them here described a
  // form that cannot be rendered.
  "ui:order": [
    // Hidden (see the connectionId ui:widget below), but ui:order must still
    // list every schema property or RJSF throws.
    "connectionId",
    "name",
    "serverType",
    "udpPort",
    "secretKey",
    "stretchAsciiKey",
    "useMsgpack",
    "usePathDictionary",
    "protocolVersion",
    "requestFullStatusOnRestart",
    "reliability",
    "fleetSharing",
    "*"
  ],
  // Assigned automatically to keep a connection identifiable across saves;
  // nothing for an operator to set, so it is not rendered.
  connectionId: { "ui:widget": "hidden" },
  secretKey: {
    "ui:widget": "password",
    "ui:help": "Use 32-character ASCII, 64-character hex, or base64 (standard or URL-safe)"
  },
  stretchAsciiKey: { "ui:help": "Only applies to 32-char ASCII keys. Must match on both peers." },
  serverType: { "ui:widget": "select" },
  fleetSharing: { "ui:classNames": "skel-optional-group" }
};

// Fields preserved when the user toggles server <-> client mode.
//
// Derived from the shared schema rather than hand-maintained: a hardcoded list
// silently dropped useValueDedup, useCompactDeltas, pathFilter, brotliQuality,
// pathPrecision and pathThrottle, so toggling mode and back destroyed the
// operator's entire path-tuning configuration with no warning.
const SHARED_FIELDS = ["name", ...Object.keys(commonConnectionProperties)];

// Boolean toggles that, when on, mean the connection is using advanced options.
// Every advanced boolean the panel can render. `connectionUsesAdvanced` walks
// this list to decide whether to open the Advanced section, so a key missing
// here makes the panel claim a connection is at defaults when it is not —
// which matters most for the options that both peers have to agree about.
const ADVANCED_BOOL_KEYS = [
  "stretchAsciiKey",
  "useMsgpack",
  "useValueDedup",
  "useCompactDeltas",
  "usePathDictionary",
  "skipOwnData",
  "enableNotifications",
  "requestFullStatusOnRestart"
];

// Object groups that, when present and non-empty, mean advanced options are set.
const ADVANCED_OBJECT_KEYS = [
  "pathFilter",
  "pathPrecision",
  "pathThrottle",
  "reliability",
  "congestionControl",
  "bonding",
  "alertThresholds",
  "fleetSharing"
];

// Scalar fields that count as advanced when they differ from the schema
// default. Only the names matter: the comparison value comes from
// `schemaDefaultsFor`, which derives it from the live schema, so listing
// literals here would be a second copy free to drift out of step with it.
const ADVANCED_SCALAR_KEYS = [
  "brotliQuality",
  "helloMessageSender",
  "heartbeatInterval",
  "testAddress",
  "testPort",
  "pingIntervalTime"
];

/**
 * Decide whether a loaded connection already uses advanced options, so the
 * Advanced section starts expanded instead of hiding settings the user has
 * deliberately configured.
 *
 * Compares each advanced key against the value RJSF would materialize from the
 * schema for an otherwise-bare connection of the same mode/protocol. Anything
 * equal to its schema default was filled in by `withSchemaDefaults` on load and
 * does not indicate operator intent.
 *
 * Getting this wrong is easy and was: an earlier version treated any `true`
 * boolean as advanced, also one that defaults to `true`, so every loaded
 * connection reported "uses advanced options" and the progressive disclosure
 * never engaged for anything but a brand-new card.
 */
function schemaDefaultsFor(conn: ConnectionData): Record<string, unknown> {
  const isClient = conn.serverType !== "server";
  const schema = buildWebappConnectionSchema(isClient, conn.protocolVersion) as RJSFSchema;
  const bare: Record<string, unknown> = {
    serverType: conn.serverType,
    protocolVersion: conn.protocolVersion
  };
  try {
    return getDefaultFormState(validator, schema, bare) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function connectionUsesAdvanced(conn: ConnectionData): boolean {
  const c = conn as Record<string, unknown>;
  const defaults = schemaDefaultsFor(conn);

  const differsFromDefault = (key: string): boolean => {
    const value = c[key];
    if (value === undefined) return false;
    return stableStringify(value) !== stableStringify(defaults[key]);
  };

  for (const key of ADVANCED_BOOL_KEYS) {
    if (differsFromDefault(key)) return true;
  }
  for (const key of ADVANCED_OBJECT_KEYS) {
    if (differsFromDefault(key)) return true;
  }
  for (const key of ADVANCED_SCALAR_KEYS) {
    if (key === "testAddress") continue;
    if (differsFromDefault(key)) return true;
  }
  if (typeof c.testAddress === "string" && c.testAddress !== "127.0.0.1") return true;
  return false;
}

// ── Styles ────────────────────────────────────────────────────────────────────
// Using `skel-` prefix (Signal K Edge Link) to avoid collisions with other
// plugins that may inject CSS into the same admin panel page.

const css = `
.skel-config { font-family: inherit; border: 0; margin: 0; padding: 0; min-width: 0; }
.skel-dirty-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: #fff3cd;
  color: #664d03;
  border: 1px solid #ffe69c;
  border-radius: 4px;
  margin-bottom: 12px;
  font-size: 0.88rem;
}
.skel-card {
  border: 1px solid #dee2e6;
  border-radius: 6px;
  margin-bottom: 12px;
  overflow: hidden;
}
.skel-card-header {
  display: flex;
  align-items: center;
  padding: 10px 14px;
  background: #f8f9fa;
  user-select: none;
  gap: 10px;
}
.skel-card-header:hover { background: #e9ecef; }
/* The toggle is a real button so it is keyboard-focusable; strip the native
   chrome so it still reads as a card header. */
.skel-card-header-toggle {
  display: flex;
  align-items: center;
  flex: 1;
  gap: 10px;
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.skel-card-header-toggle:focus-visible { outline: 2px solid #0066cc; outline-offset: 2px; }
.skel-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 12px;
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.skel-badge-server { background: #cfe2ff; color: #084298; }
.skel-badge-client { background: #d1e7dd; color: #0a3622; }
.skel-card-title { font-weight: 600; flex: 1; }
.skel-expand-icon { font-size: 0.8rem; color: #6c757d; }
.skel-btn-remove {
  background: none;
  border: 1px solid #dc3545;
  color: #dc3545;
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 0.8rem;
  cursor: pointer;
}
.skel-btn-remove:hover { background: #dc3545; color: white; }
.skel-btn-remove:disabled { opacity: 0.4; cursor: default; border-color: #aaa; color: #aaa; }
.skel-btn-remove:disabled:hover { background: none; }
.skel-card-body { padding: 16px; border-top: 1px solid #dee2e6; }
.skel-toolbar {
  display: flex;
  gap: 10px;
  align-items: center;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid #dee2e6;
  flex-wrap: wrap;
}
.skel-btn {
  padding: 7px 16px;
  border-radius: 4px;
  font-size: 0.95rem;
  cursor: pointer;
  border: none;
}
.skel-btn-primary { background: #0d6efd; color: white; }
.skel-btn-primary:hover { background: #0b5ed7; }
.skel-btn-primary:disabled { background: #6c757d; cursor: default; }
.skel-btn-secondary { background: white; color: #0d6efd; border: 1px solid #0d6efd; }
.skel-btn-secondary:hover { background: #e7f0ff; }
.skel-alert {
  padding: 10px 14px;
  border-radius: 4px;
  margin-bottom: 14px;
  font-size: 0.9rem;
  /* Signal K has a header that stays at the top. */
  scroll-margin-top: 80px;
}
.skel-alert-success { background: #d1e7dd; color: #0a3622; border: 1px solid #a3cfbb; }
.skel-alert-error   { background: #f8d7da; color: #58151c; border: 1px solid #f1aeb5; }
.skel-alert-saving  { background: #fff3cd; color: #664d03; border: 1px solid #ffe69c; }
.skel-dup-warn { font-size: 0.8rem; color: #dc3545; margin-top: 4px; }
.skel-plugin-settings {
  border: 1px solid #dee2e6;
  border-radius: 6px;
  margin-bottom: 20px;
  padding: 16px;
  background: #f8f9fa;
}
.skel-plugin-settings h3 {
  margin: 0 0 12px;
  font-size: 1rem;
  font-weight: 600;
}
.skel-field-group {
  margin-bottom: 14px;
}
.skel-field-group label {
  display: block;
  font-weight: 500;
  margin-bottom: 4px;
  font-size: 0.9rem;
}
.skel-field-group input[type="text"],
.skel-field-group input[type="password"] {
  width: 100%;
  max-width: 420px;
  padding: 6px 10px;
  border: 1px solid #ced4da;
  border-radius: 4px;
  font-size: 0.9rem;
}
.skel-field-group input[type="checkbox"] {
  margin-right: 6px;
}
.skel-field-desc {
  font-size: 0.8rem;
  color: #5c6773;
  margin-top: 3px;
}
.skel-config .field-description {
  color: #5c6773;
  font-size: 0.83rem;
  line-height: 1.35;
}
.skel-config legend,
.skel-config label {
  line-height: 1.2;
  overflow-wrap: anywhere;
}
.skel-optional-group {
  margin-top: 12px;
  border: 1px dashed #ccd5df;
  border-radius: 6px;
  padding: 10px 12px 4px;
  background: #fbfcfe;
}
.skel-optional-group legend {
  font-size: 0.92rem;
  margin-bottom: 6px;
}
.skel-optional-group .form-group {
  margin-bottom: 10px;
}
.skel-optional-group .form-control {
  max-width: 340px;
}
.skel-advanced-toggle {
  margin-top: 8px;
  background: none;
  border: none;
  color: #0d6efd;
  font-size: 0.88rem;
  font-weight: 500;
  cursor: pointer;
  padding: 4px 0;
}
.skel-advanced-toggle:hover { text-decoration: underline; }
.skel-advanced-hint {
  margin-top: 4px;
  font-size: 0.8rem;
  color: #5c6773;
  max-width: 560px;
}
.skel-btn-small { padding: 3px 10px; font-size: 0.8rem; margin-top: 6px; }
.skel-token-note { color: #0a3622; }
.edge-link-token-prompt {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 480px;
  padding: 12px 14px;
  margin: 12px 0;
  border: 1px solid #ffe69c;
  border-radius: 4px;
  background: #fff3cd;
  color: #664d03;
}
.edge-link-token-prompt p { margin: 0; }
.edge-link-token-prompt input { padding: 6px 10px; border: 1px solid #ced4da; border-radius: 4px; }
.edge-link-token-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.edge-link-token-error { color: #58151c; }
.skel-intro {
  font-size: 0.86rem;
  color: #5c6773;
  margin: 0 0 14px;
  line-height: 1.4;
}
`;

// ── ConnectionCard ────────────────────────────────────────────────────────────

interface ConnectionCardProps {
  conn: ConnectionData;
  index: number;
  totalCount: number;
  expanded: boolean;
  onToggle: () => void;
  onChange: (data: ConnectionData) => void;
  onRemove: () => void;
}

function ConnectionCard({
  conn,
  index,
  totalCount,
  expanded,
  onToggle,
  onChange,
  onRemove
}: ConnectionCardProps) {
  const isClient = conn.serverType !== "server";
  // Start expanded only when the connection already carries advanced options;
  // otherwise keep the form to the essentials so it is easy to approach.
  const [showAdvanced, setShowAdvanced] = useState<boolean>(() => connectionUsesAdvanced(conn));
  const schema = buildWebappConnectionSchema(
    isClient,
    conn.protocolVersion,
    showAdvanced
  ) as RJSFSchema;
  const uiSchema = isClient ? uiSchemaClient : uiSchemaServer;
  const modeLabel = isClient ? "Client" : "Server";
  const displayName = (conn.name || `Connection ${index + 1}`).trim();

  function handleFormChange(e: ConnectionFormChangeEvent) {
    const next = e.formData;
    if (!next) {
      return;
    }
    if (next.serverType && next.serverType !== conn.serverType) {
      const base =
        next.serverType === "server"
          ? defaultServerConnection(next.name)
          : defaultClientConnection(next.name);
      const merged: ConnectionData = {
        ...base,
        _id: conn._id,
        connectionId: conn.connectionId || conn._id
      };
      for (const k of SHARED_FIELDS) {
        if (next[k] !== undefined) {
          (merged as Record<string, unknown>)[k] = next[k];
        }
      }
      merged.serverType = next.serverType;
      onChange(merged);
      return;
    }
    // Skip propagation when the incoming form data is identical to the current
    // connection — RJSF can fire onChange with no effective diff (e.g. after
    // internal re-renders), and we do not want that to trip the dirty flag.
    // Order-insensitive compare so a reshuffled-but-equivalent formData does
    // not look like a real edit.
    //
    // Merge only the keys the ACTIVE schema manages. In the basic (advanced
    // collapsed) view the form does not render advanced fields, so taking
    // `next` wholesale would discard the connection's hidden advanced settings.
    // Starting from `conn` and overlaying only managed keys preserves them.
    const managedKeys = Object.keys(
      (schema as { properties?: Record<string, unknown> }).properties || {}
    );
    const proposed: ConnectionData = { ...conn };
    const proposedRecord = proposed as Record<string, unknown>;
    const nextRecord = next as Record<string, unknown>;
    for (const key of managedKeys) {
      if (key === "_id") {
        continue;
      }
      if (nextRecord[key] === undefined) {
        delete proposedRecord[key];
      } else {
        proposedRecord[key] = nextRecord[key];
      }
    }
    proposed._id = conn._id;
    proposed.connectionId =
      (typeof next.connectionId === "string" && next.connectionId.trim()) ||
      conn.connectionId ||
      conn._id;
    // Keep version-gated fields consistent with the selected protocol so the
    // field-preserving merge above can never leave a stale flag that the
    // backend validator rejects (which would make the connection unsaveable):
    //   • v1-only ping-monitor fields must be absent on v2/v3 clients, and
    //   • the v3-only codec flags (useValueDedup / useCompactDeltas) must be
    //     absent on v1 — otherwise a v3 → v1 downgrade carries them forward.
    const isClientNow = proposed.serverType !== "server";
    const protocolNow = Number(proposed.protocolVersion ?? 1);
    if (isClientNow && protocolNow >= 2) {
      delete proposed.testAddress;
      delete proposed.testPort;
      delete proposed.pingIntervalTime;
    }
    if (protocolNow < 2) {
      delete proposed.useValueDedup;
      delete proposed.useCompactDeltas;
      // v3-only too, and the v1 form does not render it, so a stale `true`
      // would make the connection unsaveable with no visible field to fix.
      const fleet = proposed.fleetSharing as Record<string, unknown> | undefined;
      if (fleet && typeof fleet === "object" && fleet.enabled === true) {
        proposed.fleetSharing = { ...fleet, enabled: false } as ConnectionData["fleetSharing"];
      }
    }
    const { _id: _aId, ...a } = proposed;
    const { _id: _bId, ...b } = conn;
    if (connectionsEqual(a, b)) {
      return;
    }
    onChange(proposed);
  }

  // Strip the frontend-only _id before passing to RJSF
  const { _id, ...formData } = conn;

  return (
    <div className="skel-card">
      {/*
        The expand/collapse control is a real <button>, and Remove is a sibling
        rather than a descendant. Previously the header was a div with
        role="button" but no tabIndex or key handler \u2014 so no keyboard-only
        operator could expand a connection card at all \u2014 and it nested an
        interactive <button> inside another button role, which is invalid ARIA.
      */}
      <div className="skel-card-header">
        <button
          type="button"
          className="skel-card-header-toggle"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className={`skel-badge ${isClient ? "skel-badge-client" : "skel-badge-server"}`}>
            {modeLabel}
          </span>
          <span className="skel-card-title">{displayName}</span>
          <span className="skel-expand-icon" aria-hidden="true">
            {expanded ? "\u25B2" : "\u25BC"}
          </span>
        </button>
        <button
          type="button"
          className="skel-btn-remove"
          disabled={totalCount <= 1}
          onClick={onRemove}
          title={totalCount <= 1 ? "Cannot remove the only connection" : "Remove this connection"}
        >
          Remove
        </button>
      </div>
      {expanded && (
        <div className="skel-card-body">
          {/* RJSF infers the Form's data generic from `formData`/`onChange`,
              which narrows it to ConnectionFormData. Under tsconfig strict mode
              that makes the default-generic (`any`) uiSchema/validator props
              incompatible. Cast these two props so the strict build passes
              without restructuring RJSF's generic plumbing. */}
          <Form
            schema={schema}
            uiSchema={uiSchema as UiSchema<ConnectionFormData>}
            formData={formData}
            validator={validator as typeof validator & ValidatorType<ConnectionFormData>}
            onChange={handleFormChange}
            onSubmit={() => {}}
            liveValidate={false}
          >
            {/* Hide the default submit button – saving is done from the outer toolbar */}
            <div />
          </Form>
          <button
            type="button"
            className="skel-advanced-toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? "▲ Hide advanced settings" : "▼ Show advanced settings"}
          </button>
          {!showAdvanced && (
            <div className="skel-advanced-hint">
              Compression, reliability, bonding, congestion control and per-path tuning are hidden.
              Defaults work for most setups — open advanced settings only if you need them.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Main panel ────────────────────────────────────────────────────────────────

function PluginConfigurationPanelInner(_props: Record<string, unknown>) {
  const [connections, setConnections] = useState<ConnectionData[]>([]);
  const [managementApiToken, setManagementApiToken] = useState<string>("");
  const [requireManagementApiToken, setRequireManagementApiToken] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus | null>(null);
  const [inlineValidationMessage, setInlineValidationMessage] = useState<string | null>(null);
  const [expandedIndex, setExpandedIndex] = useState<number | null>(0);
  const [isDirty, setIsDirty] = useState(false);
  const [mustReopen, setMustReopen] = useState(false);
  // Set by a 401/403; shows the token form. The server's explanation is
  // already rendered as the load or save error.
  const [authRequired, setAuthRequired] = useState(false);
  const [tokenNote, setTokenNote] = useState<string | null>(null);
  const [hasStoredToken, setHasStoredToken] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const savingRef = useRef(false);
  // Token value as loaded (redacted or ""), to tell a newly typed token apart.
  const loadedTokenRef = useRef("");

  // ── Load config ─────────────────────────────────────────────────────────────
  useEffect(() => {
    let isOpen = true;
    async function load() {
      const hasEnded = await lastSaveHasEnded();
      if (!isOpen) return;
      if (hasEnded) {
        // The switches of Signal K above this panel can write the settings from before the save.
        await reopenSettings();
        if (!isOpen) return;
        comeBack();
        setMustReopen(true);
      }
      const notice = readNotice();
      setSaveStatus(notice);
      setTokenNote(notice && notice.tokenNote);
      setHasStoredToken(readStoredToken() !== "");
      try {
        if (hasEnded === false) {
          throw new Error(
            "The last save has not ended yet. Try again in a moment. Until then, do not use a switch at the top of this page."
          );
        }
        if (justSaved) {
          setConnections(justSaved.connections);
          loadedTokenRef.current = justSaved.managementApiToken;
          setManagementApiToken(justSaved.managementApiToken);
          setRequireManagementApiToken(justSaved.requireManagementApiToken);
          setExpandedIndex(justSaved.expandedIndex);
          setIsDirty(false);
          justSaved = null;
          forgetNotice();
          return;
        }
        const res = await apiFetch(`${API_BASE}/plugin-config`);
        if (res.status === 401) {
          setAuthRequired(true);
          throw new Error(MANAGEMENT_TOKEN_ERROR_MESSAGE);
        }
        if (res.status === 403) {
          const message = await readErrorMessage(res, MANAGEMENT_TOKEN_ERROR_MESSAGE);
          setAuthRequired(true);
          throw new Error(message);
        }
        if (!res.ok) {
          // Prefer the server's own explanation. A 403 here is the fail-closed
          // lockout (`requireManagementApiToken` on, no token set) and its body
          // says how to get back in; rendering "HTTP 403: Forbidden" instead
          // left the operator who just locked themselves out with no next step.
          throw new Error(await readErrorMessage(res, `HTTP ${res.status}: ${res.statusText}`));
        }
        const body = await res.json();
        if (!body.success) {
          throw new Error(body.error || "Failed to load configuration");
        }

        const cfg = body.configuration || {};
        let list: ConnectionData[];
        if (Array.isArray(cfg.connections) && cfg.connections.length > 0) {
          list = cfg.connections.map((c: Omit<ConnectionData, "_id">) =>
            withSchemaDefaults(withId(normalizeLoadedConnection(c)))
          );
        } else if (
          cfg.serverType !== undefined &&
          cfg.serverType !== null &&
          cfg.serverType !== ""
        ) {
          // `serverType: false` is a legacy client, not "no connection".
          list = [withSchemaDefaults(withId(normalizeLoadedConnection(cfg)))];
        } else {
          list = [defaultClientConnection()];
        }
        setConnections(list);
        const loadedToken =
          typeof cfg.managementApiToken === "string" ? cfg.managementApiToken : "";
        loadedTokenRef.current = loadedToken;
        setManagementApiToken(loadedToken);
        // Read the flag the way the auth guard does: a hand-written "true" or an
        // unrecognised value is enforced, so the checkbox must show it as on or
        // the next save would post false and lift the requirement.
        const requireFlag = parseFlag(cfg.requireManagementApiToken);
        setRequireManagementApiToken(requireFlag === "true" || requireFlag === "invalid");
        setExpandedIndex(0);
        setIsDirty(false);
        setLoadError(null);
        setAuthRequired(false);
        if (isOpen) forgetNotice();
      } catch (err: unknown) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    }
    load();
    return () => {
      isOpen = false;
      comeBack();
    };
  }, [reloadKey]);

  function loadAgain() {
    setAuthRequired(false);
    setLoading(true);
    setReloadKey((k) => k + 1);
  }

  // ── Duplicate server-port detection ─────────────────────────────────────────
  // Memoised so handleSave's useCallback is not rebuilt on every render.
  const duplicatePortSet = useMemo(() => {
    const serverPorts = connections.filter((c) => c.serverType === "server").map((c) => c.udpPort);
    return new Set(serverPorts.filter((p, i) => serverPorts.indexOf(p) !== i));
  }, [connections]);

  // ── Handlers ─────────────────────────────────────────────────────────────────
  function markDirty() {
    setIsDirty(true);
    setSaveStatus(null);
    setInlineValidationMessage(null);
  }

  function updateConnection(idx: number, data: ConnectionData) {
    setConnections((prev) => prev.map((c, i) => (i === idx ? data : c)));
    markDirty();
  }

  function addServer() {
    setConnections((prev) => {
      const next = [...prev, defaultServerConnection(`server-${prev.length + 1}`)];
      setExpandedIndex(next.length - 1);
      return next;
    });
    markDirty();
  }

  function addClient() {
    setConnections((prev) => {
      const next = [...prev, defaultClientConnection(`client-${prev.length + 1}`)];
      setExpandedIndex(next.length - 1);
      return next;
    });
    markDirty();
  }

  function removeConnection(idx: number) {
    setConnections((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev.filter((_, i) => i !== idx);
      setExpandedIndex((prevExpanded) =>
        prevExpanded !== null && prevExpanded >= idx && prevExpanded > 0
          ? prevExpanded - 1
          : prevExpanded
      );
      return next;
    });
    markDirty();
  }

  function toggleExpand(idx: number) {
    setExpandedIndex((prev) => (prev === idx ? null : idx));
  }

  const handleSave = useCallback(async () => {
    if (savingRef.current) {
      return;
    }
    if (connections.length === 0) {
      setInlineValidationMessage("At least one connection is required before saving.");
      setSaveStatus({
        type: "error",
        message: "Cannot save an empty configuration. Add at least one connection."
      });
      return;
    }

    setInlineValidationMessage(null);
    if (duplicatePortSet.size > 0) {
      setSaveStatus({
        type: "error",
        message: `Duplicate server ports detected: ${[...duplicatePortSet].join(", ")}. Each server must use a unique UDP port.`
      });
      return;
    }

    savingRef.current = true;
    const sentToken = getAuthToken();
    const storedToken = readStoredToken();
    forgetNotice();
    setSaveStatus({
      type: "saving",
      message:
        "Saving configuration... Until this has ended, do not use a switch at the top of this page."
    });
    try {
      const payload = connections.map(({ _id, ...rest }) => ({
        ...rest,
        connectionId:
          typeof rest.connectionId === "string" && rest.connectionId.trim()
            ? rest.connectionId.trim()
            : _id
      }));
      const res = await apiFetch(`${API_BASE}/plugin-config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connections: payload,
          managementApiToken: managementApiToken,
          requireManagementApiToken: requireManagementApiToken
        })
      });
      if (res.status === 401) {
        setAuthRequired(true);
        throw new Error(MANAGEMENT_TOKEN_ERROR_MESSAGE);
      }
      if (res.status === 403) {
        const message = await readErrorMessage(res, MANAGEMENT_TOKEN_ERROR_MESSAGE);
        setAuthRequired(true);
        throw new Error(message);
      }
      const body = await res.json();
      if (!res.ok || !body.success) throw new Error(body.error || "Failed to save");
      const newToken = managementApiToken.trim();
      const isNewToken =
        newToken && newToken !== REDACTED_SECRET && managementApiToken !== loadedTokenRef.current;
      const message = body.message || "Configuration saved. Plugin restarting...";
      const tokenNote = isNewToken
        ? adoptSavedToken(newToken, {
            envOverrides: body.managementTokenFromEnvironment === true,
            // Only an explicit `restarting: false` (save-only) keeps the old token.
            restarting: body.restarting !== false,
            switchedOff: body.switchedOff === true,
            before: [sentToken, storedToken]
          })
        : null;
      tellLater({ type: "success", message, tokenNote });
      handOver({ connections, managementApiToken, requireManagementApiToken, expandedIndex });
      // Does nothing when the user has left this panel. The next one sees to it then.
      loadAgain();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setSaveStatus({ type: "error", message });
      const later = `The last save ended with an error: ${message}`;
      tellLater({ type: "error", message: later, tokenNote: null });
    } finally {
      savingRef.current = false;
    }
  }, [connections, duplicatePortSet, managementApiToken, requireManagementApiToken, expandedIndex]);

  // ── Render ────────────────────────────────────────────────────────────────────
  const saveAlert = saveStatus && (
    <div ref={scrollToIt} className={`skel-alert skel-alert-${saveStatus.type}`}>
      {saveStatus.message}
    </div>
  );

  if (loading) {
    return (
      <div style={{ padding: "20px" }}>
        <style>{css}</style>
        {saveAlert}
        <div style={{ textAlign: "center" }}>Loading configuration...</div>
      </div>
    );
  }

  const tokenHint = tokenNote && <div className="skel-field-desc skel-token-note">{tokenNote}</div>;

  if (loadError) {
    return (
      <div style={{ padding: "20px" }}>
        <style>{css}</style>
        {saveAlert}
        <div className="skel-alert skel-alert-error">
          <strong>Error loading configuration:</strong> {loadError}
        </div>
        {tokenHint}
        {authRequired && (
          <TokenPrompt
            idPrefix="skel-load"
            message="Enter the management API token to load the configuration."
            onTokenSaved={loadAgain}
          />
        )}
        <button type="button" className="skel-btn skel-btn-secondary" onClick={loadAgain}>
          Try again
        </button>
      </div>
    );
  }

  return (
    // The settings are opened again after a save, so nothing can be entered while one is under way.
    <fieldset
      className="skel-config"
      aria-label="Settings of Signal K Edge Link"
      disabled={saveStatus?.type === "saving"}
    >
      <style>{css}</style>

      <p className="skel-intro">
        Add one connection per link — pick <strong>Server mode</strong> to receive data or{" "}
        <strong>Client mode</strong> to send it. Fill in the essentials (address, port, encryption
        key, protocol); both ends must use the same key and protocol. Extra tuning lives under{" "}
        <em>Advanced settings</em> on each connection and is safe to leave at the defaults.
      </p>

      {isDirty && saveStatus?.type !== "saving" && (
        <div className="skel-dirty-banner">
          <span>&#9888;</span>
          <span>You have unsaved changes.</span>
        </div>
      )}

      {saveAlert}

      {authRequired && (
        <TokenPrompt
          idPrefix="skel-save"
          message="Enter the current management API token to save."
          onTokenSaved={() => {
            setHasStoredToken(true);
            setAuthRequired(false);
            trackSave(handleSave());
          }}
        />
      )}

      {mustReopen && (
        <div className="skel-alert skel-alert-error">
          Go to another page of Signal K and come back before you use a switch at the top of this
          page. The switches may still have the settings from before the save.
        </div>
      )}

      {/* Plugin-level security settings */}
      <div className="skel-plugin-settings">
        <h3>Plugin Security Settings</h3>
        <div className="skel-field-group">
          <label htmlFor="skel-mgmt-token">Management API Token</label>
          <input
            id="skel-mgmt-token"
            type="password"
            value={managementApiToken}
            placeholder="Leave empty for open access"
            onChange={(e) => {
              setManagementApiToken(e.target.value);
              markDirty();
            }}
            autoComplete="new-password"
          />
          <div className="skel-field-desc">
            Shared secret to protect the management API endpoints. Strongly recommended for
            production. Can also be set via the <code>SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN</code>{" "}
            environment variable (env var takes priority). Leave empty to allow open access. This
            browser stores a new token when the plugin restarts with it.
          </div>
          {tokenHint}
          {hasStoredToken && (
            <button
              type="button"
              className="skel-btn skel-btn-secondary skel-btn-small"
              onClick={() => {
                forgetStoredToken();
                setHasStoredToken(readStoredToken() !== "");
                setTokenNote(null);
              }}
            >
              Forget stored token
            </button>
          )}
        </div>
        <div className="skel-field-group">
          <label>
            <input
              type="checkbox"
              checked={requireManagementApiToken}
              onChange={(e) => {
                setRequireManagementApiToken(e.target.checked);
                markDirty();
              }}
            />
            Require Management API Token
          </label>
          <div className="skel-field-desc">
            When enabled, all management API requests are rejected if no token is configured
            (fail-closed). When disabled, requests are allowed if no token is set (open access).
          </div>
        </div>
      </div>

      {connections.map((conn, idx) => (
        <div key={conn._id}>
          <ConnectionCard
            conn={conn}
            index={idx}
            totalCount={connections.length}
            expanded={expandedIndex === idx}
            onToggle={() => toggleExpand(idx)}
            onChange={(data: ConnectionData) => updateConnection(idx, data)}
            onRemove={() => removeConnection(idx)}
          />
          {conn.serverType === "server" && duplicatePortSet.has(conn.udpPort) && (
            <div className="skel-dup-warn">
              Port {conn.udpPort} is used by multiple server connections. Each server requires a
              unique port.
            </div>
          )}
        </div>
      ))}

      <div className="skel-toolbar">
        <button className="skel-btn skel-btn-secondary" onClick={addServer}>
          + Add Server
        </button>
        <button className="skel-btn skel-btn-secondary" onClick={addClient}>
          + Add Client
        </button>
        <button
          className="skel-btn skel-btn-primary"
          onClick={() => trackSave(handleSave())}
          disabled={connections.length === 0}
        >
          {isDirty ? "Save Changes" : "Save Configuration"}
        </button>
        {inlineValidationMessage && (
          <span style={{ color: "#dc3545", fontSize: "0.85rem", fontWeight: 500 }}>
            {inlineValidationMessage}
          </span>
        )}
        <span style={{ fontSize: "0.85rem", color: "#6c757d" }}>
          {connections.length} connection{connections.length !== 1 ? "s" : ""}
          {" \u00B7 "}
          {connections.filter((c) => c.serverType === "server").length} server
          {connections.filter((c) => c.serverType === "server").length !== 1 ? "s" : ""}
          {", "}
          {connections.filter((c) => c.serverType !== "server").length} client
          {connections.filter((c) => c.serverType !== "server").length !== 1 ? "s" : ""}
        </span>
      </div>
    </fieldset>
  );
}

// Wrap the federated default export so a render-time crash inside the panel
// shows a recoverable fallback rather than breaking the SignalK admin host UI.
function PluginConfigurationPanel(props: Record<string, unknown>) {
  return (
    <ErrorBoundary>
      <PluginConfigurationPanelInner {...props} />
    </ErrorBoundary>
  );
}

export default PluginConfigurationPanel;
