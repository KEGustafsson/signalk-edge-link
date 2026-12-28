/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { TextDecoder, TextEncoder } from "util";
import { App } from "../../src/webapp/App";

// Browsers have them, jsdom does not.
Object.assign(global, { TextDecoder, TextEncoder });

jest.mock("../../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  getTokenHelpText: () => "token help text",
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid."
}));

const { apiFetch } = require("../../src/webapp/utils/apiFetch");

function mockOkJson(data: unknown) {
  return { status: 200, ok: true, json: () => Promise.resolve(data) };
}

function connection(id: string, level: "ok" | "down") {
  return {
    id,
    name: id,
    type: "client",
    port: 4446,
    address: "shore",
    protocolVersion: 3,
    health: {
      level,
      headline: `${id} headline`,
      checks: [{ id: "running", label: "Running on this server", state: "pass" }],
      findings:
        level === "ok"
          ? []
          : [{ code: "x", severity: level, title: `${id} title`, detail: "d", steps: [] }]
    }
  };
}

function mockConnections(connections: unknown[]) {
  (apiFetch as jest.Mock).mockImplementation((url: string) =>
    Promise.resolve(
      url.endsWith("/connections") ? mockOkJson(connections) : { status: 200, ok: false }
    )
  );
}

function openHash(hash: string) {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

describe("App", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.location.hash = "";
  });

  test("the only connection opens directly, without a list", async () => {
    mockConnections([connection("c1", "ok")]);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "c1" })).toBeInTheDocument();
    expect(await screen.findByText(/c1 headline/)).toBeInTheDocument();
    expect(screen.queryByText("All connections")).not.toBeInTheDocument();
  });

  test("several connections start on the list; a link opens one, and back returns", async () => {
    mockConnections([connection("c1", "ok"), connection("c2", "down")]);
    render(<App />);
    expect(await screen.findByText("1 of 2 connections needs your attention")).toBeInTheDocument();

    openHash("#/connections/c2");
    expect(await screen.findByRole("heading", { name: "c2" })).toBeInTheDocument();
    expect(screen.getByText("All connections")).toHaveAttribute("href", "#/");

    openHash("#/");
    expect(await screen.findByText("1 of 2 connections needs your attention")).toBeInTheDocument();
  });

  test("a link to a connection that is gone says so, and never opens another one", async () => {
    openHash("#/connections/removed/details");
    mockConnections([connection("c1", "ok")]);
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "There is no connection with this address any more."
    );
    expect(screen.getByRole("link", { name: /c1/ })).toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  test("following a link moves the focus and the page title to the new page", async () => {
    mockConnections([connection("c1", "ok"), connection("c2", "ok")]);
    render(<App />);
    await screen.findByText("All 2 connections are working");
    expect(document.title).toBe("Edge Link");
    expect(document.body).toHaveFocus();
    openHash("#/connections/c2");
    expect(await screen.findByRole("heading", { name: "c2" })).toHaveFocus();
    expect(document.title).toBe("c2 – Edge Link");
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
    expect(await screen.findByRole("heading", { name: "Boat" })).toBeInTheDocument();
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

    test("[] offers to set up a connection, keeps the JSON editor and keeps polling", async () => {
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
      expect(screen.getByText("No connection is running yet")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Set up a connection" })).toHaveAttribute(
        "href",
        "#/setup"
      );
      expect(document.getElementById("pluginConfigJson")).not.toBeNull();
      expect(screen.queryByText("Loading connections…")).not.toBeInTheDocument();

      running = [{ id: "c1", name: "Boat", type: "client" }];
      await advance(15000);
      expect(calls(/\/connections$/)).toBeGreaterThanOrEqual(2);
      expect(screen.getByRole("heading", { name: "Boat" })).toBeInTheDocument();
    });

    test("the setup has its own page, and afterwards the list is read again", async () => {
      (apiFetch as jest.Mock).mockImplementation((url: string) =>
        Promise.resolve(
          mockOkJson(
            url.endsWith("/connections") ? [connection("c1", "ok")] : { configuration: {} }
          )
        )
      );
      const own = { secretKey: "k", serverType: "server", udpPort: 4446 };
      const stored = [{ ...connection("c1", "ok"), ...own }];
      global.fetch = jest.fn(() =>
        Promise.resolve(mockOkJson({ enabled: true, configuration: { connections: stored } }))
      ) as never;
      render(<App />);
      await advance(100);
      fireEvent.click(screen.getByRole("link", { name: /^Set up another connection/ }));
      openHash("#/setup");
      await advance(100);
      expect(screen.getByRole("heading", { name: "Set up a connection" })).toHaveFocus();
      // Without a "#", the browser loads the page again.
      expect(screen.getByRole("link", { name: "Back" })).toHaveAttribute("href", "./");
      const codes = screen.getByRole("link", { name: /^Show a pairing code again/ });
      expect(codes).toHaveAttribute("href", "#/setup/again");
      openHash("#/setup/again");
      await advance(100);
      const button = screen.getByRole("button", { name: /^“c1”, .*UDP port 4446$/ });
      button.focus();
      fireEvent.click(button);
      // The button is gone.
      expect(screen.getByRole("heading", { name: "Pairing code" })).toHaveFocus();
      expect(document.title).toBe("Set up – Edge Link");
      const before = calls(/\/connections$/);
      const link = screen.getByRole("link", { name: "Show the connections" });
      expect(link).toHaveAttribute("href", "./");
      // The button "Back" of the browser does not.
      openHash("#/");
      await advance(100);
      expect(calls(/\/connections$/)).toBe(before + 1);
      expect(screen.getByRole("heading", { name: "c1" })).toBeInTheDocument();
    });

    test("the setup asks for the token before anything is entered", async () => {
      (apiFetch as jest.Mock).mockResolvedValue({ status: 401, ok: false });
      global.fetch = jest.fn(() => Promise.resolve(mockOkJson({}))) as never;
      openHash("#/setup/receive");
      render(<App />);
      await advance(100);
      expect(screen.queryByLabelText("Name of this connection")).not.toBeInTheDocument();
      (apiFetch as jest.Mock).mockResolvedValue(mockOkJson({ configuration: {} }));
      fireEvent.change(screen.getByLabelText("Management API token"), { target: { value: "t" } });
      fireEvent.click(screen.getByRole("button", { name: "Save token and retry" }));
      await advance(100);
      const name = screen.getByLabelText("Name of this connection");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      // Somebody changes the token. What has been entered stays.
      fireEvent.change(name, { target: { value: "Boats" } });
      (apiFetch as jest.Mock).mockResolvedValue({ status: 401, ok: false });
      fireEvent.click(screen.getByRole("button", { name: /^Save and show/ }));
      await advance(100);
      (apiFetch as jest.Mock).mockResolvedValue(mockOkJson({ configuration: {} }));
      fireEvent.change(screen.getByLabelText("Management API token"), { target: { value: "u" } });
      fireEvent.click(screen.getByRole("button", { name: "Save token and retry" }));
      await advance(100);
      expect(name).toBeInTheDocument();
      expect(name).toHaveValue("Boats");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("the JSON editor goes on with the revision of its save", async () => {
      const configuration = { connections: [{ name: "x" }], revision: "1" };
      (apiFetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) =>
        Promise.resolve(
          mockOkJson(
            url.endsWith("/connections")
              ? []
              : init?.method
                ? { success: true, revision: "2" }
                : { configuration }
          )
        )
      );
      render(<App />);
      await advance(100);
      const editor = document.querySelector<HTMLTextAreaElement>("#pluginConfigJson")!;
      // It is not in the text, so an earlier text can be saved again.
      expect(JSON.parse(editor.value)).toEqual({ connections: [{ name: "x" }] });
      fireEvent.click(document.querySelector("#savePluginConfig")!);
      await advance(100);
      expect(JSON.parse(editor.value)).toEqual({ connections: [{ name: "x" }] });
      fireEvent.click(document.querySelector("#savePluginConfig")!);
      await advance(100);
      const saves = (apiFetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);
      expect(saves.map(([, init]) => JSON.parse(init.body).revision)).toEqual(["1", "2"]);
    });

    test("a list that stops refreshing says so and keeps the last known state", async () => {
      let down = false;
      (apiFetch as jest.Mock).mockImplementation((url: string) => {
        if (down) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve(
          url.endsWith("/connections")
            ? mockOkJson([connection("c1", "ok"), connection("c2", "ok")])
            : { status: 404, ok: false }
        );
      });
      render(<App />);
      await advance(100);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      down = true;
      await advance(10000);
      expect(screen.getByRole("alert")).toHaveTextContent("cannot reach the Signal K server");
      expect(screen.getByText("c1")).toBeInTheDocument();

      down = false;
      await advance(10000);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("a connection that vanishes keeps its view and unsaved edits until it is back", async () => {
      let list = [connection("c1", "ok"), connection("c2", "ok")];
      (apiFetch as jest.Mock).mockImplementation((url: string) =>
        Promise.resolve(
          url.endsWith("/connections")
            ? mockOkJson(list)
            : url.endsWith("delta_timer.json")
              ? mockOkJson({ deltaTimer: 1500 })
              : { status: 404, ok: false, json: () => Promise.resolve({}), clone: () => ({}) }
        )
      );
      openHash("#/connections/c2/send");
      render(<App />);
      await advance(100);
      const field = screen.getByLabelText("Delta Timer (ms):");
      expect(field).toHaveValue(1500);
      fireEvent.change(field, { target: { value: "2500" } });

      const everything = list;
      for (const left of [[connection("c1", "ok")], []]) {
        list = left;
        await advance(10000);
        expect(screen.getByText(/does not list this connection at the moment/)).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "c2" })).toBeInTheDocument();
        expect(field).toHaveValue(2500);
      }
      list = everything;
      await advance(10000);
      expect(screen.queryByText(/does not list this connection/)).not.toBeInTheDocument();
      expect(screen.getByLabelText("Delta Timer (ms):")).toHaveValue(2500);
    });

    test("leaving a connection that vanished leads to the setup", async () => {
      let list = [connection("c1", "ok")];
      (apiFetch as jest.Mock).mockImplementation((url: string) =>
        Promise.resolve(
          url.endsWith("/connections") ? mockOkJson(list) : { status: 404, ok: false }
        )
      );
      openHash("#/connections/c1");
      render(<App />);
      await advance(100);
      list = [];
      await advance(10000);
      expect(screen.getByRole("heading", { name: "c1" })).toBeInTheDocument();
      openHash("#/");
      await advance(100);
      expect(screen.getByText("No connection is running yet")).toBeInTheDocument();
    });

    test("the only connection, shown without an address of its own, can be left too", async () => {
      let list = [connection("c1", "ok")];
      (apiFetch as jest.Mock).mockImplementation((url: string) =>
        Promise.resolve(
          url.endsWith("/connections") ? mockOkJson(list) : { status: 404, ok: false }
        )
      );
      openHash("#/");
      render(<App />);
      await advance(100);
      list = [];
      await advance(10000);
      expect(screen.getByRole("heading", { name: "c1" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("link", { name: "all connections" }));
      await advance(100);
      expect(screen.getByText("No connection is running yet")).toBeInTheDocument();
    });

    test("an empty list that stops refreshing says so too", async () => {
      let down = false;
      (apiFetch as jest.Mock).mockImplementation((url: string) => {
        if (down) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve(
          url.endsWith("/connections") ? mockOkJson([]) : { status: 404, ok: false }
        );
      });
      render(<App />);
      await advance(100);
      down = true;
      await advance(20000);
      expect(screen.getByRole("alert")).toHaveTextContent("cannot reach the Signal K server");
      expect(screen.getByText("No connection is running yet")).toBeInTheDocument();
    });

    test("a server that never answers is reported, not waited for", async () => {
      let hang = false;
      (apiFetch as jest.Mock).mockImplementation((url: string) => {
        if (hang) return new Promise(() => {});
        return Promise.resolve(
          url.endsWith("/connections")
            ? mockOkJson([connection("c1", "ok"), connection("c2", "ok")])
            : { status: 404, ok: false }
        );
      });
      render(<App />);
      await advance(100);
      hang = true;
      await advance(20000);
      expect(screen.getByRole("alert")).toHaveTextContent("cannot reach the Signal K server");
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
