export const API_BASE = "/plugins/signalk-edge-link";
// One open page stays under a third of the API's per-client request limit
// (RATE_LIMIT_MAX_REQUESTS) even on the Details tab, so a few can be open.
export const METRICS_REFRESH_INTERVAL = 10000;
export const CONNECTIONS_REFRESH_INTERVAL = 10000;
/** The plugin's page in the Signal K admin UI. */
export const ADMIN_CONFIG_URL = "/admin/#/serverConfiguration/plugins/signalk-edge-link";
export const DELTA_TIMER_MIN = 100;
export const DELTA_TIMER_MAX = 10000;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  // Clamp to [0, len-1]: fractional byte rates (0 < bytes < 1) yield a negative
  // log index, which would index past the start of `sizes` and render "undefined".
  const i = Math.max(0, Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

/** formatBytes at two significant digits, for estimates: "260 MB", "1.3 GB". */
export function formatBytesApprox(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const magnitude = Math.pow(1024, Math.floor(Math.log(bytes) / Math.log(1024)));
  return formatBytes(Number((bytes / magnitude).toPrecision(2)) * magnitude);
}

export function formatRatioPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0.0%";
  return (value * 100).toFixed(1) + "%";
}

export function formatTimestampAge(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "N/A";
  const ageMs = Math.max(0, Date.now() - timestamp);
  if (ageMs < 1000) return "just now";
  if (ageMs < 60000) return `${Math.floor(ageMs / 1000)}s ago`;
  if (ageMs < 3600000) return `${Math.floor(ageMs / 60000)}m ago`;
  return `${Math.floor(ageMs / 3600000)}h ago`;
}

/** "environment.wind.speedTrue" → "Wind speed true". */
export function humanizePath(path: string): string {
  const segments = path.split(".");
  const words = (segments.length > 1 ? segments.slice(1) : segments)
    .join(" ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function metricsPath(connId: string): string {
  return connId === "_legacy"
    ? `${API_BASE}/metrics`
    : `${API_BASE}/connections/${encodeURIComponent(connId)}/metrics`;
}

export function configPath(connId: string, filename: string): string {
  const safeFilename = encodeURIComponent(filename);
  return connId === "_legacy"
    ? `${API_BASE}/config/${safeFilename}`
    : `${API_BASE}/connections/${encodeURIComponent(connId)}/config/${safeFilename}`;
}

export function monitoringPath(connId: string, sub: string): string {
  const safeSub = encodeURIComponent(sub);
  return connId === "_legacy"
    ? `${API_BASE}/monitoring/${safeSub}`
    : `${API_BASE}/connections/${encodeURIComponent(connId)}/monitoring/${safeSub}`;
}

export function congestionPath(connId: string): string {
  return connId === "_legacy"
    ? `${API_BASE}/congestion`
    : `${API_BASE}/connections/${encodeURIComponent(connId)}/congestion`;
}

export function bondingPath(connId: string): string {
  return connId === "_legacy"
    ? `${API_BASE}/bonding`
    : `${API_BASE}/connections/${encodeURIComponent(connId)}/bonding`;
}

export function bondingFailoverPath(connId: string): string {
  return connId === "_legacy"
    ? `${API_BASE}/bonding/failover`
    : `${API_BASE}/connections/${encodeURIComponent(connId)}/bonding/failover`;
}
