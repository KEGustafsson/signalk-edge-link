import React from "react";
import { MetricsData } from "../../types";
import { humanizePath } from "../../utils";

const SHOWN = 6;

/** The values that use most data, with a bar for their share of the whole. */
export function TopPaths({ metrics }: { metrics: MetricsData }) {
  const paths = metrics.pathStats ?? [];
  if (paths.length === 0) return null;
  const isSender = metrics.mode === "client";
  const widest = Math.max(...paths.slice(0, SHOWN).map((p) => p.percentage), 1);
  return (
    <section className="panel">
      <h3>What uses the most data</h3>
      <ul className="path-bars">
        {paths.slice(0, SHOWN).map((p) => (
          <li key={p.path}>
            <span className="path-bars-name" title={p.path}>
              {humanizePath(p.path)}
            </span>
            <span className="path-bars-track">
              <span
                className="path-bars-fill"
                style={{ width: `${Math.max((p.percentage / widest) * 100, 1)}%` }}
              />
            </span>
            <span className="path-bars-value">{p.percentage}%</span>
          </li>
        ))}
      </ul>
      {paths.length > SHOWN && (
        <p className="panel-note">
          {isSender ? "Sending" : "Receiving"} {paths.length} different values in total.
        </p>
      )}
    </section>
  );
}
