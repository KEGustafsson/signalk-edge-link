/**
 * @jest-environment jsdom
 */

/* eslint-disable no-undef */

import React from "react";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
// The real RJSF ordering helper. @rjsf/core is mocked below; @rjsf/utils is not,
// so the ui:order contract can still be checked against RJSF's own rule.
import { orderProperties } from "@rjsf/utils";

// ── Module mocks ──────────────────────────────────────────────────────────────

jest.mock("../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid.",
  // As in the real one: the page's own token has priority over the stored one.
  getAuthToken: () =>
    global.__EDGE_LINK_AUTH__?.token ||
    global.localStorage.getItem("signalkEdgeLinkManagementToken") ||
    ""
}));

// Lightweight RJSF mock – keeps tests fast and focused on panel logic,
// not on RJSF form rendering internals.
const mockRjsfForms = [];
jest.mock("@rjsf/core", () => {
  const ReactMock = require("react");
  function MockForm({ children, formData, schema, uiSchema, onChange }) {
    mockRjsfForms.push({ formData, schema, uiSchema, onChange });
    return ReactMock.createElement(
      "div",
      {
        "data-testid": "rjsf-form",
        "data-formdata": JSON.stringify(formData),
        "data-schema": JSON.stringify(schema)
      },
      children
    );
  }
  return { __esModule: true, default: MockForm };
});

jest.mock("@rjsf/validator-ajv8", () => ({
  __esModule: true,
  default: { validate: jest.fn(), isValid: jest.fn(() => true) }
}));

// NOTE: `getDefaultFormState` is deliberately NOT mocked.
//
// It used to be stubbed to a passthrough "so tests don't depend on RJSF's
// default-expansion logic" — but that expansion is exactly what drives the
// progressive-disclosure decision. With the stub, "hides advanced fields by
// default" passed while production did the opposite: RJSF materialized
// a schema default of `true` on every loaded connection,
// which the advanced-detection then read as operator intent. Using the real
// implementation keeps that class of bug visible.

// ── Helpers ───────────────────────────────────────────────────────────────────

import { apiFetch, getAuthToken } from "../src/webapp/utils/apiFetch";
import { comeBack, forgetNotice, reopenSettings } from "../src/webapp/utils/lastSave";
import PluginConfigurationPanel from "../src/webapp/components/PluginConfigurationPanel";

function makeOk(data) {
  return Promise.resolve({
    ok: true,
    status: 200,
    statusText: "OK",
    json: () => Promise.resolve(data)
  });
}

function makeErr(status, errorMsg) {
  return Promise.resolve({
    ok: false,
    status,
    statusText: errorMsg,
    json: () => Promise.resolve({ error: errorMsg })
  });
}

function latestRjsfForm() {
  return mockRjsfForms[mockRjsfForms.length - 1];
}

function currentRjsfFormData() {
  return JSON.parse(screen.getByTestId("rjsf-form").getAttribute("data-formdata") || "{}");
}

const ONE_SERVER = {
  success: true,
  configuration: {
    connections: [
      {
        name: "shore-server",
        serverType: "server",
        udpPort: 4446,
        secretKey: "a".repeat(32),
        protocolVersion: 1
      }
    ],
    managementApiToken: "",
    requireManagementApiToken: false
  }
};

const ONE_CLIENT = {
  success: true,
  configuration: {
    connections: [
      {
        name: "boat-client",
        serverType: "client",
        udpPort: 4446,
        udpAddress: "10.0.0.1",
        secretKey: "a".repeat(32),
        protocolVersion: 3
      }
    ],
    managementApiToken: "",
    requireManagementApiToken: false
  }
};

const TWO_CONNECTIONS = {
  success: true,
  configuration: {
    connections: [
      { name: "srv1", serverType: "server", udpPort: 4446, secretKey: "a".repeat(32) },
      {
        name: "cli1",
        serverType: "client",
        udpPort: 4447,
        secretKey: "b".repeat(32),
        udpAddress: "1.2.3.4",
        testAddress: "8.8.8.8",
        testPort: 80
      }
    ]
  }
};

// Signal K shows its pages by the address. It reads the options of all plugins when it opens the page
// with their settings, and not when the user only chooses another plugin on it.
const SETTINGS = "#/apps/configuration/signalk-edge-link";
const OTHER_PLUGIN = "#/apps/configuration/other-plugin";
let openings;

function SettingsPage({ address }) {
  React.useEffect(() => {
    openings++;
  }, []);
  return address === SETTINGS ? React.createElement(PluginConfigurationPanel) : "Other plugin";
}

