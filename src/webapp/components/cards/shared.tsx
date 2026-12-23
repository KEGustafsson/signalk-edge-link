import React from "react";
import { ConfigLoadState } from "../../types";

export function Card({
  title,
  subtitle,
  children
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="config-section">
      <div className="card">
        <div className="card-header">
          <h2>{title}</h2>
          {subtitle && <p className="subtitle">{subtitle}</p>}
        </div>
        <div className="card-content">{children}</div>
      </div>
    </div>
  );
}

export function MetricItem({
  label,
  value,
  statusClass
}: {
  label: string;
  value: React.ReactNode;
  statusClass?: string;
}) {
  return (
    <div className={`metric-item${statusClass ? ` ${statusClass}` : ""}`}>
      <div className="metric-label">{label}</div>
      <div className="metric-value">{value}</div>
    </div>
  );
}

export function StatItem({
  label,
  value,
  hasError
}: {
  label: string;
  value: React.ReactNode;
  hasError?: boolean;
}) {
  return (
    <div className={`stat-item${hasError ? " error" : ""}`}>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

export function BwStat({
  label,
  value,
  isHighlight,
  isSuccess
}: {
  label: string;
  value: React.ReactNode;
  isHighlight?: boolean;
  isSuccess?: boolean;
}) {
  return (
    <div className={`bw-stat${isHighlight ? " highlight" : ""}`}>
      <span className="bw-label">{label}</span>
      <span className={`bw-value${isSuccess ? " success-text" : ""}`}>{value}</span>
    </div>
  );
}

/** True while a card's file has not loaded; saving then would write defaults over it. */
export function saveBlocked(state?: ConfigLoadState): boolean {
  return Boolean(state && (state.loading || state.error));
}

export function ConfigLoadNotice({
  file,
  state,
  onRetry
}: {
  file: string;
  state?: ConfigLoadState;
  onRetry?: () => void;
}) {
  if (!state) return null;
  if (state.error) {
    return (
      <div className="card-load-notice error" role="alert">
        Could not load {file}: {state.error}. Save is disabled until it loads, so the file on the
        server is not overwritten with defaults.{" "}
        {onRetry && (
          <button type="button" className="btn btn-secondary" onClick={onRetry}>
            Retry loading
          </button>
        )}
      </div>
    );
  }
  if (state.loading) {
    return <p className="help-text">Loading {file}…</p>;
  }
  if (state.empty) {
    return (
      <div className="card-load-notice" role="status">
        {file} is missing, empty or invalid on the server. The fields show defaults; Save writes
        them.
      </div>
    );
  }
  return null;
}

/** What to say after a save, and as what. The answer tells whether the connection uses it. */
export async function savedNotice(
  res: Response,
  what: string
): Promise<[message: string, type: string]> {
  let applied: unknown;
  try {
    ({ applied } = await res.clone().json());
  } catch {
    // An answer that is no JSON does not tell.
  }
  return applied === false
    ? [
        `${what} saved, but the connection has not confirmed that it uses it. Overview shows its state.`,
        "error"
      ]
    : [`${what} saved successfully!`, "success"];
}

/** Makes the server refuse a save when the file is no longer the version that was loaded. */
export const versionHeader = (version: string | null | undefined): Record<string, string> =>
  version ? { "If-Match": version } : {};
