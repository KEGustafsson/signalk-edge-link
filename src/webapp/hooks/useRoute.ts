import { useCallback, useEffect, useState } from "react";

export type LinkTab = "overview" | "send" | "details";

export interface Route {
  /** Null on the list of connections. */
  connectionId: string | null;
  tab: LinkTab;
  /** The step of the setup that is open. */
  setup?: string;
}

const TABS: readonly LinkTab[] = ["overview", "send", "details"];

export function parseRoute(hash: string): Route {
  const [section, id, tab] = hash.replace(/^#?\/?/, "").split("/");
  if (section === "setup") return { connectionId: null, tab: "overview", setup: id || "choose" };
  if (section !== "connections" || !id) return { connectionId: null, tab: "overview" };
  let connectionId: string;
  try {
    connectionId = decodeURIComponent(id);
  } catch {
    return { connectionId: null, tab: "overview" };
  }
  return { connectionId, tab: TABS.find((t) => t === tab) ?? "overview" };
}

export function routeHash({ connectionId, tab }: Route): string {
  if (connectionId === null) return "#/";
  const base = `#/connections/${encodeURIComponent(connectionId)}`;
  return tab === "overview" ? base : `${base}/${tab}`;
}

/** The view lives in the URL, so reload, back and bookmarks keep it. */
export function useRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));

  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  const navigate = useCallback((next: Route) => {
    window.location.hash = routeHash(next);
    // jsdom and the browser fire hashchange later; updating now avoids a frame
    // that shows the old view under the new URL.
    setRoute(next);
  }, []);

  return [route, navigate];
}