function SignalK() {
  const [address, setAddress] = React.useState(window.location.hash);
  React.useEffect(() => {
    const onChange = () => setAddress(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return address.startsWith("#/apps/configuration/")
    ? React.createElement(SettingsPage, { address })
    : "Another page";
}

async function choose(address, text) {
  window.location.hash = address;
  await screen.findByText(text);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("PluginConfigurationPanel", () => {
  /** After a save, Signal K opens its page again, and that says what the save has led to. */
  async function opensAgain(name = "shore-server") {
    await waitFor(() => expect(openings).toBe(2));
    expect(window.location.hash).toBe(SETTINGS);
    expect(await screen.findByText(name)).toBeVisible();
  }

  // The token that the server asks for. Null: for none.
  let serverToken;

  beforeEach(() => {
    // As after a load of the browser page.
    reopenSettings();
    comeBack();
    forgetNotice();
    window.history.replaceState(null, "", SETTINGS);
    openings = 0;
    mockRjsfForms.length = 0;
    serverToken = null;
    apiFetch
      .mockReset()
      .mockImplementation(async (_url, _init, token = getAuthToken()) =>
        [null, token].includes(serverToken) ? makeOk(ONE_SERVER) : makeErr(401, "Unauthorized")
      );
  });

  // ── Loading & error states ─────────────────────────────────────────────────

  test("shows loading state initially", () => {
    apiFetch.mockReturnValueOnce(new Promise(() => {})); // never resolves
    render(React.createElement(SignalK));
    expect(screen.getByText("Loading configuration...")).toBeInTheDocument();
  });

  test("shows error when network call throws", async () => {
    apiFetch.mockRejectedValueOnce(new Error("Network failure"));
    render(React.createElement(SignalK));
    await waitFor(() =>
      expect(screen.getByText(/Error loading configuration/i)).toBeInTheDocument()
    );
    expect(screen.getByText(/Network failure/i)).toBeInTheDocument();
  });

  test("shows error when server returns non-ok response", async () => {
    apiFetch.mockResolvedValueOnce(makeErr(500, "Internal Server Error"));
    render(React.createElement(SignalK));
    await waitFor(() =>
      expect(screen.getByText(/Error loading configuration/i)).toBeInTheDocument()
    );
  });

  test("shows auth error message on 401", async () => {
    apiFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: () => Promise.resolve({})
    });
    render(React.createElement(SignalK));
    await waitFor(() => expect(screen.getByText(/Management token required/i)).toBeInTheDocument());
  });

  // ── Successful load ────────────────────────────────────────────────────────

  test("renders connection name and mode badge after load", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => expect(screen.getByText("shore-server")).toBeInTheDocument());
    expect(screen.getByText("Server")).toBeInTheDocument();
  });

  test("creates a default client connection when config has no connections", async () => {
    apiFetch.mockResolvedValueOnce(makeOk({ success: true, configuration: {} }));
    render(React.createElement(SignalK));
    await waitFor(() => expect(screen.getByText("Client")).toBeInTheDocument());
  });

  test("wraps legacy flat config as a single connection", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          serverType: "server",
          udpPort: 4446,
          secretKey: "a".repeat(32),
          name: "legacy"
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => expect(screen.getByText("legacy")).toBeInTheDocument());
    expect(screen.getByText("Server")).toBeInTheDocument();
  });

  // ── Adding connections ────────────────────────────────────────────────────

  test("+ Add Server creates a server card", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Server"));
    expect(screen.getAllByText("Server").length).toBeGreaterThanOrEqual(2);
  });

  test("+ Add Client creates a client card", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Client"));
    expect(screen.getByText("Client")).toBeInTheDocument();
  });

  // ── Remove connection ─────────────────────────────────────────────────────

  test("Remove button is disabled when only one connection exists", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByText("Remove")).toBeDisabled();
  });

  test("Remove button is enabled when multiple connections exist", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("srv1"));
    screen.getAllByText("Remove").forEach((btn) => expect(btn).toBeEnabled());
  });

  test("clicking Remove deletes that connection", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("srv1"));

    fireEvent.click(screen.getAllByText("Remove")[0]);
    await waitFor(() => expect(screen.queryByText("srv1")).not.toBeInTheDocument());
    expect(screen.getByText("cli1")).toBeInTheDocument();
  });

  // ── Expand / collapse ─────────────────────────────────────────────────────

  test("first card is expanded by default (RJSF form visible)", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByTestId("rjsf-form")).toBeInTheDocument();
  });

  test("RJSF order covers every rendered schema property", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            {
              name: "advanced-server",
              serverType: "server",
              udpPort: 4446,
              secretKey: "a".repeat(32),
              protocolVersion: 3
            }
          ]
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("advanced-server"));

    const form = latestRjsfForm();
    const orderedFields = new Set(form.uiSchema["ui:order"]);
    for (const propertyName of Object.keys(form.schema.properties)) {
      expect(orderedFields.has(propertyName)).toBe(true);
    }
  });

  test("clicking card header collapses then re-expands it", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    // Collapse
    fireEvent.click(screen.getByText("shore-server"));
    await waitFor(() => expect(screen.queryByTestId("rjsf-form")).not.toBeInTheDocument());

    // Expand again
    fireEvent.click(screen.getByText("shore-server"));
    await waitFor(() => expect(screen.getByTestId("rjsf-form")).toBeInTheDocument());
  });

  // ── Dirty banner ──────────────────────────────────────────────────────────

  test("no dirty banner on clean load", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
  });

  test("does not mark dirty when RJSF emits unchanged form data", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      latestRjsfForm().onChange({ formData: currentRjsfFormData() });
    });

    expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
  });

  test("dirty banner appears after adding a connection", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Server"));
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();
  });

  test("dirty banner appears after removing a connection", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("srv1"));

    fireEvent.click(screen.getAllByText("Remove")[0]);
    await waitFor(() => expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument());
  });

  // ── Toolbar connection counter ────────────────────────────────────────────

  test("toolbar shows correct connection count", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByText(/1 connection\b/)).toBeInTheDocument();
    expect(screen.getByText(/1 server\b/)).toBeInTheDocument();
    expect(screen.getByText(/0 clients\b/)).toBeInTheDocument();
  });

  test("toolbar counter updates after adding connections", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Client"));
    expect(screen.getByText(/2 connections\b/)).toBeInTheDocument();
    expect(screen.getByText(/1 client\b/)).toBeInTheDocument();
  });

  // ── Duplicate port warning ────────────────────────────────────────────────

  test("shows duplicate port warning when two servers share the same UDP port", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            { name: "srv1", serverType: "server", udpPort: 4446, secretKey: "a".repeat(32) },
            { name: "srv2", serverType: "server", udpPort: 4446, secretKey: "b".repeat(32) }
          ]
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("srv1"));
    expect(
      screen.getAllByText(/Port 4446 is used by multiple server connections/).length
    ).toBeGreaterThanOrEqual(1);
  });

  test("no duplicate port warning when servers use different ports", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            { name: "srv1", serverType: "server", udpPort: 4446, secretKey: "a".repeat(32) },
            { name: "srv2", serverType: "server", udpPort: 4447, secretKey: "b".repeat(32) }
          ]
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("srv1"));
    expect(screen.queryByText(/is used by multiple server connections/)).not.toBeInTheDocument();
  });

  // ── Save ─────────────────────────────────────────────────────────────────

  test("Save Configuration POSTs connections without _id field", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await opensAgain();
    const [, postCall] = apiFetch.mock.calls;
    expect(postCall[1].method).toBe("POST");
    const body = JSON.parse(postCall[1].body);
    expect(body.connections).toHaveLength(1);
    expect(body.connections[0]).not.toHaveProperty("_id");
    expect(body.connections[0].connectionId).toEqual(expect.any(String));
    expect(body.connections[0].name).toBe("shore-server");
  });

  test("preserves connection identity when switching mode through RJSF", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    const initialFormData = currentRjsfFormData();

    await act(async () => {
      latestRjsfForm().onChange({
        formData: {
          ...initialFormData,
          serverType: "client",
          stretchAsciiKey: true,
          useMsgpack: true,
          usePathDictionary: true,
          protocolVersion: 3
        }
      });
    });

    await waitFor(() => expect(screen.getByText("Client")).toBeInTheDocument());
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText("Save Changes"));
    });

    await opensAgain();
    const body = JSON.parse(apiFetch.mock.calls[1][1].body);
    const saved = body.connections[0];
    expect(saved).not.toHaveProperty("_id");
    expect(saved.connectionId).toBe(initialFormData.connectionId);
    expect(saved.name).toBe("shore-server");
    expect(saved.serverType).toBe("client");
    expect(saved.udpPort).toBe(4446);
    expect(saved.secretKey).toBe("a".repeat(32));
    expect(saved.stretchAsciiKey).toBe(true);
    expect(saved.useMsgpack).toBe(true);
    expect(saved.usePathDictionary).toBe(true);
    expect(saved.protocolVersion).toBe(3);
  });

  test("Save includes managementApiToken in POST body", async () => {
    apiFetch
      .mockResolvedValueOnce(
        makeOk({
          success: true,
          configuration: {
            connections: ONE_SERVER.configuration.connections,
            managementApiToken: "secret-token",
            requireManagementApiToken: true
          }
        })
      )
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await opensAgain();
    const body = JSON.parse(apiFetch.mock.calls[1][1].body);
    expect(body.managementApiToken).toBe("secret-token");
    expect(body.requireManagementApiToken).toBe(true);
  });

  test.each([
    ["true", true],
    ["yes", true],
    ["treu", true],
    ["false", false],
    [undefined, false]
  ])(
    "Save posts requireManagementApiToken %p read as the auth guard reads it (%p)",
    async (stored, expected) => {
      apiFetch
        .mockResolvedValueOnce(
          makeOk({
            success: true,
            configuration: {
              connections: ONE_SERVER.configuration.connections,
              requireManagementApiToken: stored
            }
          })
        )
        .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

      render(React.createElement(SignalK));
      await waitFor(() => screen.getByText("shore-server"));

      await act(async () => {
        fireEvent.click(screen.getByText("Save Configuration"));
      });

      await opensAgain();
      const body = JSON.parse(apiFetch.mock.calls[1][1].body);
      expect(body.requireManagementApiToken).toBe(expected);
    }
  );

  test("shows success message after save", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(
        makeOk({ success: true, message: "Configuration saved. Plugin restarting..." })
      );

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await opensAgain();
    expect(screen.getByText("Configuration saved. Plugin restarting...")).toBeInTheDocument();
  });

  test("after a save, the settings come from the server, and the same card is open", async () => {
    // Another tab has renamed the client meanwhile.
    const [server, client] = TWO_CONNECTIONS.configuration.connections;
    const connections = [server, { ...client, name: "renamed" }];
    apiFetch
      .mockResolvedValueOnce(makeOk(TWO_CONNECTIONS))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }))
      .mockResolvedValueOnce(makeOk({ success: true, configuration: { connections } }));
    render(React.createElement(SignalK));
    fireEvent.click(await screen.findByText("cli1"));
    fireEvent.click(screen.getByText("Save Configuration"));
    expect(await screen.findByText("renamed")).toBeVisible();
    expect(openings).toBe(2);
    expect(screen.getByText("Saved.")).toBeVisible();
    expect(currentRjsfFormData().name).toBe("renamed");

    await choose(OTHER_PLUGIN, "Other plugin");
    await choose(SETTINGS, "shore-server");
    expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
    expect(currentRjsfFormData().name).toBe("shore-server");
  });

  test("after a failed save, the first card is open, because a new one can be gone", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeErr(500, "Disk full"));
    render(React.createElement(SignalK));
    await screen.findByText("shore-server");
    fireEvent.click(screen.getByText("+ Add Client"));
    fireEvent.click(screen.getByText("Save Changes"));
    await screen.findByText("Disk full");
    await choose(OTHER_PLUGIN, "Other plugin");
    window.location.hash = SETTINGS;
    await opensAgain();
    expect(currentRjsfFormData().name).toBe("shore-server");
  });

  /** A save that fails. The settings are read again when they are opened the next time. */
  async function failToSave() {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeErr(500, "Disk full"));
    render(React.createElement(SignalK));
    await screen.findByText("shore-server");
    fireEvent.click(screen.getByText("Save Configuration"));
    await screen.findByText("Disk full");
    await choose(OTHER_PLUGIN, "Other plugin");
  }
  const FAILED = "The last save ended with an error: Disk full";

  test("what a save has led to is told until the settings could be loaded", async () => {
    await failToSave();
    apiFetch
      .mockResolvedValueOnce(makeErr(503, "Starting"))
      .mockResolvedValueOnce(makeErr(503, "Starting"));
    // Also when the user leaves the settings and comes back once more.
    for (let turn = 0; turn < 2; turn++) {
      window.location.hash = SETTINGS;
      await screen.findByText(/Starting/);
      expect(screen.getByText(FAILED)).toHaveClass("skel-alert-error");
      if (turn === 0) {
        await choose(OTHER_PLUGIN, "Other plugin");
      }
    }
    fireEvent.click(screen.getByText("Try again"));
    await screen.findByText("shore-server");
    expect(screen.getByText(FAILED)).toBeVisible();

    await choose(OTHER_PLUGIN, "Other plugin");
    await choose(SETTINGS, "shore-server");
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    expect(openings).toBe(2);
  });

  test("a panel that is closed asks for nothing more, and does not count as told", async () => {
    await failToSave();
    let answer;
    apiFetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    jest.useFakeTimers();
    // The first panel is closed with the page of Signal K, and would go on after 3 seconds.
    await act(async () => {
      window.location.hash = SETTINGS;
      await jest.advanceTimersByTimeAsync(100);
    });
    await act(() => jest.advanceTimersByTimeAsync(3_100));
    jest.useRealTimers();
    expect(openings).toBe(2);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(screen.getByText(FAILED)).toBeVisible();
    expect(screen.getByText("Loading configuration...")).toBeVisible();

    // The second one is closed before it has its settings.
    await choose(OTHER_PLUGIN, "Other plugin");
    await act(async () => answer(makeOk(ONE_SERVER)));
    await choose(SETTINGS, "shore-server");
    expect(screen.getByText(FAILED)).toBeVisible();
  });

  test("a page that cannot load can always try again, and asks for a token only after a 401", async () => {
    apiFetch.mockResolvedValueOnce(makeErr(401, "Unauthorized"));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("Save token and retry"));
    apiFetch.mockResolvedValueOnce(makeErr(503, "Starting"));
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => screen.getByText(/Starting/));
    expect(screen.queryByText("Save token and retry")).not.toBeInTheDocument();
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => expect(screen.getByText("shore-server")).toBeVisible());
  });

  test("says so when a save takes long, and can try again", async () => {
    let answer;
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeErr(500, "Disk full"))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    render(React.createElement(SignalK));
    await screen.findByText("shore-server");
    fireEvent.click(screen.getByText("Save Configuration"));
    await screen.findByText("Disk full");
    fireEvent.click(screen.getByText("Save Configuration"));
    expect(screen.getByText(/^Saving configuration\.\.\. .* do not use a switch/)).toBeVisible();
    await choose(OTHER_PLUGIN, "Other plugin");
    jest.useFakeTimers();
    await act(async () => {
      window.location.hash = SETTINGS;
      await jest.advanceTimersByTimeAsync(5_100);
    });
    jest.useRealTimers();
    expect(
      screen.getByText(/^The last save has not ended yet\..* do not use a switch/)
    ).toBeVisible();
    // The result of the save before that one says nothing about it.
    expect(screen.queryByText(/Disk full/)).not.toBeInTheDocument();
    expect(openings).toBe(1);
    answer(makeOk({ success: true, message: "Saved." }));
    fireEvent.click(screen.getByText("Try again"));
    await opensAgain();
    expect(screen.getByText("Saved.")).toBeVisible();
  });

  test.each([
    ["and the settings are there", makeOk(ONE_SERVER), "shore-server"],
    ["and the settings cannot be read", makeErr(503, "Starting"), /Starting/]
  ])("warns of the switches when Signal K stays on its page %s", async (_name, answer, text) => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }))
      .mockResolvedValueOnce(answer);
    // A later version of Signal K can have other addresses.
    render(React.createElement(PluginConfigurationPanel));
    await screen.findByText("shore-server");
    jest.useFakeTimers();
    fireEvent.click(screen.getByLabelText(/Require Management API Token/));
    fireEvent.click(screen.getByText("Save Changes"));
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Loading configuration...")).toBeVisible();
    await act(() => jest.advanceTimersByTimeAsync(3_000));
    jest.useRealTimers();
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByText("Saved.")).toBeVisible();
    expect(
      screen.getByText(/^Go to another page of Signal K and come back before you use a switch/)
    ).toBeVisible();
    expect(window.location.hash).toBe(SETTINGS);
    expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
  });

  test("shows the settings then also after a save that took long", async () => {
    let answer;
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const first = render(React.createElement(PluginConfigurationPanel));
    await screen.findByText("shore-server");
    fireEvent.click(screen.getByText("Save Configuration"));
    first.unmount();
    jest.useFakeTimers();
    const pass = (time) => act(() => jest.advanceTimersByTimeAsync(time));
    render(React.createElement(PluginConfigurationPanel));
    await pass(5_100);
    expect(screen.getByText(/^The last save has not ended yet/)).toBeVisible();
    answer(makeOk({ success: true, message: "Saved." }));
    await pass(0);
    fireEvent.click(screen.getByText("Try again"));
    await pass(3_100);
    jest.useRealTimers();
    expect(screen.getByText("Saved.")).toBeVisible();
    expect(screen.getByText("shore-server")).toBeVisible();
    expect(screen.queryByText(/^The last save has not ended yet/)).not.toBeInTheDocument();
  });

  test("scrolls to what it says about a save, every time", async () => {
    const scrolled = [];
    Element.prototype.scrollIntoView = function (options) {
      scrolled.push([this.textContent.slice(0, 6), options.block]);
    };
    render(React.createElement(SignalK));
    await screen.findByText("shore-server");
    for (let turn = 1; turn <= 2; turn++) {
      expect(scrolled).toEqual([]);
      apiFetch.mockResolvedValueOnce(makeErr(500, "Disk full"));
      fireEvent.click(screen.getByText("Save Configuration"));
      await screen.findByText("Disk full");
      expect(scrolled.splice(0)).toEqual([
        ["Saving", "nearest"],
        ["Disk f", "nearest"]
      ]);
    }
    delete Element.prototype.scrollIntoView;
  });

  test("shows error message when save fails", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeErr(500, "Database write failed"));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await waitFor(() => expect(screen.getByText("Database write failed")).toBeInTheDocument());
    // The entries stay.
    expect(openings).toBe(1);
    await choose(OTHER_PLUGIN, "Other plugin");
    window.location.hash = SETTINGS;
    await opensAgain();
    expect(
      screen.getByText("The last save ended with an error: Database write failed")
    ).toHaveClass("skel-alert-error");
  });

  test("shows 401 error message when save is unauthorised", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER)).mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: () => Promise.resolve({})
    });

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await waitFor(() => expect(screen.getByText(/Management token required/i)).toBeInTheDocument());
  });

  test("duplicate port error prevents save and shows inline message", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            { name: "srv1", serverType: "server", udpPort: 4446, secretKey: "a".repeat(32) },
            { name: "srv2", serverType: "server", udpPort: 4446, secretKey: "b".repeat(32) }
          ]
        }
      })
    );

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("srv1"));

    fireEvent.click(screen.getByText("Save Configuration"));

    await waitFor(() =>
      expect(screen.getByText(/Duplicate server ports detected/i)).toBeInTheDocument()
    );
    // POST should not have been called
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  // ── Security settings ────────────────────────────────────────────────────

  test("management API token input is rendered", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByLabelText("Management API Token")).toBeInTheDocument();
  });

  test("typing in token field marks panel dirty", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.change(screen.getByLabelText("Management API Token"), {
      target: { value: "my-secret" }
    });
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();
  });

  test("require management token checkbox reflects loaded config", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          ...ONE_SERVER.configuration,
          requireManagementApiToken: true
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  test("toggling require-token checkbox marks panel dirty", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();
  });

  // ── Progressive disclosure (advanced settings) ─────────────────────────────

  test("hides advanced fields by default, showing only essentials", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    const props = Object.keys(latestRjsfForm().schema.properties);
    expect(props).toEqual(expect.arrayContaining(["name", "serverType", "udpPort", "secretKey"]));
    expect(props).not.toContain("useMsgpack");
    expect(props).not.toContain("brotliQuality");
    expect(props).not.toContain("reliability");
    expect(screen.getByText(/Show advanced settings/)).toBeInTheDocument();
  });

  test("Show advanced settings reveals the full field set", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText(/Show advanced settings/));

    const props = Object.keys(latestRjsfForm().schema.properties);
    expect(props).toContain("useMsgpack");
    expect(screen.getByText(/Hide advanced settings/)).toBeInTheDocument();
  });

  // Sender-only options have no effect on a server connection: every consumer is
  // on the client send path, and the receiver auto-detects the wire encoding.
  // Offering them in server mode invited operators to set e.g. pathFilter and
  // believe inbound data was being filtered.
  test("server mode does not offer sender-only options even when advanced", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText(/Show advanced settings/));

    const props = Object.keys(latestRjsfForm().schema.properties);
    for (const key of [
      "brotliQuality",
      "pathFilter",
      "pathPrecision",
      "pathThrottle",
      "useValueDedup",
      "useCompactDeltas",
      "heartbeatInterval"
    ]) {
      expect(props).not.toContain(key);
    }
  });

  test("client mode does offer sender-only options when advanced", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_CLIENT));
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("boat-client"));

    fireEvent.click(screen.getByText(/Show advanced settings/));

    const props = Object.keys(latestRjsfForm().schema.properties);
    expect(props).toContain("brotliQuality");
    expect(props).toContain("pathFilter");
  });

  // `ui:order` must account for every property the schema can produce: RJSF
  // throws "uiSchema order list does not contain property 'x'" and refuses to
  // render the whole panel otherwise. The trailing "*" absorbs anything not
  // named, so an omission degrades to placement at the wildcard rather than a
  // dead form; asserting the explicit list separately keeps new fields
  // deliberately positioned rather than silently landing there.
  //
  // The RJSF mock at the top of this file ignores ui:order, so no other test
  // here exercises this contract.
  describe.each([
    ["server", ONE_SERVER, "shore-server"],
    ["client", ONE_CLIENT, "boat-client"]
  ])("ui:order covers every %s schema property", (_mode, fixture, label) => {
    test("basic and advanced", async () => {
      apiFetch.mockResolvedValueOnce(makeOk(fixture));
      render(React.createElement(SignalK));
      await waitFor(() => screen.getByText(label));

      const check = () => {
        const { schema, uiSchema } = latestRjsfForm();
        const order = uiSchema["ui:order"];
        const props = Object.keys(schema.properties);

        // "*" is the production safety net: with it present a missing entry
        // renders at the wildcard instead of taking the whole panel down.
        expect(order).toContain("*");

        // Checked against the explicit list with the wildcard stripped —
        // `orderProperties` can never throw while "*" is present, so asserting
        // it with the net in place would assert nothing. This is RJSF's own
        // ordering function (the one that raises "uiSchema order list does not
        // contain property 'x'"), not a reimplementation of its rule, so it
        // enforces the real contract despite @rjsf/core being mocked above.
        const explicit = order.filter((key) => key !== "*");
        expect(() => orderProperties(props, explicit)).not.toThrow();
      };

      check();
      fireEvent.click(screen.getByText(/Show advanced settings/));
      check();
    });
  });

  test("starts expanded when the connection already uses advanced options", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            {
              name: "tuned",
              serverType: "server",
              udpPort: 4446,
              secretKey: "a".repeat(32),
              protocolVersion: 3,
              useMsgpack: true
            }
          ]
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("tuned"));

    expect(screen.getByText(/Hide advanced settings/)).toBeInTheDocument();
    expect(Object.keys(latestRjsfForm().schema.properties)).toContain("useMsgpack");
  });

  test("editing a basic field preserves hidden advanced settings on save", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText(/Show advanced settings/));
    await act(async () => {
      latestRjsfForm().onChange({
        formData: { ...currentRjsfFormData(), useMsgpack: true }
      });
    });

    // The crux of the test: the basic form omits useMsgpack (it is no longer in
    // the schema), so an edit here must not clobber the value just set above.
    fireEvent.click(screen.getByText(/Hide advanced settings/));
    await act(async () => {
      const basic = { ...currentRjsfFormData() };
      delete basic.useMsgpack;
      basic.udpPort = 5000;
      latestRjsfForm().onChange({ formData: basic });
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Save Changes"));
    });

    await opensAgain();
    const saved = JSON.parse(apiFetch.mock.calls[1][1].body).connections[0];
    expect(saved.udpPort).toBe(5000);
    expect(saved.useMsgpack).toBe(true);
  });

  test("downgrading a client to protocol v1 drops v3-only codec flags on save", async () => {
    apiFetch
      .mockResolvedValueOnce(
        makeOk({
          success: true,
          configuration: {
            connections: [
              {
                name: "edge",
                serverType: "client",
                udpPort: 4446,
                secretKey: "a".repeat(32),
                udpAddress: "1.2.3.4",
                protocolVersion: 3,
                useMsgpack: true,
                useValueDedup: true,
                useCompactDeltas: true
              }
            ]
          }
        })
      )
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("edge"));

    // The connection already uses advanced options, so the advanced view is
    // open and the v3-only codec toggles are part of the rendered schema.
    await act(async () => {
      latestRjsfForm().onChange({
        formData: { ...currentRjsfFormData(), protocolVersion: 1 }
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Save Changes"));
    });

    await opensAgain();
    const saved = JSON.parse(apiFetch.mock.calls[1][1].body).connections[0];
    expect(saved.protocolVersion).toBe(1);
    expect(saved).not.toHaveProperty("useValueDedup");
    expect(saved).not.toHaveProperty("useCompactDeltas");
  });

  // ── Management token entry (browser had no way to send a token) ────────────

  describe("management token entry", () => {
    const TOKEN_KEY = "signalkEdgeLinkManagementToken";
    let blocked;
    const blockStorage = () => {
      blocked = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("blocked");
      });
    };
    beforeEach(() => window.localStorage.clear());
    afterEach(() => {
      blocked?.mockRestore();
      delete window.__EDGE_LINK_AUTH__;
    });
    afterAll(() => window.localStorage.clear());

    test("a 401 on load offers a token form that stores the token and retries", async () => {
      apiFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
          json: () => Promise.resolve({})
        })
        .mockResolvedValueOnce(makeOk(ONE_SERVER));

      render(React.createElement(SignalK));
      const input = await screen.findByLabelText("Management API token");
      fireEvent.change(input, { target: { value: "  operator-token  " } });
      await act(async () => {
        fireEvent.click(screen.getByText("Save token and retry"));
      });

      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("operator-token");
      await waitFor(() => expect(screen.getByText("shore-server")).toBeInTheDocument());
      expect(apiFetch).toHaveBeenCalledTimes(2);
    });

    test("a 403 lockout on load shows the server message and the token form", async () => {
      const lockout = {
        ok: false,
        status: 403,
        statusText: "Forbidden",
        json: () => Promise.resolve({ error: "Set managementApiToken first." })
      };
      lockout.clone = () => lockout;
      apiFetch.mockResolvedValueOnce(lockout);
      render(React.createElement(SignalK));
      await waitFor(() =>
        expect(screen.getByText(/Set managementApiToken first\./)).toBeInTheDocument()
      );
      expect(screen.getByLabelText("Management API token")).toBeInTheDocument();
    });

    const SAVED = { success: true, message: "Saved." };

    /** Save a new token. By default, the server asks for it at once. */
    async function saveNewToken(answer = makeOk(SAVED), asksFor = "new-token") {
      serverToken = asksFor;
      apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER)).mockReturnValueOnce(answer);
      render(React.createElement(SignalK));
      await screen.findByText("shore-server");
      const field = screen.getByLabelText("Management API Token");
      fireEvent.change(field, { target: { value: "new-token" } });
      await act(async () => {
        fireEvent.click(screen.getByText("Save Changes"));
      });
    }

    const FORM = "Save token and retry";

    /** The settings are there again, and no request had a token that the server does not take. */
    async function goesOn(note) {
      await opensAgain();
      expect(screen.getByText("Saved.")).toBeVisible();
      expect(screen.getByText(note)).toBeVisible();
      expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
      expect(screen.queryByText(FORM)).not.toBeInTheDocument();
      expect(screen.queryByText(/^Go to another page of Signal K/)).not.toBeInTheDocument();
      expect(apiFetch).toHaveBeenCalledTimes(3);
    }

    test("saving a new token stores it in the browser and says so", async () => {
      await saveNewToken();
      await goesOn(/new management token was stored in this browser/);
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("new-token");
      fireEvent.click(screen.getByText("Forget stored token"));
      expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
    });

    test("the next save is an ordinary one again", async () => {
      await saveNewToken();
      await goesOn(/new management token was stored in this browser/);
      apiFetch.mockResolvedValueOnce(makeOk({ success: true, message: "Saved again." }));
      fireEvent.click(screen.getByText("Save Configuration"));
      expect(await screen.findByText("Saved again.")).toBeVisible();
      expect(openings).toBe(3);
      expect(document.querySelector(".skel-token-note")).not.toBeInTheDocument();
    });

    test.each([
      [
        "under an environment override",
        { managementTokenFromEnvironment: true },
        /environment variable takes priority/
      ],
      [
        "without a restart",
        { restarting: false, switchedOff: false },
        /takes effect when the plugin/
      ]
    ])("a token saved %s keeps the browser's working token", async (_name, response, note) => {
      window.localStorage.setItem(TOKEN_KEY, "working-token");
      await saveNewToken(makeOk({ ...SAVED, ...response }), "working-token");
      await goesOn(note);
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("working-token");
    });

    test("a token saved while the plugin is switched off is asked for by the next save", async () => {
      window.localStorage.setItem(TOKEN_KEY, "old-token");
      let answer;
      await saveNewToken(new Promise((resolve) => (answer = resolve)));
      // What is entered now would be lost, because the settings are opened again.
      expect(screen.getByLabelText("Management API Token")).toBeDisabled();
      answer(makeOk({ ...SAVED, restarting: false, switchedOff: true }));
      await goesOn(/^The server asks for the new management token from now on/);
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("old-token");

      apiFetch.mockResolvedValueOnce(makeErr(401, "Unauthorized"));
      fireEvent.click(screen.getByText("Save Configuration"));
      // The form is where the message is, and that is where the page scrolls to.
      const form = await screen.findByLabelText("Management token entry");
      expect(form.previousElementSibling).toHaveTextContent("Management token required/invalid.");
      fireEvent.change(screen.getByLabelText("Management API token"), {
        target: { value: "new-token" }
      });
      apiFetch.mockResolvedValueOnce(makeOk({ success: true, message: "Saved again." }));
      fireEvent.click(screen.getByText(FORM));
      expect(await screen.findByText("Saved again.")).toBeVisible();
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("new-token");
    });

    test.each([
      ["soon, and needs no token", 59_000, "shore-server"],
      ["later, and is asked for the token", 60_100, FORM]
    ])("a user who has left during such a save comes back %s", async (_name, time, text) => {
      window.localStorage.setItem(TOKEN_KEY, "old-token");
      let answer;
      await saveNewToken(new Promise((resolve) => (answer = resolve)));
      await choose(OTHER_PLUGIN, "Other plugin");
      jest.useFakeTimers();
      await act(async () => {
        answer(makeOk({ ...SAVED, restarting: false, switchedOff: true }));
        await jest.advanceTimersByTimeAsync(time);
      });
      jest.useRealTimers();
      window.location.hash = SETTINGS;
      expect(await screen.findByText(text)).toBeVisible();
      expect(screen.getByText("Saved.")).toBeVisible();
      expect(screen.getByText(/^The server asks for the new management token/)).toBeVisible();
      expect(openings).toBe(2);
      expect(apiFetch).toHaveBeenCalledTimes(3);
    });

    test("a token that another tab has stored since the save counts more than its own", async () => {
      let answer;
      await saveNewToken(new Promise((resolve) => (answer = resolve)), "newest-token");
      await choose(OTHER_PLUGIN, "Other plugin");
      await act(async () => answer(makeOk(SAVED)));
      window.localStorage.setItem(TOKEN_KEY, "newest-token");
      window.location.hash = SETTINGS;
      await opensAgain();
      expect(apiFetch).toHaveBeenCalledTimes(3);
    });

    test.each([
      ["switched off", { restarting: false, switchedOff: true }],
      ["running", {}]
    ])("with the plugin %s, an entered token counts after a refusal", async (_name, state) => {
      window.localStorage.setItem(TOKEN_KEY, "old-token");
      // A page of Signal K that was opened before the save has set the old one again.
      await saveNewToken(makeOk({ ...SAVED, ...state }), "old-token");
      const field = await screen.findByLabelText("Management API token");
      const note = document.getElementsByClassName("skel-token-note");
      expect(note).toHaveLength(0);
      fireEvent.change(field, { target: { value: "old-token" } });
      fireEvent.click(screen.getByText(FORM));
      expect(await screen.findByText("shore-server")).toBeVisible();
      expect(screen.getByText("Saved.")).toBeVisible();
      expect(note).toHaveLength(0);
      expect(apiFetch).toHaveBeenCalledTimes(4);
    });

    test.each([
      ["gets the old one from elsewhere", { token: "old-token" }, false, /change it there, too/],
      ["cannot store it", undefined, true, /refused to store the new management token/]
    ])("says what to do when the page %s", async (_name, auth, isBlocked, note) => {
      window.__EDGE_LINK_AUTH__ = auth;
      if (isBlocked) {
        blockStorage();
      }
      await saveNewToken();
      await goesOn(note);
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe(isBlocked ? null : "new-token");
      expect(screen.queryAllByText("Forget stored token")).toHaveLength(isBlocked ? 0 : 1);
    });

    // The first token is that of the page, the second one is what another tab has stored before.
    const STORED = /^The new management token was stored in this browser/;
    const NOT_STORED = /^Another tab of this browser has stored another management token/;
    test.each([
      ["a newer token", "old-token", "old-token", "newest-token", "newest-token", NOT_STORED],
      ["one that this page does not use", "page-token", "", "newest", "newest", NOT_STORED],
      ["the new token, too", "old-token", "old-token", "new-token", "new-token", STORED],
      ["the token of this page", "page-token", "", "page-token", "new-token", STORED],
      ["the token from before", "page-token", "old-token", "old-token", "new-token", STORED],
      ["no token any more", "old-token", "old-token", "", "new-token", STORED]
    ])(
      "a late answer respects that another tab has stored %s",
      async (_name, page, before, meanwhile, kept, note) => {
        window.localStorage.setItem(TOKEN_KEY, before);
        if (page !== before) {
          window.__EDGE_LINK_AUTH__ = { token: page };
        }
        let answer;
        await saveNewToken(new Promise((resolve) => (answer = resolve)), kept);
        window.localStorage.setItem(TOKEN_KEY, meanwhile);
        answer(makeOk(SAVED));
        await goesOn(note);
        expect(window.localStorage.getItem(TOKEN_KEY)).toBe(kept);
      }
    );

    test.each([
      ["success", makeOk(SAVED), "Saved.", "new-token"],
      ["failure", makeErr(500, "Disk full"), "The last save ended with an error: Disk full", null]
    ])(
      "a user who has left during a save stays there, and is told of its %s on return",
      async (_name, response, message, token) => {
        let answer;
        await saveNewToken(new Promise((resolve) => (answer = resolve)));
        serverToken = token;
        await choose(OTHER_PLUGIN, "Other plugin");
        await act(async () => answer(response));
        expect(window.location.hash).toBe(OTHER_PLUGIN);
        expect(openings).toBe(1);
        expect(window.localStorage.getItem(TOKEN_KEY)).toBe(token);
        window.location.hash = SETTINGS;
        await opensAgain();
        expect(screen.getByText(message)).toBeVisible();
      }
    );

    test.each([
      ["a save", false],
      ["the save after a token was entered", true]
    ])("settings that are opened during %s wait for its end", async (_name, isSecond) => {
      let answer;
      const save = new Promise((resolve) => (answer = resolve));
      await saveNewToken(isSecond ? makeErr(401, "Unauthorized") : save);
      if (isSecond) {
        const field = await screen.findByLabelText("Management API token");
        fireEvent.change(field, { target: { value: "old-token" } });
        apiFetch.mockReturnValueOnce(save);
        fireEvent.click(screen.getByText("Save token and retry"));
      }
      // The user looks twice, and is somewhere else when the save ends.
      for (let turn = 0; turn < 2; turn++) {
        await choose(OTHER_PLUGIN, "Other plugin");
        await choose(SETTINGS, "Loading configuration...");
      }
      const requests = apiFetch.mock.calls.length;
      await choose(OTHER_PLUGIN, "Other plugin");
      await act(async () => answer(makeOk({ success: true, message: "Saved." })));
      expect(window.location.hash).toBe(OTHER_PLUGIN);
      expect(openings).toBe(1);
      expect(apiFetch).toHaveBeenCalledTimes(requests);
      window.location.hash = SETTINGS;
      await opensAgain();
      expect(screen.getByText("Saved.")).toBeVisible();
    });

    test("settings that wait for the end of a save are opened again after it", async () => {
      let answer;
      await saveNewToken(new Promise((resolve) => (answer = resolve)));
      await choose(OTHER_PLUGIN, "Other plugin");
      await choose(SETTINGS, "Loading configuration...");
      // Another tab has stored other settings meanwhile.
      apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
      answer(makeOk({ success: true, message: "Saved." }));
      await opensAgain("srv1");
      expect(screen.getByText("Saved.")).toBeVisible();
      expect(apiFetch).toHaveBeenCalledTimes(3);
    });

    test("saving with the redacted token unchanged stores nothing", async () => {
      apiFetch
        .mockResolvedValueOnce(
          makeOk({
            success: true,
            configuration: { ...ONE_SERVER.configuration, managementApiToken: "[redacted]" }
          })
        )
        .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));
      render(React.createElement(SignalK));
      await waitFor(() => screen.getByText("shore-server"));
      await act(async () => {
        fireEvent.click(screen.getByText("Save Configuration"));
      });
      await opensAgain();
      expect(screen.getByText("Saved.")).toBeInTheDocument();
      expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
    });

    test("a 401 on save offers the token form and retries the save", async () => {
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockResolvedValueOnce({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
          json: () => Promise.resolve({})
        })
        .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));
      render(React.createElement(SignalK));
      await waitFor(() => screen.getByText("shore-server"));
      await act(async () => {
        fireEvent.click(screen.getByText("Save Configuration"));
      });
      fireEvent.change(await screen.findByLabelText("Management API token"), {
        target: { value: "op-token" }
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Save token and retry"));
      });
      await opensAgain();
      const saves = apiFetch.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(saves).toHaveLength(2);
      expect(screen.getByText("Saved.")).toBeInTheDocument();

      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("op-token");
    });
  });

  // ── Backend-accepted aliases ───────────────────────────────────────────────

  test.each([
    [true, "Server"],
    [false, "Client"]
  ])("loads serverType %p inside connections[] as %s", async (serverType, badge) => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            {
              name: "legacy",
              serverType,
              udpPort: 4446,
              udpAddress: "10.0.0.1",
              secretKey: "a".repeat(32)
            }
          ]
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("legacy"));
    expect(screen.getByText(badge, { selector: ".skel-badge" })).toBeInTheDocument();
    expect(currentRjsfFormData().serverType).toBe(badge.toLowerCase());
  });

  test("loads a legacy flat config with serverType false as a client", async () => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          name: "flat",
          serverType: false,
          udpPort: 4446,
          udpAddress: "10.0.0.1",
          secretKey: "a".repeat(32)
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("flat"));
    expect(currentRjsfFormData().udpAddress).toBe("10.0.0.1");
  });

  test.each([
    ["advanced", 3],
    ["basic", 1]
  ])("loads protocolVersion %p as %p", async (alias, expected) => {
    apiFetch.mockResolvedValueOnce(
      makeOk({
        success: true,
        configuration: {
          connections: [
            {
              name: "aliased",
              serverType: "server",
              udpPort: 4446,
              secretKey: "a".repeat(32),
              protocolVersion: alias
            }
          ]
        }
      })
    );
    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("aliased"));
    expect(currentRjsfFormData().protocolVersion).toBe(expected);
  });

  test("downgrading to v1 clears fleetSharing.enabled", async () => {
    apiFetch
      .mockResolvedValueOnce(
        makeOk({
          success: true,
          configuration: {
            connections: [
              {
                name: "fleet-client",
                serverType: "client",
                udpPort: 4446,
                udpAddress: "10.0.0.1",
                secretKey: "a".repeat(32),
                protocolVersion: 3,
                fleetSharing: { enabled: true }
              }
            ]
          }
        })
      )
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(SignalK));
    await waitFor(() => screen.getByText("fleet-client"));
    await act(async () => {
      latestRjsfForm().onChange({ formData: { ...currentRjsfFormData(), protocolVersion: 1 } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Save Changes"));
    });

    await opensAgain();
    const saved = JSON.parse(apiFetch.mock.calls[1][1].body).connections[0];
    expect(saved.protocolVersion).toBe(1);
    expect(saved.fleetSharing?.enabled).not.toBe(true);
  });
});
