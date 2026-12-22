import React, { useEffect, useRef, useState } from "react";
import { MetricsPollStatus } from "../hooks/useMetricsPolling";
import { formatTimestampAge } from "../utils";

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
          {status.lastError.message} ({formatTimestampAge(status.lastError.at)}).
          {hasData ? " What you see below is from the last successful update." : ""}
        </div>
      )}
      {/* Always mounted: a live region only announces changes to a region
          that already exists. Routine polls keep the text unchanged. */}
      <p className="data-age" role="status">
        {recovered ? "Updates work again. " : ""}
        {hasData && updatedAt !== null ? `Updated ${formatTimestampAge(updatedAt)}` : ""}
      </p>
    </>
  );
}
