/**
 * @jest-environment jsdom
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConnectionView } from "../../../src/webapp/components/ConnectionView";
import { LinkTab } from "../../../src/webapp/hooks/useRoute";
import type { HealthCheck, LinkHealth } from "../../../src/shared/link-health";
import type { ConnectionInfo } from "../../../src/webapp/types";

jest.mock("../../../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  getTokenHelpText: () => "",
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid."
}));

const { apiFetch } = require("../../../src/webapp/utils/apiFetch");

function json(body: unknown, status = 200) {
  const res = {
    status,
    ok: status < 300,
    json: () => Promise.resolve(body),
    clone: () => res
  };
  return res;
}

function health(contact: HealthCheck["state"]): LinkHealth {
  const ok = contact === "pass";
  return {
    level: ok ? "ok" : "down",
    headline: ok ? "Sending data" : "No answer",
    checks: [{ id: "contact", label: "The other end answers", state: contact }],
    findings: ok
      ? []
      : [{ code: "no-reply", severity: "down", title: "No answer", detail: "d", steps: [] }]
  };
}

function metricsBody(over: Record<string, unknown> = {}) {
  return {
    mode: "client",
    protocolVersion: 3,
    stats: { deltasSent: 5 },
    status: { readyToSend: true },
    uptime: { formatted: "1h", milliseconds: 3_600_000 },
    bandwidth: {
      bytesOut: 1000,
      packetsOut: 5,
      packetsIn: 0,
      rateOutFormatted: "7 KB/s",
      rateInFormatted: "0 B/s",
      compressionRatio: 50,
      history: []
    },
    health: health("pass"),
    ...over
  };
}

const sender: ConnectionInfo = {
  id: "c1",
  name: "Boat",
  type: "client",
  port: 4446,
  address: "shore",
  protocolVersion: 3
};

// One function for every render, as App passes it: a new one per render would
// reload the settings and drop the edits in them.
const noNotify = jest.fn();

function Harness({
  connection = sender,
  initialTab = "overview",
  onNotify = noNotify,
  onLeave = jest.fn(),
  missing = false
}: {
  connection?: ConnectionInfo;
  initialTab?: LinkTab;
  onNotify?: jest.Mock;
  onLeave?: jest.Mock;
  missing?: boolean;
}) {
  const [tab, setTab] = React.useState<LinkTab>(initialTab);
  return (
    <ConnectionView
      connection={connection}
      connectionIndex={0}
      hasSiblings={false}
      onLeave={onLeave}
      missing={missing}
      tab={tab}
      onTab={setTab}
      onNotify={onNotify}
      onMetricsUnavailable={jest.fn()}
      pluginConfig={null}
      pluginSchema={null}
      onPluginConfigSaved={jest.fn()}
    />
  );
}

type Handler = (url: string, init?: RequestInit) => unknown;
const serve = (handler: Handler) =>
  (apiFetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) =>
    Promise.resolve(handler(url, init))
  );

const requests = (part: string) =>
  (apiFetch as jest.Mock).mock.calls.filter(([url]: [string]) => url.includes(part)).length;

beforeEach(() => jest.clearAllMocks());

/** Run `action` and let the requests it starts finish, so none reach the next test. */
const settle = (action: () => void) =>
  act(() => {
    action();
    return Promise.resolve();
  });
const click = (element: HTMLElement) => settle(() => fireEvent.click(element));

test("figures show for a link in contact", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody()) : json({})));
  render(<Harness />);
  expect(await screen.findByText("7 KB/s")).toBeInTheDocument();
  expect(screen.getByText("Sending data")).toBeInTheDocument();
});

test("a link without an answer hides its rate, which would read as delivered data", async () => {
  serve((url) =>
    url.endsWith("/metrics") ? json(metricsBody({ health: health("fail") })) : json({})
  );
  render(<Harness />);
  expect(await screen.findByText("No answer")).toBeInTheDocument();
  expect(screen.queryByText("7 KB/s")).not.toBeInTheDocument();
});

