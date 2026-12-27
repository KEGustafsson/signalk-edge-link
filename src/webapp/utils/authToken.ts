/// <reference lib="dom" />

// Browser-side management token storage and the "auth required" signal.
// Kept apart from apiFetch.ts so components can store and forget the token
// without importing the fetch wrapper (tests replace that module wholesale).

export interface AuthConfig {
  token: string | null;
  localStorageKey: string;
  queryParam: string;
  includeTokenInQuery: boolean;
  headerMode: string;
}

declare global {
  interface Window {
    __EDGE_LINK_AUTH__?: Partial<AuthConfig>;
  }
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  token: null,
  localStorageKey: "signalkEdgeLinkManagementToken",
  queryParam: "edgeLinkToken",
  // Default to false: query-parameter tokens leak into browser history, server
  // access logs, and Referer headers. Set includeTokenInQuery: true in
  // window.__EDGE_LINK_AUTH__ only when you explicitly need URL-based auth.
  includeTokenInQuery: false,
  headerMode: "both"
};

export function readRuntimeAuthConfig(): AuthConfig {
  if (typeof window === "undefined") {
    return DEFAULT_AUTH_CONFIG;
  }

  const runtime = window.__EDGE_LINK_AUTH__;
  if (!runtime || typeof runtime !== "object") {
    return DEFAULT_AUTH_CONFIG;
  }

  return { ...DEFAULT_AUTH_CONFIG, ...runtime };
}

// localStorage throws in some contexts (Safari private mode, sandboxed
// iframes, storage disabled by policy), so every access is guarded.
function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredToken(config: AuthConfig = readRuntimeAuthConfig()): string {
  const store = storage();
  if (!config.localStorageKey || !store) {
    return "";
  }
  try {
    return (store.getItem(config.localStorageKey) || "").trim();
  } catch {
    return "";
  }
}

/** Store the token under the configured key. Returns false when storage is unavailable. */
export function storeToken(token: string): boolean {
  const config = readRuntimeAuthConfig();
  const store = storage();
  const value = token.trim();
  if (!config.localStorageKey || !store || !value) {
    return false;
  }
  try {
    store.setItem(config.localStorageKey, value);
    tokenGeneration++;
    return true;
  } catch {
    return false;
  }
}

export function forgetStoredToken(): void {
  const config = readRuntimeAuthConfig();
  const store = storage();
  if (!config.localStorageKey || !store) {
    return;
  }
  try {
    store.removeItem(config.localStorageKey);
    tokenGeneration++;
  } catch {
    // Nothing stored that we could reach.
  }
}

/** True when window.__EDGE_LINK_AUTH__.token is set; it wins over a stored token. */
export function hasInjectedToken(): boolean {
  const token = readRuntimeAuthConfig().token;
  return Boolean(token && String(token).trim());
}

// Bumped whenever the stored token changes. A request records it before it is
// sent; a 401 for a request sent with the previous token must not reopen the
// token form the operator just filled in.
let tokenGeneration = 0;

export function currentTokenGeneration(): number {
  return tokenGeneration;
}

let changesByOtherTabs = 0;

if (typeof window !== "undefined") {
  // The browser reports what other tabs change.
  window.addEventListener("storage", ({ key }) => {
    if (key === null || key === readRuntimeAuthConfig().localStorageKey) changesByOtherTabs++;
  });
}

/**
 * The returned function tells whether the stored token has been changed since this call. It needs
 * both: another tab can change the token and change it back, and the report can come after the
 * value.
 */
export function watchStoredToken(): () => boolean {
  const token = readStoredToken();
  const changes = changesByOtherTabs;
  return () => readStoredToken() !== token || changesByOtherTabs !== changes;
}

type AuthRequiredListener = (message: string) => void;
const authRequiredListeners = new Set<AuthRequiredListener>();

/** Subscribe to 401/403 responses seen by useApi. Returns the unsubscribe function. */
export function onAuthRequired(listener: AuthRequiredListener): () => void {
  authRequiredListeners.add(listener);
  return () => {
    authRequiredListeners.delete(listener);
  };
}

/** `generation` is currentTokenGeneration() as read before the request was sent. */
export function reportAuthRequired(message: string, generation: number): void {
  if (generation !== tokenGeneration) {
    return;
  }
  for (const listener of [...authRequiredListeners]) {
    listener(message);
  }
}
