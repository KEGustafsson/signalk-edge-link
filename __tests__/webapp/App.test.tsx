/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import { App } from "../../src/webapp/App";

jest.mock("../../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  getTokenHelpText: () => "token help text",
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid."
}));

const { apiFetch } = require("../../src/webapp/utils/apiFetch");

function mockOkJson(data: unknown) {
  return { status: 200, ok: true, json: () => Promise.resolve(data) };
}

describe("App", () => {
  beforeEach(() => jest.clearAllMocks());

  test("renders header", async () => {
    (apiFetch as jest.Mock).mockResolvedValue({ status: 200, ok: false });
    render(<App />);
    // App fires async fetches on mount whose resolution updates state after the
    // synchronous render. `findBy*` polls inside act(), absorbing those updates
    // so we don't log "not wrapped in act(...)".
    expect(await screen.findByText("SignalK Edge Link")).toBeInTheDocument();
    expect(await screen.findByText("Configuration and runtime monitoring")).toBeInTheDocument();
  });

  test("renders client dashboard for client connection", async () => {
    (apiFetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes("/connections")) {
        return Promise.resolve(
          mockOkJson([{ id: "c1", name: "My Client", type: "client", readyToSend: true }])
        );
      }
      if (url.includes("/plugin-config")) {
        return Promise.resolve(mockOkJson({ configuration: {} }));
      }
      if (url.includes("/plugin-schema")) {
        return Promise.resolve(mockOkJson({ schema: {} }));
      }
      // config files + metrics
      return Promise.resolve({ status: 200, ok: false });
    });

    render(<App />);
    await waitFor(() => expect(screen.getByText("Configuration")).toBeInTheDocument());
  });

  test("renders tabs when multiple connections exist", async () => {
    (apiFetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes("/connections")) {
        return Promise.resolve(
          mockOkJson([
            { id: "c1", name: "Client", type: "client" },
            { id: "c2", name: "Server", type: "server" }
          ])
        );
      }
      return Promise.resolve({ status: 200, ok: false });
    });

    render(<App />);
    await waitFor(() => expect(screen.getByText("Client")).toBeInTheDocument());
    expect(screen.getByText("Server")).toBeInTheDocument();
  });

  test("a 401 shows a token form; the stored token is used on retry", async () => {
    window.localStorage.clear();
    let authorised = false;
    (apiFetch as jest.Mock).mockImplementation((url: string) => {
      if (!authorised) {
        return Promise.resolve({ status: 401, ok: false, json: () => Promise.resolve({}) });
      }
      if (url.endsWith("/connections")) {
        return Promise.resolve(mockOkJson([{ id: "c1", name: "Boat", type: "client" }]));
      }
      return Promise.resolve({ status: 200, ok: false });
    });

    render(<App />);
    const input = await screen.findByLabelText("Management API token");
    fireEvent.change(input, { target: { value: "op-token" } });
    authorised = true;
    fireEvent.click(screen.getByText("Save token and retry"));

    expect(window.localStorage.getItem("signalkEdgeLinkManagementToken")).toBe("op-token");
    await waitFor(() => expect(screen.getByText("Configuration")).toBeInTheDocument());
    expect(screen.queryByLabelText("Management API token")).not.toBeInTheDocument();
    window.localStorage.clear();
  });

  test("a 403 lockout shows the server's explanation in the token form", async () => {
    window.localStorage.clear();
    const lockout =
      "Management API token required. Configure managementApiToken in plugin settings or set SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN env var.";
    (apiFetch as jest.Mock).mockImplementation(() => {
      const res = {
        status: 403,
        ok: false,
        json: () => Promise.resolve({ error: lockout }),
        clone: () => res
      };
      return Promise.resolve(res);
    });

    render(<App />);
    const form = await screen.findByRole("form", { name: "Management token entry" });
    expect(form).toHaveTextContent(lockout);
  });

  test("a 401 without a server explanation keeps the generic prompt text", async () => {
    window.localStorage.clear();
    (apiFetch as jest.Mock).mockResolvedValue({
      status: 401,
      ok: false,
      json: () => Promise.resolve({})
    });

    render(<App />);
    const form = await screen.findByRole("form", { name: "Management token entry" });
    expect(form).toHaveTextContent("The management API rejected this browser's request (401/403).");
    expect(form).not.toHaveTextContent("required/invalid");
  });

  describe("connection list refresh", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const advance = async (ms: number) => {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    };
    const calls = (re: RegExp) =>
      (apiFetch as jest.Mock).mock.calls.filter(([url]: [string]) => re.test(url)).length;

    test("[] shows a no-connections state with the config editor and keeps polling", async () => {
      let running: unknown[] = [];
      (apiFetch as jest.Mock).mockImplementation((url: string) => {
        if (url.endsWith("/connections")) return Promise.resolve(mockOkJson(running));
        if (url.endsWith("/plugin-config")) {
          return Promise.resolve(mockOkJson({ configuration: { connections: [{ name: "x" }] } }));
        }
        return Promise.resolve({ status: 404, ok: false });
      });

      render(<App />);
      await advance(100);
      expect(screen.getByText("No running connections")).toBeInTheDocument();
      expect(document.getElementById("pluginConfigJson")).not.toBeNull();
      expect(screen.queryByText("Loading connections…")).not.toBeInTheDocument();

      running = [{ id: "c1", name: "Boat", type: "client" }];
      await advance(15000);
      expect(calls(/\/connections$/)).toBeGreaterThanOrEqual(2);
      expect(screen.getByText("Configuration")).toBeInTheDocument();
    });

    test("a renamed connection moves the dashboard to the new id", async () => {
      let renamed = false;
      (apiFetch as jest.Mock).mockImplementation((url: string) => {
        if (url.endsWith("/connections")) {
          return Promise.resolve(
            mockOkJson([{ id: renamed ? "sat-new" : "sat", name: "sat", type: "server" }])
          );
        }
        if (/connections\/sat\/metrics/.test(url)) {
          return Promise.resolve(
            renamed
              ? { status: 404, ok: false }
              : mockOkJson({
                  mode: "server",
                  protocolVersion: 1,
                  stats: { deltasReceived: 7, compressionErrors: 0, encryptionErrors: 0 },
                  status: { readyToSend: true },
                  uptime: { formatted: "0h 1m 0s" }
                })
          );
        }
        return Promise.resolve({ status: 404, ok: false });
      });

      render(<App />);
      await advance(100);
      renamed = true;
      await advance(15000);
      await advance(100);

      expect(calls(/connections\/sat-new\/metrics/)).toBeGreaterThanOrEqual(1);
      const deadPolls = calls(/connections\/sat\/metrics/);
      await advance(30000);
      expect(calls(/connections\/sat\/metrics/)).toBe(deadPolls);
    });
  });
});
