/**
 * @jest-environment jsdom
 */
import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  dailyBytes,
  ESTIMATE_MIN_UPTIME_MS,
  KeyFigures
} from "../../../src/webapp/components/overview/KeyFigures";
import {
  latestRun,
  niceCeiling,
  RateChart
} from "../../../src/webapp/components/overview/RateChart";
import { TopPaths } from "../../../src/webapp/components/overview/TopPaths";
import { Peers } from "../../../src/webapp/components/overview/Peers";
import type { MetricsData } from "../../../src/webapp/types";

const MB = 1024 * 1024;

function metrics(over: Record<string, unknown> = {}): MetricsData {
  return {
    mode: "client",
    protocolVersion: 3,
    stats: {},
    status: { readyToSend: true },
    uptime: { formatted: "", milliseconds: 3_600_000 },
    bandwidth: {
      bytesOut: 10 * MB,
      bytesIn: 0,
      packetsOut: 100,
      packetsIn: 0,
      rateOutFormatted: "3 KB/s",
      rateInFormatted: "0 B/s",
      compressionRatio: 70
    },
    networkQuality: { rtt: 42.4, packetLoss: 0 },
    ...over
  } as unknown as MetricsData;
}

const figure = (label: string) =>
  screen.getByText(label).parentElement?.querySelector("dd")?.textContent;

describe("KeyFigures", () => {
  test("estimates a day from the average since the start", () => {
    render(<KeyFigures metrics={metrics()} />);
    expect(figure("Sending")).toBe("3 KB/sAbout 240 MB a day on average");
    expect(figure("Delay, there and back")).toBe("42 msVery quick");
    expect(figure("Lost packets")).toBe("0%Everything gets through");
    expect(figure("Saved by compression")).toBe("70%Less data than the original");
  });

  test("gives no estimate while the start-up burst dominates", () => {
    expect(dailyBytes(MB, ESTIMATE_MIN_UPTIME_MS - 1)).toBeNull();
    expect(dailyBytes(MB, undefined)).toBeNull();
    render(<KeyFigures metrics={metrics({ uptime: { formatted: "", milliseconds: 1000 } })} />);
    expect(figure("Sending")).toBe("3 KB/s10 MB since the start");
  });

  test("an unmeasured figure is a dash, never a zero", () => {
    render(<KeyFigures metrics={metrics({ networkQuality: {} })} />);
    expect(figure("Delay, there and back")).toBe("–No measurement yet");
    expect(figure("Lost packets")).toBe("–No measurement yet");
  });

  test("with several senders the figures of one of them are not shown for all", () => {
    const peers = [
      { name: "a", lastSeenMs: 1 },
      { name: "b", lastSeenMs: 1 }
    ];
    render(<KeyFigures metrics={metrics({ mode: "server", peers })} />);
    expect(figure("Delay, there and back")).toBe("–Listed for each sender below");
    expect(figure("Lost packets")).toBe("–Listed for each sender below");
  });

  test("Basic mode says where the figures would come from", () => {
    render(<KeyFigures metrics={metrics({ protocolVersion: 1 })} />);
    expect(figure("Lost packets")).toBe("–Only measured in Advanced mode");
  });

  test.each([
    [0.4, "< 1 msVery quick"],
    [250, "250 msNormal for a mobile network"],
    [650, "650 msNormal for a satellite link"],
    [2100, "2100 msSlow: updates arrive late"]
  ])("a delay of %d ms", (rtt, text) => {
    render(<KeyFigures metrics={metrics({ networkQuality: { rtt, packetLoss: 0.034 } })} />);
    expect(figure("Delay, there and back")).toBe(text);
    expect(figure("Lost packets")).toBe("3.4%Lost packets are sent again");
  });
});

