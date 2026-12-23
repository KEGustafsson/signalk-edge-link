import React, { useState, useEffect, useRef, useCallback } from "react";
import { ConfigLoadState, SubscriptionConfig } from "../../types";
import { configPath } from "../../utils";
import { useApi, ApiError, readErrorMessage } from "../../hooks/useApi";
import {
  Card,
  ConfigLoadNotice,
  saveBlocked,
  isApplied,
  useUnconfirmedSave,
  versionHeader
} from "./shared";

const DEBOUNCE_MS = 300;

interface Props {
  connId: string;
  config: SubscriptionConfig | null;
  onNotify: (msg: string, type: string) => void;
  onSaved: (cfg: SubscriptionConfig, version: string | null) => void;
  /** Entity tag of `config`; see {@link versionHeader}. */
  version?: string | null;
  /** Omitted when the caller does not track loading (Save is then always enabled). */
  loadState?: ConfigLoadState;
  onRetryLoad?: () => void;
}

function buildJson(
  context: string,
  paths: string[],
  metaEnabled: boolean,
  metaIntervalSec: number,
  metaPathsRegex: string,
  metaMaxPerPacket: number,
  // Per-path options (period, minPeriod, policy, format, …) from the loaded
  // config. The path list UI only edits `path`, so without carrying these
  // through, opening the card and pressing Save would silently strip every
  // per-path option the operator had configured — all of which the backend
  // subscription manager honours.
  preservedOptions?: Map<string, Record<string, unknown>>
): SubscriptionConfig {
  const cfg: SubscriptionConfig = {
    context,
    subscribe: paths
      .filter((p) => p.trim() !== "")
      .map((p) => ({ ...(preservedOptions?.get(p) ?? {}), path: p }))
  };
  if (metaEnabled) {
    cfg.meta = {
      enabled: true,
      intervalSec: metaIntervalSec,
      includePathsMatching: metaPathsRegex || null,
      maxPathsPerPacket: metaMaxPerPacket
    };
  }
  return cfg;
}

interface ParsedSubscription {
  context: string | null;
  paths: string[] | null;
  preserved: Map<string, Record<string, unknown>> | null;
  meta: { enabled: boolean; intervalSec: number; pathsRegex: string; maxPerPacket: number };
}

/**
 * Defaults apply only to an omitted field. A field given with the wrong type
 * (`"intervalSec": "60"`) must block Save: replacing it with the default
 * would pass the range checks and store a value the operator never wrote.
 */
function checkMetaTypes(meta: Record<string, unknown>): void {
  // `"enabled": "true"` would otherwise read as false and save without
  // metadata, reporting success; the server rejects it the same way.
  if (meta.enabled !== undefined && typeof meta.enabled !== "boolean") {
    throw new Error('JSON editor: "meta.enabled" must be true or false');
  }
  for (const field of ["intervalSec", "maxPathsPerPacket"]) {
    if (meta[field] !== undefined && typeof meta[field] !== "number") {
      throw new Error(`JSON editor: "meta.${field}" must be a number`);
    }
  }
  const regex = meta.includePathsMatching;
  if (regex !== undefined && regex !== null && typeof regex !== "string") {
    throw new Error('JSON editor: "meta.includePathsMatching" must be a string or null');
  }
}

