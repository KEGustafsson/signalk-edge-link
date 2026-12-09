/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ClientDashboard } from "../../../src/webapp/components/ClientDashboard";

jest.mock("../../../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  getTokenHelpText: () => "",
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid."
}));

const { apiFetch } = require("../../../src/webapp/utils/apiFetch");

function jsonResponse(status: number, body: unknown) {
  const res = {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
    clone: () => res
  };
  return res;
}

function renderDashboard(onNotify = jest.fn()) {
  render(
    <ClientDashboard
      connId="c1"
      metrics={null}
      pluginConfig={null}
      pluginSchema={null}
      activeConnectionIndex={0}
      onNotify={onNotify}
      onPluginConfigSaved={jest.fn()}
    />
  );
  return onNotify;
}

const SAVE_LABELS = ["Save Delta Timer", "Save Subscription", "Save Sentence Filter"];

describe("ClientDashboard config file loading", () => {
  beforeEach(() => jest.clearAllMocks());

  test("a failed GET shows the error and keeps Save disabled", async () => {
    (apiFetch as jest.Mock).mockImplementation(() =>
      Promise.resolve(jsonResponse(429, { error: "Too many requests" }))
    );
    const onNotify = renderDashboard();

    await waitFor(() =>
      expect(screen.getByText(/Could not load delta_timer\.json: Too many requests/)).toBeVisible()
    );
    expect(screen.getByText(/Could not load subscription\.json/)).toBeVisible();
    expect(screen.getByText(/Could not load sentence_filter\.json/)).toBeVisible();
    for (const label of SAVE_LABELS) {
      const button = screen.getByText(label) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(
      (apiFetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "POST")
    ).toHaveLength(0);
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining("Error loading configurations"),
      "error"
    );
  });

  test("an empty {} file is flagged and Save stays available", async () => {
    (apiFetch as jest.Mock).mockImplementation(() => Promise.resolve(jsonResponse(200, {})));
    renderDashboard();

    await waitFor(() =>
      expect(screen.getByText(/delta_timer\.json is missing, empty or invalid/)).toBeVisible()
    );
    expect((screen.getByText("Save Delta Timer") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Delta Timer (ms):") as HTMLInputElement).value).toBe("1000");
    expect(screen.queryByText(/Delta Timer:\s*ms/)).not.toBeInTheDocument();
  });

  test("Retry loading enables Save once the file loads", async () => {
    let fail = true;
    (apiFetch as jest.Mock).mockImplementation((url: string) => {
      if (fail) return Promise.resolve(jsonResponse(500, { error: "disk error" }));
      if (url.endsWith("delta_timer.json")) {
        return Promise.resolve(jsonResponse(200, { deltaTimer: 2500 }));
      }
      if (url.endsWith("subscription.json")) {
        return Promise.resolve(jsonResponse(200, { context: "*", subscribe: [] }));
      }
      return Promise.resolve(jsonResponse(200, { excludedSentences: [] }));
    });
    renderDashboard();
    await waitFor(() => expect(screen.getAllByText("Retry loading")).toHaveLength(3));

    fail = false;
    fireEvent.click(screen.getAllByText("Retry loading")[0]);

    await waitFor(() =>
      expect((screen.getByLabelText("Delta Timer (ms):") as HTMLInputElement).value).toBe("2500")
    );
    expect((screen.getByText("Save Delta Timer") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Could not load delta_timer\.json/)).not.toBeInTheDocument();
    // Only the retried file reloads; the others keep their own Retry.
    expect(screen.getByText(/Could not load subscription\.json/)).toBeVisible();
    expect(screen.getAllByText("Retry loading")).toHaveLength(2);
  });

  test("retrying one file keeps another card's unsaved edit", async () => {
    let sentenceFails = true;
    (apiFetch as jest.Mock).mockImplementation((url: string) => {
      if (url.endsWith("delta_timer.json")) {
        return Promise.resolve(jsonResponse(200, { deltaTimer: 1000 }));
      }
      if (url.endsWith("subscription.json")) {
        return Promise.resolve(jsonResponse(200, { context: "*", subscribe: [] }));
      }
      return Promise.resolve(
        sentenceFails
          ? jsonResponse(500, { error: "disk error" })
          : jsonResponse(200, { excludedSentences: ["GSV"] })
      );
    });
    renderDashboard();
    const timer = (await screen.findByLabelText("Delta Timer (ms):")) as HTMLInputElement;
    await waitFor(() => expect(timer.value).toBe("1000"));
    await screen.findByText("Retry loading");

    fireEvent.change(timer, { target: { value: "2500" } });
    sentenceFails = false;
    fireEvent.click(screen.getByText("Retry loading"));

    await waitFor(() => expect(screen.queryByText("Retry loading")).not.toBeInTheDocument());
    expect(timer.value).toBe("2500");
    const timerGets = (apiFetch as jest.Mock).mock.calls.filter(([url]: [string]) =>
      url.endsWith("delta_timer.json")
    );
    expect(timerGets).toHaveLength(1);
  });

  test("a subscription.json without context keeps its paths and reads as context *", async () => {
    (apiFetch as jest.Mock).mockImplementation((url: string) => {
      if (url.endsWith("subscription.json")) {
        return Promise.resolve(
          jsonResponse(200, { subscribe: [{ path: "navigation.position", period: 5000 }] })
        );
      }
      if (url.endsWith("delta_timer.json")) {
        return Promise.resolve(jsonResponse(200, { deltaTimer: 1000 }));
      }
      return Promise.resolve(jsonResponse(200, { excludedSentences: [] }));
    });
    renderDashboard();

    expect(await screen.findByDisplayValue("navigation.position")).toBeInTheDocument();
    expect((screen.getByLabelText("Context:") as HTMLInputElement).value).toBe("*");
    expect(screen.queryByText(/subscription\.json is missing, empty or invalid/)).toBeNull();
  });
});

describe("ClientDashboard failover", () => {
  test("a double click sends one failover request and disables the button meanwhile", async () => {
    let releaseFailover: () => void = () => {};
    const posts: string[] = [];
    (apiFetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(url);
        return new Promise((resolve) => {
          releaseFailover = () => resolve(jsonResponse(200, { activeLink: "backup" }));
        });
      }
      if (url.endsWith("/bonding")) {
        return Promise.resolve(
          jsonResponse(200, {
            enabled: true,
            mode: "main-backup",
            activeLink: "primary",
            links: { primary: { status: "active" }, backup: { status: "standby" } }
          })
        );
      }
      return Promise.resolve(jsonResponse(200, {}));
    });
    render(
      <ClientDashboard
        connId="c1"
        metrics={
          {
            mode: "client",
            protocolVersion: 3,
            stats: { deltasSent: 0 },
            status: {},
            uptime: { formatted: "" }
          } as never
        }
        pluginConfig={null}
        pluginSchema={null}
        activeConnectionIndex={0}
        onNotify={jest.fn()}
        onPluginConfigSaved={jest.fn()}
      />
    );
    const button = (await screen.findByText("Force Failover")) as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);

    expect(posts).toHaveLength(1);
    expect((screen.getByText("Failing over…") as HTMLButtonElement).disabled).toBe(true);

    releaseFailover();
    await waitFor(() =>
      expect((screen.getByText("Force Failover") as HTMLButtonElement).disabled).toBe(false)
    );
    expect(posts).toHaveLength(1);
  });
});
