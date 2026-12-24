import { useState, useEffect, useCallback, useRef } from "react";
import { ConnectionInfo } from "../types";
import { API_BASE, CONNECTIONS_REFRESH_INTERVAL } from "../utils";
import { withTimeout } from "../utils/withTimeout";
import { useApi } from "./useApi";

/**
 * Poll the running connection list, on its own timer: the metrics poll cannot
 * find out that a connection was renamed or removed. Skips polls while the page
 * is hidden and polls once when it becomes visible again.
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
      const controller = new AbortController();
      const res = await withTimeout(
        request(`${API_BASE}/connections`, { signal: controller.signal }),
        controller
      );
      if (res.ok) {
        // An empty array is an answer: nothing is running. Keeping the previous
        // list instead would poll connections that no longer exist.
        const data: unknown = await withTimeout(res.json(), controller);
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