/** Parse the JSON editor text. Throws with an operator-facing message. */
function parseSubscriptionText(text: string): ParsedSubscription {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: unknown) {
    throw new Error(`JSON editor: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON editor: the configuration must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.subscribe !== undefined && !Array.isArray(obj.subscribe)) {
    throw new Error('JSON editor: "subscribe" must be an array');
  }
  let paths: string[] | null = null;
  let preserved: Map<string, Record<string, unknown>> | null = null;
  if (Array.isArray(obj.subscribe)) {
    // Hand-written per-path options become the new preserved set.
    preserved = new Map();
    paths = [];
    for (const entry of obj.subscribe as Array<Record<string, unknown> | null>) {
      const path = entry && typeof entry.path === "string" ? entry.path : "";
      paths.push(path);
      if (!entry || !path) continue;
      const { path: _path, ...rest } = entry;
      if (Object.keys(rest).length > 0) preserved.set(path, rest);
    }
  }
  const meta = (obj.meta ?? {}) as Record<string, unknown>;
  checkMetaTypes(meta);
  return {
    context: typeof obj.context === "string" && obj.context ? obj.context : null,
    paths,
    preserved,
    meta: {
      enabled: meta.enabled === true,
      intervalSec: typeof meta.intervalSec === "number" ? meta.intervalSec : 300,
      pathsRegex: typeof meta.includePathsMatching === "string" ? meta.includePathsMatching : "",
      maxPerPacket: typeof meta.maxPathsPerPacket === "number" ? meta.maxPathsPerPacket : 500
    }
  };
}

interface FormValues {
  context: string;
  metaEnabled: boolean;
  metaIntervalSec: number;
  metaPathsRegex: string;
  metaMaxPerPacket: number;
}

/**
 * True when applying `p` changes a form field, so React re-renders. Uses
 * Object.is like React's state bail-out. A parsed `paths` array is always a
 * new array, so it always re-renders.
 */
function formUpdateFromJson(p: ParsedSubscription, cur: FormValues): boolean {
  if (p.paths) return true;
  if (p.context && !Object.is(p.context, cur.context)) return true;
  if (!Object.is(p.meta.enabled, cur.metaEnabled)) return true;
  return (
    p.meta.enabled &&
    !(
      Object.is(p.meta.intervalSec, cur.metaIntervalSec) &&
      Object.is(p.meta.pathsRegex, cur.metaPathsRegex) &&
      Object.is(p.meta.maxPerPacket, cur.metaMaxPerPacket)
    )
  );
}

export function SubscriptionCard({
  connId,
  config,
  onNotify,
  onSaved,
  version,
  loadState,
  onRetryLoad
}: Props) {
  const [context, setContext] = useState(config?.context ?? "*");
  const [paths, setPaths] = useState<string[]>(config?.subscribe?.map((s) => s.path) ?? []);
  const [metaEnabled, setMetaEnabled] = useState(config?.meta?.enabled ?? false);
  const [metaIntervalSec, setMetaIntervalSec] = useState(config?.meta?.intervalSec ?? 300);
  const [metaPathsRegex, setMetaPathsRegex] = useState(config?.meta?.includePathsMatching ?? "");
  const [metaMaxPerPacket, setMetaMaxPerPacket] = useState(config?.meta?.maxPathsPerPacket ?? 500);
  const [jsonText, setJsonText] = useState(
    JSON.stringify(config ?? { context: "*", subscribe: [] }, null, 2)
  );
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preservedOptionsRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  // True while the last state change originated from the raw JSON textarea, so
  // the serializing effect below does not overwrite what the operator is typing.
  const editingJsonRef = useRef(false);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const { request, authMessage } = useApi();
  const [unconfirmedNotice, setUnconfirmed] = useUnconfirmedSave();

  useEffect(() => {
    return () => {
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    // Re-serializing while the operator edits the textarea directly would jump
    // the caret to the end and drop anything buildJson does not emit.
    if (editingJsonRef.current) {
      editingJsonRef.current = false;
      return;
    }
    const cfg = buildJson(
      context,
      paths,
      metaEnabled,
      metaIntervalSec,
      metaPathsRegex,
      metaMaxPerPacket,
      preservedOptionsRef.current
    );
    setJsonText(JSON.stringify(cfg, null, 2));
  }, [context, paths, metaEnabled, metaIntervalSec, metaPathsRegex, metaMaxPerPacket]);

  useEffect(() => {
    // Reset to defaults on a null config rather than retaining the previously
    // selected connection's subscription.
    preservedOptionsRef.current = new Map();
    if (!config) {
      setContext("*");
      setPaths([]);
      setMetaEnabled(false);
      setMetaIntervalSec(300);
      setMetaPathsRegex("");
      setMetaMaxPerPacket(500);
      return;
    }
    for (const entry of config.subscribe ?? []) {
      if (!entry || typeof entry.path !== "string") continue;
      const { path: _path, ...rest } = entry as Record<string, unknown> & { path: string };
      if (Object.keys(rest).length > 0) {
        preservedOptionsRef.current.set(entry.path, rest);
      }
    }
    setContext(config.context ?? "*");
    setPaths(config.subscribe?.map((s) => s.path) ?? []);
    setMetaEnabled(config.meta?.enabled ?? false);
    setMetaIntervalSec(config.meta?.intervalSec ?? 300);
    setMetaPathsRegex(config.meta?.includePathsMatching ?? "");
    setMetaMaxPerPacket(config.meta?.maxPathsPerPacket ?? 500);
  }, [config]);

  // Current form values for applyParsed, which runs from a timer or a click.
  const formRef = useRef({
    context,
    metaEnabled,
    metaIntervalSec,
    metaPathsRegex,
    metaMaxPerPacket
  });
  useEffect(() => {
    formRef.current = { context, metaEnabled, metaIntervalSec, metaPathsRegex, metaMaxPerPacket };
  }, [context, metaEnabled, metaIntervalSec, metaPathsRegex, metaMaxPerPacket]);

  // Push parsed editor text into the form fields. Leaves fields the text does
  // not mention unchanged, as the debounced sync always has.
  const applyParsed = useCallback((p: ParsedSubscription) => {
    // Suppress the next serialization only when a field actually changes:
    // otherwise no re-render consumes the flag, and the operator's next form
    // edit would not reach the textarea that Save posts.
    if (formUpdateFromJson(p, formRef.current)) editingJsonRef.current = true;
    if (p.preserved) preservedOptionsRef.current = p.preserved;
    if (p.context) setContext(p.context);
    if (p.paths) setPaths(p.paths);
    setMetaEnabled(p.meta.enabled);
    if (p.meta.enabled) {
      setMetaIntervalSec(p.meta.intervalSec);
      setMetaPathsRegex(p.meta.pathsRegex);
      setMetaMaxPerPacket(p.meta.maxPerPacket);
    }
  }, []);

  const handleJsonChange = useCallback(
    (text: string) => {
      setJsonText(text);
      setJsonError(null);
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = setTimeout(() => {
        syncTimeoutRef.current = null;
        try {
          applyParsed(parseSubscriptionText(text));
        } catch {
          // invalid JSON — ignore, user is still typing
        }
      }, DEBOUNCE_MS);
    },
    [applyParsed]
  );

  const handleSave = async () => {
    // The textarea is never older than the form fields (field edits are
    // serialized into it on every change), but it can be newer: a Save inside
    // the debounce window, or with text that does not parse, used to post the
    // previous fields and report success.
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
    let parsedText: ParsedSubscription;
    try {
      parsedText = parseSubscriptionText(jsonText);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setJsonError(`${message}. Fix the JSON before saving; nothing was saved.`);
      onNotify(`Error saving subscription: ${message}`, "error");
      return;
    }
    setJsonError(null);
    applyParsed(parsedText);
    const saveContext = parsedText.context ?? context;
    const savePaths = parsedText.paths ?? paths;
    const savePreserved = parsedText.preserved ?? preservedOptionsRef.current;
    const metaEnabled = parsedText.meta.enabled;
    const metaIntervalSec = metaEnabled ? parsedText.meta.intervalSec : 300;
    const metaPathsRegex = metaEnabled ? parsedText.meta.pathsRegex : "";
    const metaMaxPerPacket = metaEnabled ? parsedText.meta.maxPerPacket : 500;
    try {
      const cfg = buildJson(
        saveContext,
        savePaths,
        metaEnabled,
        metaIntervalSec,
        metaPathsRegex,
        metaMaxPerPacket,
        savePreserved
      );
      if (!cfg.context) throw new Error("Context is required");
      if (!Array.isArray(cfg.subscribe)) throw new Error("Subscribe array is required");
      if (metaEnabled) {
        if (!Number.isFinite(metaIntervalSec) || metaIntervalSec < 30 || metaIntervalSec > 86400) {
          throw new Error("Snapshot interval must be between 30 and 86400 seconds");
        }
        if (
          !Number.isFinite(metaMaxPerPacket) ||
          metaMaxPerPacket < 10 ||
          metaMaxPerPacket > 5000
        ) {
          throw new Error("Max paths per packet must be between 10 and 5000");
        }
        if (metaPathsRegex) {
          // Mirror the server's cheap length cap (the backend remains the
          // authoritative validator, including its ReDoS-shape heuristic).
          if (metaPathsRegex.length > 256) {
            throw new Error("Path regex must be 256 characters or fewer");
          }
          try {
            new RegExp(metaPathsRegex);
          } catch {
            throw new Error(`Invalid path regex: ${metaPathsRegex}`);
          }
        }
      }

      const res = await request(configPath(connId, "subscription.json"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...versionHeader(version) },
        body: JSON.stringify(cfg)
      });

      if (res.ok) {
        const applied = await isApplied(res);
        onSaved(cfg, res.headers?.get("ETag") ?? null);
        setUnconfirmed(!applied);
        if (applied) onNotify("Subscription configuration saved successfully!", "success");
      } else {
        // Surface the server's own message: a 403 lockout, a 429 rate limit
        // and a validation rejection are different problems with different
        // fixes, and collapsing them into one string hides which one it is.
        throw new Error(await readErrorMessage(res, "Failed to save configuration"));
      }
    } catch (err: unknown) {
      const e = err as ApiError;
      onNotify(
        e.isUnauthorized
          ? authMessage("saving subscription", e.message)
          : `Error saving subscription: ${e.message}`,
        "error"
      );
    }
  };

  return (
    <Card
      title="Subscription Configuration"
      subtitle="Define which SignalK data paths to subscribe to"
    >
      <ConfigLoadNotice file="subscription.json" state={loadState} onRetry={onRetryLoad} />
      <div className="form-group">
        <label htmlFor="context">Context:</label>
        <input
          id="context"
          type="text"
          placeholder="*"
          value={context}
          onChange={(e) => setContext(e.target.value)}
        />
        <small className="help-text">
          Context for the subscription (e.g., "vessels.self", "*" for all)
        </small>
      </div>

      <div className="subscription-paths">
        <h3>Subscription Paths</h3>
        <div className="paths-list">
          {paths.map((p, i) => (
            <div key={i} className="path-item">
              <input
                type="text"
                className="path-input"
                aria-label={`Subscription path ${i + 1}`}
                value={p}
                placeholder="navigation.position"
                onChange={(e) => {
                  const updated = [...paths];
                  updated[i] = e.target.value;
                  setPaths(updated);
                }}
              />
              <button
                type="button"
                className="btn btn-danger"
                aria-label={p ? `Remove path ${p}` : `Remove empty path ${i + 1}`}
                onClick={() => setPaths(paths.filter((_, j) => j !== i))}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setPaths([...paths, ""])}
        >
          Add Path
        </button>
      </div>

      <fieldset className="meta-config">
        <legend>Metadata streaming</legend>
        <p className="help-text">
          Also forward Signal K path metadata to the remote receiver. Disabled by default.
        </p>
        <div className="form-group">
          <label>
            <input
              type="checkbox"
              id="metaEnabled"
              checked={metaEnabled}
              onChange={(e) => setMetaEnabled(e.target.checked)}
            />{" "}
            Include metadata
          </label>
        </div>
        <div className="form-group">
          <label htmlFor="metaIntervalSec">Snapshot interval (seconds):</label>
          <input
            id="metaIntervalSec"
            type="number"
            min={30}
            max={86400}
            step={1}
            placeholder="300"
            value={Number.isFinite(metaIntervalSec) ? metaIntervalSec : ""}
            onChange={(e) => setMetaIntervalSec(Number(e.target.value))}
          />
          <small className="help-text">Between 30 and 86400. Default 300 (5 minutes).</small>
        </div>
        <div className="form-group">
          <label htmlFor="metaPathsRegex">Include paths matching (regex, optional):</label>
          <input
            id="metaPathsRegex"
            type="text"
            placeholder=""
            value={metaPathsRegex}
            onChange={(e) => setMetaPathsRegex(e.target.value)}
          />
          <small className="help-text">Leave empty to include every subscribed path.</small>
        </div>
        <div className="form-group">
          <label htmlFor="metaMaxPerPacket">Max paths per packet:</label>
          <input
            id="metaMaxPerPacket"
            type="number"
            min={10}
            max={5000}
            step={1}
            placeholder="500"
            value={Number.isFinite(metaMaxPerPacket) ? metaMaxPerPacket : ""}
            onChange={(e) => setMetaMaxPerPacket(Number(e.target.value))}
          />
          <small className="help-text">Between 10 and 5000. Default 500.</small>
        </div>
      </fieldset>

      <div className="json-editor">
        {/* The adjacent <h3> is not a programmatic label; without htmlFor the
            textarea is announced as an unlabelled edit field. */}
        <h3 id="subscriptionJsonLabel">JSON Editor</h3>
        <textarea
          id="subscriptionJson"
          aria-labelledby="subscriptionJsonLabel"
          rows={10}
          placeholder='{"context": "*", "subscribe": [{"path": "*"}]}'
          value={jsonText}
          onChange={(e) => handleJsonChange(e.target.value)}
          aria-invalid={jsonError ? true : undefined}
          aria-describedby={jsonError ? "subscriptionJsonError" : undefined}
        />
        {jsonError && (
          <span id="subscriptionJsonError" className="inline-error" role="alert">
            {jsonError}
          </span>
        )}
        <small className="help-text">Advanced: Edit the raw JSON configuration</small>
      </div>

      {unconfirmedNotice}
      <button className="btn btn-primary" onClick={handleSave} disabled={saveBlocked(loadState)}>
        Save Subscription
      </button>
    </Card>
  );
}