test("the list's verdict shows until the first figures arrive", async () => {
  serve(() => json({ error: "x" }, 503));
  render(<Harness connection={{ ...sender, health: health("pass") }} />);
  // The poll failed, so the verdict is the last known one, not the current one.
  expect(await screen.findByText("Last known: Sending data")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Metrics unavailable (HTTP 503)");
});

test("only the Details tab asks for the monitoring figures", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody()) : json({})));
  render(<Harness />);
  await screen.findByText("7 KB/s");
  expect(requests("/monitoring/")).toBe(0);
  expect(requests("/congestion")).toBe(0);

  await click(screen.getByRole("tab", { name: "Details" }));
  await waitFor(() => expect(requests("/monitoring/")).toBe(3));
  expect(requests("/congestion")).toBe(1);
  expect(await screen.findByText("Performance Metrics")).toBeInTheDocument();
});

test("unsaved settings survive a look at another tab", async () => {
  serve((url) => {
    if (url.endsWith("/metrics")) return json(metricsBody());
    if (url.endsWith("delta_timer.json")) return json({ deltaTimer: 1500 });
    if (url.endsWith("subscription.json")) return json({ context: "*", subscribe: [] });
    if (url.endsWith("sentence_filter.json")) return json({ excludedSentences: [] });
    return json({});
  });
  render(<Harness initialTab="send" />);
  const field = await screen.findByLabelText("Delta Timer (ms):");
  await waitFor(() => expect(field).toHaveValue(1500));
  fireEvent.change(field, { target: { value: "2500" } });

  await click(screen.getByRole("tab", { name: "Overview" }));
  expect(field).not.toBeVisible();
  await click(screen.getByRole("tab", { name: "What to send" }));
  expect(screen.getByLabelText("Delta Timer (ms):")).toHaveValue(2500);
});

test("unsaved JSON survives a look at another tab and folding the editor", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody()) : json({})));
  render(<Harness initialTab="details" />);
  await screen.findByText("Performance Metrics");
  const disclosure = screen.getByText(/^Edit the whole plugin configuration/).closest("details")!;
  const toggle = (open: boolean) =>
    settle(() => {
      disclosure.open = open;
      fireEvent(disclosure, new Event("toggle"));
    });
  await toggle(true);
  const editor = screen.getByLabelText("Plugin Config JSON");
  fireEvent.change(editor, { target: { value: '{"draft": 1}' } });
  await click(screen.getByRole("tab", { name: "Overview" }));
  await click(screen.getByRole("tab", { name: "Details" }));
  await toggle(false);
  await toggle(true);
  expect(screen.getByLabelText("Plugin Config JSON")).toHaveValue('{"draft": 1}');
});

test("a hidden Details tab asks for nothing", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody()) : json({})));
  jest.useFakeTimers();
  render(<Harness initialTab="details" />);
  await act(() => jest.advanceTimersByTimeAsync(100));
  expect(requests("/monitoring/")).toBe(3);
  await click(screen.getByRole("tab", { name: "Overview" }));
  await act(() => jest.advanceTimersByTimeAsync(30000));
  expect(requests("/monitoring/")).toBe(3);
  jest.useRealTimers();
});

test("a receiver has nothing to send, and an old link to that tab opens the overview", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody({ mode: "server" })) : json({})));
  render(<Harness connection={{ ...sender, type: "server" }} initialTab="send" />);
  await screen.findByText("0 B/s");
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Details"]);
  expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  expect(requests("/config/")).toBe(0);
  expect(requests("/bonding")).toBe(0);
});

test("only a plain click leaves the page; one that opens the list elsewhere does not", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody()) : json({})));
  const onLeave = jest.fn();
  render(<Harness missing onLeave={onLeave} />);
  const link = screen.getByRole("link", { name: "all connections" });
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
    await settle(() => fireEvent.click(link, modifier));
  }
  expect(onLeave).not.toHaveBeenCalled();
  await click(link);
  expect(onLeave).toHaveBeenCalledTimes(1);
});

