/**
 * @jest-environment jsdom
 */

/* eslint-disable no-undef */

import React from "react";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
// The real RJSF ordering helper. @rjsf/core is mocked below; @rjsf/utils is not,
// so the ui:order contract can still be checked against RJSF's own rule.
import { orderProperties } from "@rjsf/utils";
import { POLL_TIMEOUT_MS } from "../src/webapp/utils/withTimeout";

// ── Module mocks ──────────────────────────────────────────────────────────────

// What the page was loaded with. A test can set another token in the open page later.
let mockAuthOnLoad;
jest.mock("../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid.",
  // As in the real one: the page's own token has priority over the stored one.
  getTokenAfterLoad: () =>
    (mockAuthOnLoad ?? global.__EDGE_LINK_AUTH__)?.token ||
    global.localStorage.getItem("signalkEdgeLinkManagementToken")
}));

// jsdom cannot load a page again.
jest.mock("../src/webapp/utils/reload", () => ({
  trackSave: jest.fn(),
  lastSaveHasEnded: jest.fn(async () => null),
  reloadPage: jest.fn(),
  tellLater: jest.fn(),
  readNotice: jest.fn(() => null),
  forgetNotice: jest.fn()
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

import { apiFetch } from "../src/webapp/utils/apiFetch";
import {
  forgetNotice,
  lastSaveHasEnded,
  readNotice,
  reloadPage,
  tellLater,
  trackSave
} from "../src/webapp/utils/reload";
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

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("PluginConfigurationPanel", () => {
  /** The page after a save: it loads again, and tells then what the save has led to. */
  async function loadsAgain() {
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    readNotice.mockReturnValueOnce(tellLater.mock.lastCall[0]);
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    cleanup();
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));
  }

  // The token that the server asks for after a save. Null: for none.
  let serverToken;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRjsfForms.length = 0;
    serverToken = null;
    mockAuthOnLoad = undefined;
    apiFetch
      .mockReset()
      .mockImplementation(async (_url, _init, token) =>
        [null, token].includes(serverToken) ? makeOk(ONE_SERVER) : makeErr(401, "Unauthorized")
      );
  });

  // ── Loading & error states ─────────────────────────────────────────────────

  test("shows loading state initially", () => {
    apiFetch.mockReturnValueOnce(new Promise(() => {})); // never resolves
    render(React.createElement(PluginConfigurationPanel));
    expect(screen.getByText("Loading configuration...")).toBeInTheDocument();
  });

  test("shows error when network call throws", async () => {
    apiFetch.mockRejectedValueOnce(new Error("Network failure"));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() =>
      expect(screen.getByText(/Error loading configuration/i)).toBeInTheDocument()
    );
    expect(screen.getByText(/Network failure/i)).toBeInTheDocument();
  });

  test("shows error when server returns non-ok response", async () => {
    apiFetch.mockResolvedValueOnce(makeErr(500, "Internal Server Error"));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => expect(screen.getByText(/Management token required/i)).toBeInTheDocument());
  });

  // ── Successful load ────────────────────────────────────────────────────────

  test("renders connection name and mode badge after load", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => expect(screen.getByText("shore-server")).toBeInTheDocument());
    expect(screen.getByText("Server")).toBeInTheDocument();
  });

  test("creates a default client connection when config has no connections", async () => {
    apiFetch.mockResolvedValueOnce(makeOk({ success: true, configuration: {} }));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => expect(screen.getByText("legacy")).toBeInTheDocument());
    expect(screen.getByText("Server")).toBeInTheDocument();
  });

  // ── Adding connections ────────────────────────────────────────────────────

  test("+ Add Server creates a server card", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Server"));
    expect(screen.getAllByText("Server").length).toBeGreaterThanOrEqual(2);
  });

  test("+ Add Client creates a client card", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Client"));
    expect(screen.getByText("Client")).toBeInTheDocument();
  });

  // ── Remove connection ─────────────────────────────────────────────────────

  test("Remove button is disabled when only one connection exists", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByText("Remove")).toBeDisabled();
  });

  test("Remove button is enabled when multiple connections exist", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("srv1"));
    screen.getAllByText("Remove").forEach((btn) => expect(btn).toBeEnabled());
  });

  test("clicking Remove deletes that connection", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("srv1"));

    fireEvent.click(screen.getAllByText("Remove")[0]);
    await waitFor(() => expect(screen.queryByText("srv1")).not.toBeInTheDocument());
    expect(screen.getByText("cli1")).toBeInTheDocument();
  });

  // ── Expand / collapse ─────────────────────────────────────────────────────

  test("first card is expanded by default (RJSF form visible)", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("advanced-server"));

    const form = latestRjsfForm();
    const orderedFields = new Set(form.uiSchema["ui:order"]);
    for (const propertyName of Object.keys(form.schema.properties)) {
      expect(orderedFields.has(propertyName)).toBe(true);
    }
  });

  test("clicking card header collapses then re-expands it", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
  });

  test("does not mark dirty when RJSF emits unchanged form data", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      latestRjsfForm().onChange({ formData: currentRjsfFormData() });
    });

    expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
  });

  test("dirty banner appears after adding a connection", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByText("+ Add Server"));
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();
  });

  test("dirty banner appears after removing a connection", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(TWO_CONNECTIONS));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("srv1"));

    fireEvent.click(screen.getAllByText("Remove")[0]);
    await waitFor(() => expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument());
  });

  // ── Toolbar connection counter ────────────────────────────────────────────

  test("toolbar shows correct connection count", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByText(/1 connection\b/)).toBeInTheDocument();
    expect(screen.getByText(/1 server\b/)).toBeInTheDocument();
    expect(screen.getByText(/0 clients\b/)).toBeInTheDocument();
  });

  test("toolbar counter updates after adding connections", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("srv1"));
    expect(screen.queryByText(/is used by multiple server connections/)).not.toBeInTheDocument();
  });

  // ── Save ─────────────────────────────────────────────────────────────────

  test("Save Configuration POSTs connections without _id field", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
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

    render(React.createElement(PluginConfigurationPanel));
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

    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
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

    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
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

      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));

      await act(async () => {
        fireEvent.click(screen.getByText("Save Configuration"));
      });

      await waitFor(() => expect(reloadPage).toHaveBeenCalled());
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

    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await loadsAgain();
    expect(screen.getByText("Configuration saved. Plugin restarting...")).toBeInTheDocument();
  });

  test("what a save has led to is told until the page could load its settings", async () => {
    const notice = { type: "error", message: "Failed.", tokenNote: "Set it." };
    readNotice.mockReturnValueOnce(notice).mockReturnValueOnce(notice);
    apiFetch.mockResolvedValueOnce(makeErr(503, "Starting"));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText(/Starting/));
    for (const text of ["Failed.", "Set it."]) {
      expect(screen.getByText(text)).toBeVisible();
    }

    // The user loads the page again, and that fails, too.
    expect(forgetNotice).not.toHaveBeenCalled();
    cleanup();
    apiFetch.mockResolvedValueOnce(makeErr(503, "Starting"));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("Failed."));

    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByText("Failed.")).toHaveClass("skel-alert-error");
    expect(forgetNotice).toHaveBeenCalled();
  });

  test("a page that cannot load can always try again, and asks for a token only after a 401", async () => {
    apiFetch.mockResolvedValueOnce(makeErr(401, "Unauthorized"));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("Save token and retry"));
    apiFetch.mockResolvedValueOnce(makeErr(503, "Starting"));
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => screen.getByText(/Starting/));
    expect(screen.queryByText("Save token and retry")).not.toBeInTheDocument();
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => expect(screen.getByText("shore-server")).toBeVisible());
  });

  test("shows error message when save fails", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeErr(500, "Database write failed"));

    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    await act(async () => {
      fireEvent.click(screen.getByText("Save Configuration"));
    });

    await waitFor(() => expect(screen.getByText("Database write failed")).toBeInTheDocument());
    // The entries stay.
    expect(reloadPage).not.toHaveBeenCalled();
    expect(tellLater).toHaveBeenLastCalledWith({
      type: "error",
      message: "The last save ended with an error: Database write failed",
      tokenNote: null
    });
  });

  test("shows 401 error message when save is unauthorised", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER)).mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: () => Promise.resolve({})
    });

    render(React.createElement(PluginConfigurationPanel));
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

    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByLabelText("Management API Token")).toBeInTheDocument();
  });

  test("typing in token field marks panel dirty", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  test("toggling require-token checkbox marks panel dirty", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("shore-server"));

    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();
  });

  // ── Progressive disclosure (advanced settings) ─────────────────────────────

  test("hides advanced fields by default, showing only essentials", async () => {
    apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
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
      render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("tuned"));

    expect(screen.getByText(/Hide advanced settings/)).toBeInTheDocument();
    expect(Object.keys(latestRjsfForm().schema.properties)).toContain("useMsgpack");
  });

  test("editing a basic field preserves hidden advanced settings on save", async () => {
    apiFetch
      .mockResolvedValueOnce(makeOk(ONE_SERVER))
      .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));

    render(React.createElement(PluginConfigurationPanel));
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

    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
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

    render(React.createElement(PluginConfigurationPanel));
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

    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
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

      render(React.createElement(PluginConfigurationPanel));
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
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() =>
        expect(screen.getByText(/Set managementApiToken first\./)).toBeInTheDocument()
      );
      expect(screen.getByLabelText("Management API token")).toBeInTheDocument();
    });

    test("saving a new token stores it in the browser and says so", async () => {
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockResolvedValueOnce(makeOk({ success: true, message: "Saved.", restarting: true }));
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));

      fireEvent.change(screen.getByLabelText("Management API Token"), {
        target: { value: "fresh-token" }
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Save Changes"));
      });

      await loadsAgain();
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("fresh-token");
      expect(screen.getByText(/new management token was stored in this browser/)).toBeVisible();

      fireEvent.click(screen.getByText("Forget stored token"));
      expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
    });

    test("a token saved under an environment override keeps the browser's working token", async () => {
      window.localStorage.setItem(TOKEN_KEY, "env-token");
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockResolvedValueOnce(
          makeOk({ success: true, message: "Saved.", managementTokenFromEnvironment: true })
        );
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));

      fireEvent.change(screen.getByLabelText("Management API Token"), {
        target: { value: "plugin-token" }
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Save Changes"));
      });

      await loadsAgain();
      expect(screen.getByText(/environment variable takes priority/)).toBeVisible();
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("env-token");
    });

    test("a token saved without a restart keeps the browser's working token", async () => {
      // Save-only: the running plugin keeps enforcing its current token until
      // it restarts, so the browser must keep sending that one.
      window.localStorage.setItem(TOKEN_KEY, "running-token");
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockResolvedValueOnce(
          makeOk({ success: true, message: "Saved.", restarting: false, switchedOff: false })
        );
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));

      fireEvent.change(screen.getByLabelText("Management API Token"), {
        target: { value: "next-token" }
      });
      await act(async () => {
        fireEvent.click(screen.getByText("Save Changes"));
      });

      await loadsAgain();
      expect(screen.getByText(/takes effect when the plugin restarts/)).toBeVisible();
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("running-token");
    });

    test("a token saved while the plugin is switched off is stored in the browser", async () => {
      // The server checks it at once.
      window.localStorage.setItem(TOKEN_KEY, "old-token");
      let answer;
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));
      const field = screen.getByLabelText("Management API Token");
      fireEvent.change(field, { target: { value: "next-token" } });
      fireEvent.click(screen.getByText("Save Changes"));
      // What is entered now would be lost, because the page loads again.
      expect(field).toBeDisabled();

      answer(makeOk({ success: true, message: "Saved.", restarting: false, switchedOff: true }));
      await loadsAgain();
      expect(screen.getByText("Saved.")).toBeVisible();
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("next-token");
      // The server blocks an address that sends a wrong token too often.
      const askedWith = apiFetch.mock.calls.slice(2, 4).map(([, , token]) => token);
      expect(askedWith).toEqual(["next-token", "next-token"]);
    });

    const WARNING =
      /^Load this page again before you use a switch at its top\..* may ask for the management token then\.$/;

    /** Save a new token at the second try, on a page that gets this one from elsewhere. */
    async function saveNewToken(injected) {
      serverToken = "new-token";
      if (injected) {
        window.__EDGE_LINK_AUTH__ = { token: injected };
      }
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockResolvedValueOnce(makeErr(401, "Unauthorized"))
        .mockResolvedValueOnce(makeOk({ success: true, message: "Saved.", restarting: true }));
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));
      const field = screen.getByLabelText("Management API Token");
      fireEvent.change(field, { target: { value: "new-token" } });
      fireEvent.click(screen.getByText("Save Changes"));
      await waitFor(() => screen.getByText("Save token and retry"));
      fireEvent.click(screen.getByText("Save Changes"));
      return field;
    }

    async function staysWith(reason) {
      expect(await screen.findByText("Saved.")).toBeVisible();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(screen.queryByText("You have unsaved changes.")).not.toBeInTheDocument();
      expect(screen.queryByText("Save token and retry")).not.toBeInTheDocument();
      if (reason) {
        expect(screen.getByText(reason)).toBeVisible();
      }
      expect(screen.getByText(WARNING)).toBeVisible();
      const tokenNote = reason && expect.stringMatching(reason);
      expect(tellLater).toHaveBeenLastCalledWith({ type: "success", message: "Saved.", tokenNote });
    }

    test("a page that gets the old token from elsewhere stays, because it could not load again", async () => {
      const field = await saveNewToken("old-token");
      await staysWith(/has priority, so change it there/);
      // Other pages can use it, such as the dashboard in another tab.
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("new-token");
      fireEvent.click(screen.getByText("Forget stored token"));
      expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
      fireEvent.change(field, { target: { value: "another-token" } });
      // Until the page is loaded again, the switches can have the old settings.
      expect(screen.getByText(WARNING)).toBeVisible();
    });

    test("a page that cannot store the new token stays, because it could not load again", async () => {
      blockStorage();
      await saveNewToken();
      await staysWith(/this browser refused to store it/);
      expect(screen.queryByText("Forget stored token")).not.toBeInTheDocument();
    });

    test.each([
      // Somebody has set the old token again, so the server answers. This save sets the new one.
      ["the next save", makeOk({ success: true, message: "Saved again." }), "Saved again."],
      ["an error", makeErr(401, "Unauthorized"), /^Management token required/]
    ])("a page that stays also stays after %s", async (_name, response, message) => {
      await saveNewToken("old-token");
      await staysWith(/has priority, so change it there/);
      apiFetch.mockResolvedValueOnce(response);
      fireEvent.click(screen.getByText("Save Configuration"));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.getByText(WARNING)).toBeVisible();
      expect(tellLater.mock.lastCall[0].tokenNote).toMatch(/has priority, so change it there/);
      expect(reloadPage).not.toHaveBeenCalled();
    });

    const SAVED = makeOk({ success: true, message: "Saved." });
    test.each([
      ["a save", "", SAVED, "success", "Saved.", /was stored in this browser/, "new-token"],
      [
        "a save on a page with an old token",
        "old-token",
        SAVED,
        "success",
        "Saved.",
        /has priority, so change it there/,
        "new-token"
      ],
      [
        "a failed save",
        "",
        makeErr(500, "Disk full"),
        "error",
        "The last save ended with an error: Disk full",
        null,
        null
      ]
    ])(
      "a panel that is closed leaves it to the next one to tell what %s has led to",
      async (_name, injected, response, type, message, note, token) => {
        if (injected) {
          window.__EDGE_LINK_AUTH__ = { token: injected };
        }
        let answer;
        apiFetch
          .mockResolvedValueOnce(makeOk(ONE_SERVER))
          .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
        render(React.createElement(PluginConfigurationPanel));
        await waitFor(() => screen.getByText("shore-server"));
        const field = screen.getByLabelText("Management API Token");
        fireEvent.change(field, { target: { value: "new-token" } });
        fireEvent.click(screen.getByText("Save Changes"));
        cleanup();
        answer(response);
        // The next panel waits for this.
        await trackSave.mock.lastCall[0];
        const tokenNote = note && expect.stringMatching(note);
        expect(tellLater.mock.calls).toEqual([[{ type, message, tokenNote }]]);
        expect(window.localStorage.getItem(TOKEN_KEY)).toBe(token);
        // The user can have entries on another page.
        expect(reloadPage).not.toHaveBeenCalled();
      }
    );

    test("a panel that is opened after a save loads the page again, and nothing else", async () => {
      let end;
      const hasEnded = new Promise((resolve) => (end = resolve));
      lastSaveHasEnded.mockReturnValueOnce(hasEnded).mockReturnValueOnce(hasEnded);
      render(React.createElement(PluginConfigurationPanel));
      cleanup();
      render(React.createElement(PluginConfigurationPanel));
      expect(screen.getByText("Loading configuration...")).toBeVisible();
      await act(async () => end(true));
      // Once, and not for the panel that is closed again.
      expect(reloadPage).toHaveBeenCalledTimes(1);
      expect(apiFetch).not.toHaveBeenCalled();
    });

    test("a panel does not interrupt a save that takes long, and can try again", async () => {
      lastSaveHasEnded.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      render(React.createElement(PluginConfigurationPanel));
      expect(
        await screen.findByText(/^The last save has not ended yet\..* do not use a switch/)
      ).toBeVisible();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(apiFetch).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Try again"));
      await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    });

    const NEWER = /^Somebody has saved another management token since then\./;
    test.each([
      ["a newer token that another tab has stored", "newest-token", "newest-token", NEWER, 1],
      ["a wrong token that another tab has stored", "new-token", "wrong-token", /was stored/, 1],
      ["that another tab has forgotten the token", "new-token", "", /was stored/, 1],
      ["a newer token from another browser", "newest-token", "first-token", NEWER, 0]
    ])("a save ends well with %s meanwhile", async (_name, asksFor, stored, note, loads) => {
      window.localStorage.setItem(TOKEN_KEY, "first-token");
      let answer;
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));
      const field = screen.getByLabelText("Management API Token");
      fireEvent.change(field, { target: { value: "new-token" } });
      fireEvent.click(screen.getByText("Save Changes"));
      window.localStorage.setItem(TOKEN_KEY, stored);
      serverToken = asksFor;
      await act(async () => {
        answer(makeOk({ success: true, message: "Saved.", restarting: false, switchedOff: true }));
        await trackSave.mock.lastCall[0];
      });
      const kept = note === NEWER ? stored : "new-token";
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe(kept);
      const tokenNote = expect.stringMatching(note);
      expect(tellLater.mock.calls).toEqual([[{ type: "success", message: "Saved.", tokenNote }]]);
      expect(reloadPage).toHaveBeenCalledTimes(loads);
    });

    test.each([
      ["is busy", () => Promise.resolve(makeErr(503, "Unavailable"))],
      ["cannot be reached", () => Promise.reject(new Error("Network failure"))],
      ["never answers", () => new Promise(() => {})],
      [
        "cannot get this token",
        () => {
          throw new TypeError("not a ByteString");
        }
      ]
    ])("a page stays when the server %s after the save", async (_name, answer) => {
      apiFetch
        .mockResolvedValueOnce(makeOk(ONE_SERVER))
        .mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }))
        .mockImplementationOnce(answer)
        .mockImplementationOnce(answer);
      jest.useFakeTimers();
      render(React.createElement(PluginConfigurationPanel));
      await act(() => jest.advanceTimersByTimeAsync(0));
      const field = screen.getByLabelText("Management API Token");
      fireEvent.change(field, { target: { value: "new-token" } });
      fireEvent.click(screen.getByText("Save Changes"));
      await act(() => jest.advanceTimersByTimeAsync(2 * POLL_TIMEOUT_MS));
      jest.useRealTimers();
      await staysWith(/was stored in this browser/);
      expect(window.localStorage.getItem(TOKEN_KEY)).toBe("new-token");
    });

    test.each([
      ["no token", undefined],
      ["an old token", { token: "old-token" }]
    ])(
      "a page that was loaded with %s, and has got the right one since then, stays",
      async (_name, onLoad) => {
        window.__EDGE_LINK_AUTH__ = onLoad;
        mockAuthOnLoad = onLoad ?? {};
        // The browser has the right one, too, but the page gets the old one first when it loads again.
        window.localStorage.setItem(TOKEN_KEY, onLoad ? "by-hand" : "");
        apiFetch.mockResolvedValueOnce(makeErr(401, "Unauthorized"));
        render(React.createElement(PluginConfigurationPanel));
        await waitFor(() => screen.getByText("Save token and retry"));
        window.__EDGE_LINK_AUTH__ = { token: "by-hand" };
        serverToken = "by-hand";
        apiFetch.mockResolvedValueOnce(makeOk(ONE_SERVER));
        fireEvent.click(screen.getByText("Try again"));
        await waitFor(() => screen.getByText("shore-server"));
        apiFetch.mockResolvedValueOnce(makeOk({ success: true, message: "Saved." }));
        fireEvent.click(screen.getByText("Save Configuration"));
        await staysWith(null);
      }
    );

    test("a page that gets the new token from elsewhere loads again", async () => {
      // It does not matter then that the browser cannot store it, and nothing says that it did.
      blockStorage();
      await saveNewToken("new-token");
      await loadsAgain();
      expect(screen.getByText("Saved.")).toBeVisible();
      expect(screen.queryByText(/stored in this browser/)).not.toBeInTheDocument();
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
      render(React.createElement(PluginConfigurationPanel));
      await waitFor(() => screen.getByText("shore-server"));
      await act(async () => {
        fireEvent.click(screen.getByText("Save Configuration"));
      });
      await loadsAgain();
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
      render(React.createElement(PluginConfigurationPanel));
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
      await waitFor(() => expect(reloadPage).toHaveBeenCalled());
      const saves = apiFetch.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(saves).toHaveLength(2);
      expect(trackSave).toHaveBeenCalledTimes(2);
      await loadsAgain();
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
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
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
    render(React.createElement(PluginConfigurationPanel));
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

    render(React.createElement(PluginConfigurationPanel));
    await waitFor(() => screen.getByText("fleet-client"));
    await act(async () => {
      latestRjsfForm().onChange({ formData: { ...currentRjsfFormData(), protocolVersion: 1 } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Save Changes"));
    });

    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
    const saved = JSON.parse(apiFetch.mock.calls[1][1].body).connections[0];
    expect(saved.protocolVersion).toBe(1);
    expect(saved.fleetSharing?.enabled).not.toBe(true);
  });
});
