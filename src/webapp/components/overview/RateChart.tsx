import React, { useState } from "react";
import { BandwidthData } from "../../types";
import { formatBytes } from "../../utils";

type History = NonNullable<BandwidthData["history"]>;

const WIDTH = 600;
const HEIGHT = 120;

/**
 * Axis top: the next 1, 2 or 5 times a power of ten at or above `value`, counted
 * in the unit formatBytes shows it in, so the label is a round number.
 */
export function niceCeiling(value: number): number {
  if (!Number.isFinite(value) || value <= 1) return 1;
  const unit = Math.pow(1024, Math.floor(Math.log(value) / Math.log(1024)));
  const inUnit = value / unit;
  const power = Math.pow(10, Math.floor(Math.log10(inUnit)));
  const step = [1, 2, 5].find((s) => inUnit <= s * power) ?? 10;
  return step * power * unit;
}

function agoText(seconds: number): string {
  return seconds <= 0 ? "now" : `${seconds} s ago`;
}

/**
 * A longer gap between two points means that nobody asked for the rate in between, and a negative
 * one that the clock of the server was set back.
 */
const MAX_GAP_MS = 30_000;
/** Server-side spacing of points, for ones without a time. */
const POINT_SPACING_MS = 5000;

interface Point {
  rate: number;
  agoMs: number;
}

/**
 * The latest run of points without a gap. A Basic connection only records its
 * rate while someone looks at it, so an older run can be hours away.
 */
export function latestRun(history: History, direction: "out" | "in"): Point[] {
  const last = history.length - 1;
  const end = history[last]?.timestamp;
  const points = history.map((h, i) => ({
    rate: direction === "out" ? h.rateOut : h.rateIn,
    agoMs:
      end !== undefined && h.timestamp !== undefined
        ? end - h.timestamp
        : (last - i) * POINT_SPACING_MS
  }));
  const isNextTo = (i: number) => {
    const gap = points[i - 1].agoMs - points[i].agoMs;
    return gap >= 0 && gap <= MAX_GAP_MS;
  };
  let first = last;
  while (first > 0 && isNextTo(first)) first--;
  return points.slice(Math.max(0, first));
}

interface Props {
  history: History;
  direction: "out" | "in";
}

/** Data rate over the last minutes. Pointer or arrow keys read single points. */
export function RateChart({ history, direction }: Props) {
  const [active, setActive] = useState<number | null>(null);
  const points = latestRun(history, direction);
  if (points.length < 2) {
    return <p className="chart-empty">The chart appears after a few seconds.</p>;
  }

  const last = points.length - 1;
  const span = points[0].agoMs || 1;
  const top = niceCeiling(Math.max(...points.map((p) => p.rate)));
  /** Position from the left and from the top, 0 to 1. */
  const x = (i: number) => 1 - points[i].agoMs / span;
  const y = (i: number) => 1 - points[i].rate / top;
  const line = points.map((_, i) => `${x(i) * WIDTH},${y(i) * HEIGHT}`).join(" ");
  const ago = (i: number) => agoText(Math.round(points[i].agoMs / 1000));

  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    const at = (event.clientX - box.left) / box.width;
    let nearest = 0;
    points.forEach((_, i) => {
      if (Math.abs(x(i) - at) < Math.abs(x(nearest) - at)) nearest = i;
    });
    setActive(nearest);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    setActive((i) => Math.max(0, Math.min(last, (i ?? last) + step)));
  };

  const shown = active !== null && active <= last ? active : null;
  const read = shown ?? last;
  const verb = direction === "out" ? "Sent" : "Received";
  return (
    <figure className="rate-chart">
      <figcaption>
        {verb} per second, last {Math.round(span / 1000)} seconds
      </figcaption>
      <div
        className="rate-chart-plot"
        role="slider"
        tabIndex={0}
        aria-label={`${verb} per second`}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={read}
        aria-valuetext={`${formatBytes(points[read].rate)} per second, ${ago(read)}`}
        onPointerMove={move}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
        onKeyDown={onKeyDown}
      >
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          <path
            className="chart-grid"
            d={`M0 0H${WIDTH}M0 ${HEIGHT / 2}H${WIDTH}M0 ${HEIGHT}H${WIDTH}`}
          />
          <polygon className="chart-area" points={`0,${HEIGHT} ${line} ${WIDTH},${HEIGHT}`} />
          <polyline className="chart-line" points={line} />
        </svg>
        <span className="chart-tick chart-tick-top">{formatBytes(top)}/s</span>
        <span className="chart-tick chart-tick-bottom">0</span>
        {shown !== null && (
          <>
            <span className="chart-crosshair" style={{ left: `${x(shown) * 100}%` }} />
            <span
              className="chart-dot"
              style={{ left: `${x(shown) * 100}%`, top: `${y(shown) * 100}%` }}
            />
            <span
              className="chart-tooltip"
              data-side={x(shown) > 0.5 ? "left" : "right"}
              style={{ left: `${x(shown) * 100}%` }}
            >
              <strong>{formatBytes(points[shown].rate)}/s</strong> {ago(shown)}
            </span>
          </>
        )}
      </div>
      <div className="chart-range" aria-hidden="true">
        <span>{ago(0)}</span>
        <span>now</span>
      </div>
    </figure>
  );
}
