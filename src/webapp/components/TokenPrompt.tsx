import React, { useState } from "react";
import {
  forgetStoredToken,
  hasInjectedToken,
  readRuntimeAuthConfig,
  readStoredToken,
  storeToken
} from "../utils/authToken";

interface Props {
  /** The server's explanation for the 401/403. */
  message: string;
  /** Called after a token was stored, so the caller can retry its request. */
  onTokenSaved: () => void;
  /** Distinguishes the input id when two prompts can be on one page. */
  idPrefix?: string;
}

/**
 * Token entry shown after a 401/403. Without it a browser had no way to send
 * the management token once one was configured: nothing in the UI wrote the
 * localStorage key that apiFetch reads.
 */
export function TokenPrompt({ message, onTokenSaved, idPrefix = "edge-link" }: Props) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [hasStored, setHasStored] = useState(() => readStoredToken() !== "");
  const inputId = `${idPrefix}-token-input`;
  const storageKey = readRuntimeAuthConfig().localStorageKey;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) {
      setError("Enter the token first.");
      return;
    }
    if (!storeToken(value)) {
      setError(
        "This browser refused to store the token (storage disabled or private mode). " +
          "Set window.__EDGE_LINK_AUTH__.token instead."
      );
      return;
    }
    setError(null);
    setValue("");
    setHasStored(true);
    onTokenSaved();
  };

  const forget = () => {
    forgetStoredToken();
    setHasStored(readStoredToken() !== "");
  };

  return (
    <form className="edge-link-token-prompt" aria-label="Management token entry" onSubmit={submit}>
      <strong>Management API token needed</strong>
      <p role="alert">{message}</p>
      <label htmlFor={inputId}>Management API token</label>
      <input
        id={inputId}
        type="password"
        autoComplete="current-password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <div className="edge-link-token-actions">
        <button type="submit" className="btn btn-primary skel-btn skel-btn-primary">
          Save token and retry
        </button>
        {hasStored && (
          <button type="button" className="btn btn-secondary skel-btn" onClick={forget}>
            Forget stored token
          </button>
        )}
      </div>
      {error && <p className="edge-link-token-error">{error}</p>}
      <small>
        Stored in this browser under localStorage key &quot;{storageKey}&quot; and sent with every
        management request.
        {hasInjectedToken() &&
          " window.__EDGE_LINK_AUTH__.token is set on this page and takes precedence over the stored token."}
      </small>
    </form>
  );
}
