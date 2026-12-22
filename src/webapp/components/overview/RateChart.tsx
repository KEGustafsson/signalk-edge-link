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

interface Props {
  history: History;
  direction: "out" | "in";
}

/** Data rate over the last minutes. Pointer or arrow keys read single points. */
export function RateChart({ history, direction }: Props) {
  const [active, setActive] = useState<number | null>(null);
  const rates = history.map((h) => (direction === "out" ? h.rateOut : h.rateIn));
  if (rates.length < 2) {
    return <p className="chart-empty">The chart appears after a few seconds.</p>;
  }

  const top = niceCeiling(Math.max(...rates));
  const last = history.length - 1;
  const x = (i: number) => (i / last) * WIDTH;
  const y = (rate: number) => HEIGHT - (rate / top) * HEIGHT;
  const line = rates.map((rate, i) => `${x(i)},${y(rate)}`).join(" ");
  const secondsAgo = (i: number) => {
    const end = history[last].timestamp;
    const at = history[i].timestamp;
    return end !== undefined && at !== undefined ? Math.round((end - at) / 1000) : (last - i) * 5;
  };

  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    const ratio = (event.clientX - box.left) / box.width;
    setActive(Math.max(0, Math.min(last, Math.round(ratio * last))));
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    setActive((i) => Math.max(0, Math.min(last, (i ?? last) + step)));
  };

  const shown = active !== null && active <= last ? active : null;
  const verb = direction === "out" ? "Sent" : "Received";
  return (
    <figure className="rate-chart">
      <figcaption>
        {verb} per second, last {secondsAgo(0)} seconds
      </figcaption>
      <div
        className="rate-chart-plot"
        role="slider"
        tabIndex={0}
        aria-label={`${verb} per second`}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={shown ?? last}
        aria-valuetext={`${formatBytes(rates[shown ?? last])} per second, ${agoText(secondsAgo(shown ?? last))}`}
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
            <span className="chart-crosshair" style={{ left: `${(shown / last) * 100}%` }} />
            <span
              className="chart-dot"
              style={{
                left: `${(shown / last) * 100}%`,
                top: `${100 - (rates[shown] / top) * 100}%`
              }}
            />
            <span
              className="chart-tooltip"
              data-side={shown > last / 2 ? "left" : "right"}
              style={{ left: `${(shown / last) * 100}%` }}
            >
              <strong>{formatBytes(rates[shown])}/s</strong> {agoText(secondsAgo(shown))}
            </span>
          </>
        )}
      </div>
      <div className="chart-range" aria-hidden="true">
        <span>{agoText(secondsAgo(0))}</span>
        <span>now</span>
      </div>
    </figure>
  );
}