test("arrow keys move between tabs", async () => {
  serve((url) => (url.endsWith("/metrics") ? json(metricsBody()) : json({})));
  render(<Harness />);
  await screen.findByText("7 KB/s");
  await settle(() =>
    fireEvent.keyDown(screen.getByRole("tab", { name: "Overview" }), { key: "ArrowLeft" })
  );
  const details = screen.getByRole("tab", { name: "Details" });
  expect(details).toHaveAttribute("aria-selected", "true");
  expect(details).toHaveFocus();
});

test("changing tabs during a switch of links does not allow a second one", async () => {
  let posts = 0;
  serve((url, init) => {
    if (init?.method === "POST") {
      posts++;
      return new Promise(() => {});
    }
    if (url.endsWith("/bonding")) {
      return json({ enabled: true, mode: "main-backup", activeLink: "primary", links: {} });
    }
    return url.endsWith("/metrics") ? json(metricsBody()) : json({});
  });
  render(<Harness />);
  await click(await screen.findByText("Force Failover"));
  await click(screen.getByRole("tab", { name: "Details" }));
  await click(screen.getByRole("tab", { name: "Overview" }));
  const button = screen.getByText("Failing over…");
  expect(button).toBeDisabled();
  await click(button);
  expect(posts).toBe(1);
});

describe("bonding failover", () => {
  const bonding = (activeLink: string) => ({
    enabled: true,
    mode: "main-backup",
    activeLink,
    links: { primary: { status: "active" }, backup: { status: "standby" } }
  });

  test("a double click sends one request; the card then shows the new link", async () => {
    let release: () => void = () => {};
    let active = "primary";
    const posts: string[] = [];
    serve((url, init) => {
      if (init?.method === "POST") {
        posts.push(url);
        return new Promise((resolve) => {
          release = () => {
            active = "backup";
            resolve(json({ activeLink: "backup" }));
          };
        });
      }
      if (url.endsWith("/bonding")) return json(bonding(active));
      return url.endsWith("/metrics") ? json(metricsBody()) : json({});
    });
    const onNotify = jest.fn();
    render(<Harness onNotify={onNotify} />);

    const button = await screen.findByText("Force Failover");
    await settle(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(posts).toHaveLength(1);
    expect(screen.getByText("Failing over…")).toBeDisabled();

    await settle(release);
    await waitFor(() => expect(screen.getByText("Force Failover")).toBeEnabled());
    expect(screen.getByText("Active Link").parentElement).toHaveTextContent("backup");
    expect(onNotify).toHaveBeenCalledWith("Switched. Now using the backup link.", "success");
    expect(posts).toHaveLength(1);
  });

  test("a refused failover says why", async () => {
    serve((url, init) => {
      if (init?.method === "POST") return json({ error: "Backup link is down" }, 409);
      if (url.endsWith("/bonding")) return json(bonding("primary"));
      return url.endsWith("/metrics") ? json(metricsBody()) : json({});
    });
    const onNotify = jest.fn();
    render(<Harness onNotify={onNotify} />);
    await click(await screen.findByText("Force Failover"));
    await waitFor(() =>
      expect(onNotify).toHaveBeenCalledWith("Could not switch links: Backup link is down", "error")
    );
  });
});

test("the report for support carries the figures but not the path descriptions", async () => {
  serve((url) =>
    url.endsWith("/metrics") ? json(metricsBody({ pathCategories: { navigation: {} } })) : json({})
  );
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(<Harness initialTab="details" />);
  await screen.findByText("Performance Metrics");
  await click(screen.getByText("Copy report for support"));
  await waitFor(() => expect(writeText).toHaveBeenCalled());
  const report = JSON.parse(writeText.mock.calls[0][0]);
  expect(report.connection.id).toBe("c1");
  expect(report.metrics.stats.deltasSent).toBe(5);
  expect(report.metrics).not.toHaveProperty("pathCategories");
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
});
