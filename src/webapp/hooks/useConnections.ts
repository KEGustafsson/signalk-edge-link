import { useState, useEffect, useCallback, useRef } from "react";
import { ConnectionInfo } from "../types";
import { API_BASE, CONNECTIONS_REFRESH_INTERVAL } from "../utils";
import { useApi } from "./useApi";

/**
 * Poll the running connection list.
 *
 * Runs on its own timer: it used to be re-fetched only after a successful
 * metrics poll, so an empty list never refreshed and a renamed or removed
 * connection kept its stale id (polled with 404) forever. Skips polls while
 * the page is hidden and polls once when it becomes visible again.
 */
export function useConnections() {
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  // False until the first answer (or failure); distinguishes "loading" from
  // "nothing is running".
  const [loaded, setLoaded] = useState(false);
  // True while the list on screen is older than the last attempt to refresh it.
  const [unreachable, setUnreachable] = useState(false);
  const { request } = useApi();
  const inFlightRef = useRef(false);
  // True once /connections has answered: the endpoint exists, so a later
  // failed poll keeps that answer, even an empty one, instead of inventing
  // the `_legacy` connection meant for builds without the endpoint.
  const confirmedRef = useRef(false);

  const fetchConnections = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const res = await request(`${API_BASE}/connections`);
      if (res.ok) {
        // An empty array is an answer, not a failure. The plugin aborts its
        // whole start when any connection fails validation, so `[]` genuinely
        // means "nothing is running" — treating it as "keep whatever we had"
        // left stale tabs on screen and sent the metrics poller after instance
        // IDs that no longer exist, reporting HTTP 404 instead of the truth.
        const data: unknown = await res.json();
        const next = Array.isArray(data) ? (data as ConnectionInfo[]) : [];
        confirmedRef.current = true;
        setUnreachable(false);
        // Keep the previous array when nothing changed so a poll does not
        // re-render every consumer.
        setConnections((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        return;
      }
    } catch {
      // /connections not available — fall through to legacy fallback
    } finally {
      inFlightRef.current = false;
      setLoaded(true);
    }
    // Reached only when the endpoint is missing or errored: an older plugin
    // build, or a transport failure. Keep what we have rather than blanking a
    // working dashboard.
    setUnreachable(true);
    if (confirmedRef.current) return;
    setConnections((prev) =>
      prev.length > 0 ? prev : [{ id: "_legacy", name: "Default", type: "client" }]
    );
  }, [request]);

  useEffect(() => {
    fetchConnections();
    const timer = setInterval(() => {
      if (document.hidden) return;
      fetchConnections();
    }, CONNECTIONS_REFRESH_INTERVAL);
    const onVisibility = () => {
      if (!document.hidden) fetchConnections();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchConnections]);

  return { connections, loaded, unreachable, refetch: fetchConnections };
}
