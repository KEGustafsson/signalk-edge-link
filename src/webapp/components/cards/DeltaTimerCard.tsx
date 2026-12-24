import React, { useState, useEffect } from "react";
import { ConfigLoadState, DeltaTimerConfig } from "../../types";
import { configPath, DELTA_TIMER_MIN, DELTA_TIMER_MAX } from "../../utils";
import { useApi, ApiError, readErrorMessage } from "../../hooks/useApi";
import {
  Card,
  ConfigLoadNotice,
  saveBlocked,
  isApplied,
  useUnconfirmedSave,
  versionHeader
} from "./shared";

interface Props {
  connId: string;
  config: DeltaTimerConfig | null;
  onNotify: (msg: string, type: string) => void;
  onSaved: (cfg: DeltaTimerConfig, version: string | null) => void;
  /** Entity tag of `config`; see {@link versionHeader}. */
  version?: string | null;
  /** Omitted when the caller does not track loading (Save is then always enabled). */
  loadState?: ConfigLoadState;
  onRetryLoad?: () => void;
}

export function DeltaTimerCard({
  connId,
  config,
  onNotify,
  onSaved,
  version,
  loadState,
  onRetryLoad
}: Props) {
  const [value, setValue] = useState<number>(
    typeof config?.deltaTimer === "number" ? config.deltaTimer : 1000
  );
  const { request, authMessage } = useApi();
  const [unconfirmedNotice, setUnconfirmed] = useUnconfirmedSave();

  useEffect(() => {
    // Reset on a null config too. Retaining the previous value would show one
    // connection's setting under another's tab and save it there.
    setValue(typeof config?.deltaTimer === "number" ? config.deltaTimer : 1000);
  }, [config]);

  const handleSave = async () => {
    if (!Number.isFinite(value) || value < DELTA_TIMER_MIN || value > DELTA_TIMER_MAX) {
      onNotify(
        `Delta timer must be between ${DELTA_TIMER_MIN} and ${DELTA_TIMER_MAX} milliseconds`,
        "error"
      );
      return;
    }
    try {
      const res = await request(configPath(connId, "delta_timer.json"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...versionHeader(version) },
        body: JSON.stringify({ deltaTimer: value })
      });
      if (res.ok) {
        const applied = await isApplied(res);
        onSaved({ deltaTimer: value }, res.headers?.get("ETag") ?? null);
        setUnconfirmed(!applied);
        if (applied) onNotify("Delta timer configuration saved successfully!", "success");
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
          ? authMessage("saving delta timer", e.message)
          : `Error saving delta timer: ${e.message}`,
        "error"
      );
    }
  };

  return (
    <Card
      title="Delta Timer Configuration"
      subtitle="Controls how often deltas are collected and sent (in milliseconds)"
    >
      <ConfigLoadNotice file="delta_timer.json" state={loadState} onRetry={onRetryLoad} />
      <div className="form-group">
        <label htmlFor="deltaTimer">Delta Timer (ms):</label>
        <input
          id="deltaTimer"
          type="number"
          min={DELTA_TIMER_MIN}
          max={DELTA_TIMER_MAX}
          step={100}
          value={Number.isFinite(value) ? value : ""}
          onChange={(e) => setValue(Number(e.target.value))}
        />
        <small className="help-text">
          Lower values = more frequent updates, higher bandwidth usage
          <br />
          Higher values = better compression ratio, lower bandwidth usage
        </small>
      </div>
      {unconfirmedNotice}
      <button className="btn btn-primary" onClick={handleSave} disabled={saveBlocked(loadState)}>
        Save Delta Timer
      </button>
    </Card>
  );
}
