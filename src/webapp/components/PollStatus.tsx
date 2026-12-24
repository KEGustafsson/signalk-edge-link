import React, { useEffect, useRef, useState } from "react";
import { MetricsPollStatus } from "../hooks/useMetricsPolling";
import { formatTimestampAge } from "../utils";

const AGE_REFRESH_MS = 5000;

/** Counts on its own: between polls, and when they stop, nothing else renders. */
function Age({ since }: { since: number }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((tick) => tick + 1), AGE_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  return <>Updated {formatTimestampAge(since)}</>;
}

/** Says how old the figures on the page are, and why when they stop updating. */
export function PollStatus({ status, hasData }: { status: MetricsPollStatus; hasData: boolean }) {
  const failing = status.lastError !== null;
  const { updatedAt } = status;
  // The poll that cleared an error. Removing the alert announces nothing, so
  // the status region below says so until the next successful poll.
  const hadError = useRef(false);
  const [recoveredAt, setRecoveredAt] = useState<number | null>(null);
  useEffect(() => {
    if (failing) {
      hadError.current = true;
    } else if (hadError.current) {
      hadError.current = false;
      setRecoveredAt(updatedAt);
    }
  }, [failing, updatedAt]);

  const recovered = !failing && recoveredAt !== null && recoveredAt === updatedAt;
  return (
    <>
      {status.lastError && (
        <div className="notice" data-level="attention" role="alert">
          <strong>This page cannot get new figures from the Signal K server.</strong>{" "}
          {status.lastError.message}.
          {hasData ? " What you see below is from the last successful update." : ""}
        </div>
      )}
      {/* Always mounted: a live region only announces changes to a region that
          already exists. The age stays out of it, or it would be read aloud
          every time it changes. */}
      <span className="visually-hidden" role="status">
        {recovered ? "Updates work again." : ""}
      </span>
      <p className="data-age">{hasData && updatedAt !== null && <Age since={updatedAt} />}</p>
    </>
  );
}
