import { useEffect, useRef, useState } from "react";
import { MetricsData } from "../types";
import { metricsPath, METRICS_REFRESH_INTERVAL } from "../utils";
import { useApi, ApiError } from "./useApi";

/**
 * Poll a connection's metrics endpoint.
 *
 * `onError` is reported at most once per failure streak (and again after a
 * recovery), so a persistent 401/429/503 surfaces to the operator instead of
 * leaving the dashboard on "Loading metrics…" forever. Aborts from unmount or a
 * connection switch are never reported.
 *
 * Returns the last failure (every poll, not once per streak) and the time of
 * the last successful poll, so the metrics card can say how old its figures
 * are and why they stopped updating.
 */
export interface MetricsPollStatus {
  /** Last poll failure, cleared by the next success. */
  lastError: { message: string; at: number } | null;
  /** Date.now() of the last successful poll. */
  updatedAt: number | null;
}

const NO_STATUS: MetricsPollStatus = { lastError: null, updatedAt: null };

export function useMetricsPolling(
  connId: string | null,
  onData: (metrics: MetricsData) => void,
  onError?: (message: string, err: ApiError) => void
): MetricsPollStatus {
  const { request, authMessage } = useApi();
  const [status, setStatus] = useState<MetricsPollStatus>(NO_STATUS);
  const onDataRef = useRef(onData);
  const onErrorRef = useRef(onError);

  // Assigned in an effect rather than during render: a render may be discarded
  // or replayed, and mutating a ref on that path would publish a callback from a
  // render that never committed. This effect has no dependency array, so it runs
  // after every commit — and effects run in declaration order, so the polling
  // effect below always sees the current callbacks.
  useEffect(() => {
    onDataRef.current = onData;
    onErrorRef.current = onError;
  });

  useEffect(() => {
    // A new connection starts with no status; the old one's does not apply.
    setStatus(NO_STATUS);
    if (!connId) return;

    const path = metricsPath(connId);
    let inFlight = false;
    let stopped = false;
    let controller: AbortController | null = null;
    let reportedFailure = false;

    const report = (message: string, err: ApiError) => {
      setStatus((prev) => ({ ...prev, lastError: { message, at: Date.now() } }));
      if (reportedFailure) return;
      reportedFailure = true;
      onErrorRef.current?.(message, err);
    };

    const poll = async () => {
      if (inFlight || stopped) return;
      inFlight = true;
      try {
        controller = new AbortController();
        const res = await request(path, { signal: controller.signal });
        if (stopped) return;
        if (res.ok) {
          reportedFailure = false;
          const data = await res.json();
          if (stopped) return;
          setStatus({ lastError: null, updatedAt: Date.now() });
          onDataRef.current(data);
        } else {
          const httpError = Object.assign(new Error(`HTTP ${res.status}`), {
            status: res.status,
            isUnauthorized: res.status === 401 || res.status === 403
          }) as ApiError;
          report(
            httpError.isUnauthorized
              ? authMessage("polling metrics")
              : `Metrics unavailable (HTTP ${res.status})`,
            httpError
          );
        }
      } catch (err: unknown) {
        const e = err as ApiError;
        // An abort is our own teardown, not a failure worth surfacing.
        if (stopped || e?.name === "AbortError") return;
        report(
          e?.isUnauthorized ? authMessage("polling metrics") : `Metrics unavailable: ${e?.message}`,
          e
        );
      } finally {
        inFlight = false;
        controller = null;
      }
    };

    poll();
    // A hidden tab does not poll; it catches up as soon as it is shown again.
    const timer = setInterval(() => {
      if (!document.hidden) poll();
    }, METRICS_REFRESH_INTERVAL);
    const onVisibility = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      controller?.abort();
    };
  }, [connId, request, authMessage]);

  return status;
}