describe("RateChart", () => {
  const history = [1000, 2048, 4096].map((rateOut, i) => ({
    rateOut,
    rateIn: 0,
    timestamp: 1_800_000_000_000 + i * 5000
  }));

  test("needs two points", () => {
    render(<RateChart history={history.slice(0, 1)} direction="out" />);
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  });

  test("names the period and labels the axis with round numbers", () => {
    render(<RateChart history={history} direction="out" />);
    expect(screen.getByText("Sent per second, last 10 seconds")).toBeInTheDocument();
    expect(screen.getByText("5 KB/s")).toBeInTheDocument();
  });

  test("arrow keys read single points", () => {
    render(<RateChart history={history} direction="out" />);
    const plot = screen.getByRole("slider");
    expect(plot).toHaveAttribute("aria-valuetext", "4 KB per second, now");
    fireEvent.keyDown(plot, { key: "ArrowLeft" });
    expect(plot).toHaveAttribute("aria-valuetext", "2 KB per second, 5 s ago");
    fireEvent.keyDown(plot, { key: "ArrowLeft" });
    fireEvent.keyDown(plot, { key: "ArrowLeft" });
    expect(plot).toHaveAttribute("aria-valuetext", "1000 B per second, 10 s ago");
    fireEvent.blur(plot);
    expect(plot).toHaveAttribute("aria-valuetext", "4 KB per second, now");
  });

  test("points without timestamps are taken as 5 s apart", () => {
    const bare = history.map(({ rateOut, rateIn }) => ({ rateOut, rateIn }));
    render(<RateChart history={bare} direction="out" />);
    expect(screen.getByText("Sent per second, last 10 seconds")).toBeInTheDocument();
  });

  test("points from before a gap are left out", () => {
    const old = history.map((h) => ({ ...h, timestamp: h.timestamp - 8 * 3_600_000 }));
    expect(latestRun([...old, ...history], "out")).toEqual([
      { rate: 1000, agoMs: 10_000 },
      { rate: 2048, agoMs: 5000 },
      { rate: 4096, agoMs: 0 }
    ]);
    expect(latestRun([], "out")).toEqual([]);
  });

  test("points from before the clock was set back are left out", () => {
    const old = history.map((h) => ({ ...h, timestamp: h.timestamp + 3_600_000 }));
    render(<RateChart history={[...old, ...history]} direction="out" />);
    expect(screen.getByText("Sent per second, last 10 seconds")).toBeInTheDocument();
  });

  test("points are placed by time, not by count", () => {
    const uneven = [0, 5000, 20_000].map((offset) => ({
      rateOut: 1024,
      rateIn: 0,
      timestamp: 1_800_000_000_000 + offset
    }));
    const { container } = render(<RateChart history={uneven} direction="out" />);
    const line = container.querySelector(".chart-line")?.getAttribute("points");
    expect(line?.split(" ").map((point) => point.split(",")[0])).toEqual(["0", "150", "600"]);
  });

  test.each([
    [0, 1],
    [3, 5],
    [700, 1000],
    [1024, 1024],
    [3500, 5 * 1024],
    [150 * 1024, 200 * 1024]
  ])("niceCeiling(%d)", (value, expected) => {
    expect(niceCeiling(value)).toBe(expected);
  });
});

test("TopPaths names values in words and says where the rest is", () => {
  const pathStats = Array.from({ length: 9 }, (_, i) => ({
    path: i === 0 ? "environment.wind.speedTrue" : `navigation.value${i}`,
    updatesPerMinute: 1,
    bytesFormatted: "1 KB",
    percentage: 20 - i
  }));
  render(<TopPaths metrics={metrics({ pathStats })} />);
  expect(screen.getByText("Wind speed true")).toHaveAttribute(
    "title",
    "environment.wind.speedTrue"
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(6);
  expect(screen.getByText("The Details tab lists more of them.")).toBeInTheDocument();
});

test("Peers lists who is in contact first, then who went quiet, without old figures", () => {
  render(
    <Peers
      peers={[
        { name: "borealis", lastSeenMs: 3 * 3_600_000, rtt: 40, packetLoss: 0.5 },
        { name: null, lastSeenMs: 20_000 },
        { name: "aurora", lastSeenMs: 900, rtt: 612.3, packetLoss: 0.02 }
      ]}
    />
  );
  expect(screen.getByRole("heading")).toHaveTextContent("2 senders in contact");
  const rows = screen.getAllByRole("row").slice(1);
  const cells = (row: HTMLElement) =>
    within(row)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
  expect(cells(rows[0])).toEqual(["aurora", "now", "612 ms", "2.0%"]);
  expect(cells(rows[1])).toEqual(["Unnamed sender", "20 s ago", "–", "–"]);
  expect(cells(rows[2])).toEqual(["borealis", "3 h ago", "–", "–"]);
  expect(rows[2]).toHaveAttribute("data-quiet", "true");
});
