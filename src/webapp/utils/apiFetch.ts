/// <reference lib="dom" />

import { AuthConfig, readRuntimeAuthConfig, readStoredToken } from "./authToken";

export const MANAGEMENT_TOKEN_ERROR_MESSAGE = "Management token required/invalid.";

function resolveToken(config: AuthConfig): string {
  if (config.token) {
    return String(config.token).trim();
  }

  if (typeof window === "undefined") {
    return "";
  }

  // SECURITY NOTE: Query parameter tokens can leak into browser history, server
  // access logs, and Referer headers.  Prefer localStorage or
  // window.__EDGE_LINK_AUTH__.token for production deployments.  Set
  // includeTokenInQuery: false in __EDGE_LINK_AUTH__ to disable this path.
  if (config.includeTokenInQuery && config.queryParam) {
    const tokenFromQuery = new URLSearchParams(window.location.search).get(config.queryParam);
    if (tokenFromQuery) {
      return tokenFromQuery.trim();
    }
  }

  return readStoredToken(config);
}

function attachAuthHeaders(headers: Headers, token: string, headerMode: string): Headers {
  if (!token) {
    return headers;
  }

  const normalizedMode = (headerMode || "both").toLowerCase();
  if (
    normalizedMode === "x-edge-link-token" ||
    normalizedMode === "token" ||
    normalizedMode === "both"
  ) {
    headers.set("X-Edge-Link-Token", token);
  }
  if (
    normalizedMode === "authorization" ||
    normalizedMode === "bearer" ||
    normalizedMode === "both"
  ) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

export function getAuthToken(): string {
  return resolveToken(readRuntimeAuthConfig());
}

// Somebody can set window.__EDGE_LINK_AUTH__ in the open page. A load of the page loses that.
const configOnLoad = readRuntimeAuthConfig();

/** The token that this page would send after it has been loaded again. */
export function getTokenAfterLoad(): string {
  return resolveToken(configOnLoad);
}

export function getTokenHelpText(): string {
  const config = readRuntimeAuthConfig();
  const modeText =
    config.headerMode && String(config.headerMode).toLowerCase() === "authorization"
      ? "Authorization: Bearer <token>"
      : config.headerMode && String(config.headerMode).toLowerCase() === "x-edge-link-token"
        ? "X-Edge-Link-Token"
        : "X-Edge-Link-Token and Authorization: Bearer <token>";

  const queryHint = config.includeTokenInQuery
    ? `, query parameter "${config.queryParam}" (enabled)`
    : ` (query parameter "${config.queryParam}" is disabled by default — enable with includeTokenInQuery: true, though tokens in URLs leak via history and logs)`;
  return `The server-side token is configured in plugin settings (managementApiToken) or via the SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN environment variable. To authenticate from the browser, enter the token in the prompt this page shows after a 401/403 (it is stored under localStorage key "${config.localStorageKey}"), or provide it using window.__EDGE_LINK_AUTH__.token${queryHint}. Requests send ${modeText} when a token is available.`;
}

export function apiFetch(
  input: string | Request,
  init: RequestInit = {},
  token = getAuthToken()
): Promise<Response> {
  const headers = new Headers(init.headers || {});
  attachAuthHeaders(headers, token, readRuntimeAuthConfig().headerMode);

  return fetch(input, {
    ...init,
    headers
  });
}
