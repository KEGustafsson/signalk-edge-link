import React, { useState, useEffect } from "react";
import { ConfigLoadState, SentenceFilterConfig } from "../../types";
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

interface Props {
  connId: string;
  config: SentenceFilterConfig | null;
  onNotify: (msg: string, type: string) => void;
  onSaved: (cfg: SentenceFilterConfig, version: string | null) => void;
  /** Entity tag of `config`; see {@link versionHeader}. */
  version?: string | null;
  /** Omitted when the caller does not track loading (Save is then always enabled). */
  loadState?: ConfigLoadState;
  onRetryLoad?: () => void;
}

export function SentenceFilterCard({
  connId,
  config,
  onNotify,
  onSaved,
  version,
  loadState,
  onRetryLoad
}: Props) {
  const [filterText, setFilterText] = useState(config?.excludedSentences?.join(", ") ?? "");
  const { request, authMessage } = useApi();
  const [unconfirmedNotice, setUnconfirmed] = useUnconfirmedSave();

  useEffect(() => {
    setFilterText(config?.excludedSentences?.join(", ") ?? "");
  }, [config]);

  const handleSave = async () => {
    const excludedSentences = filterText
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length > 0);

    try {
      const res = await request(configPath(connId, "sentence_filter.json"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...versionHeader(version) },
        body: JSON.stringify({ excludedSentences })
      });
      if (res.ok) {
        const applied = await isApplied(res);
        onSaved({ excludedSentences }, res.headers?.get("ETag") ?? null);
        setUnconfirmed(!applied);
        if (applied) onNotify("Sentence filter saved successfully!", "success");
      } else {
        // Surface the server's own message: a 403 lockout, a 429 rate limit
        // and a validation rejection are different problems with different
        // fixes, and collapsing them into one string hides which one it is.
        throw new Error(await readErrorMessage(res, "Failed to save sentence filter"));
      }
    } catch (err: unknown) {
      const e = err as ApiError;
      onNotify(
        e.isUnauthorized
          ? authMessage("saving sentence filter", e.message)
          : `Error saving sentence filter: ${e.message}`,
        "error"
      );
    }
  };

  return (
    <Card
      title="Sentence Filter"
      subtitle="Exclude NMEA sentences from transmission (reduces bandwidth)"
    >
      <ConfigLoadNotice file="sentence_filter.json" state={loadState} onRetry={onRetryLoad} />
      <div className="form-group">
        <label htmlFor="sentenceFilter">Excluded Sentences:</label>
        <input
          id="sentenceFilter"
          type="text"
          placeholder=""
          autoComplete="off"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        <small className="help-text">Comma-separated list of NMEA sentence types to exclude.</small>
      </div>
      {unconfirmedNotice}
      <button className="btn btn-primary" onClick={handleSave} disabled={saveBlocked(loadState)}>
        Save Sentence Filter
      </button>
    </Card>
  );
}
