/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { SubscriptionCard } from "../../../../src/webapp/components/cards/SubscriptionCard";
import type { SubscriptionConfig } from "../../../../src/webapp/types";

jest.mock("../../../../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  getTokenHelpText: () => "",
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid."
}));

const { apiFetch } = require("../../../../src/webapp/utils/apiFetch");

const answer = { success: true, applied: true };
const SAVED = { status: 200, ok: true, clone: () => ({ json: () => Promise.resolve(answer) }) };

const baseConfig: SubscriptionConfig = {
  context: "vessels.self",
  subscribe: [{ path: "navigation.position" }]
};

describe("SubscriptionCard", () => {
  beforeEach(() => jest.clearAllMocks());

  test("renders context and existing paths from config", () => {
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={() => {}} onSaved={() => {}} />
    );
    expect(screen.getByText("Subscription Configuration")).toBeInTheDocument();
    expect(screen.getByDisplayValue("vessels.self")).toBeInTheDocument();
    expect(screen.getByDisplayValue("navigation.position")).toBeInTheDocument();
  });

  test("Add Path appends an empty path input", () => {
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={() => {}} onSaved={() => {}} />
    );
    const before = screen.getAllByPlaceholderText("navigation.position").length;
    fireEvent.click(screen.getByText("Add Path"));
    expect(screen.getAllByPlaceholderText("navigation.position").length).toBe(before + 1);
  });

  test("save posts config and notifies success", async () => {
    (apiFetch as jest.Mock).mockResolvedValue(SAVED);
    const onSaved = jest.fn();
    const onNotify = jest.fn();
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={onNotify} onSaved={onSaved} />
    );

    fireEvent.click(screen.getByText("Save Subscription"));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onNotify).toHaveBeenCalledWith(expect.stringMatching(/saved successfully/i), "success");
    expect(apiFetch).toHaveBeenCalledWith(
      expect.stringContaining("subscription.json"),
      expect.objectContaining({ method: "POST" })
    );
  });

  test("save failure notifies error", async () => {
    (apiFetch as jest.Mock).mockResolvedValue({ status: 500, ok: false });
    const onNotify = jest.fn();
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={onNotify} onSaved={() => {}} />
    );

    fireEvent.click(screen.getByText("Save Subscription"));

    await waitFor(() =>
      expect(onNotify).toHaveBeenCalledWith(
        expect.stringMatching(/Error saving subscription/i),
        "error"
      )
    );
  });

  test("Save inside the JSON debounce window posts the edited JSON", async () => {
    (apiFetch as jest.Mock).mockResolvedValue(SAVED);
    const onSaved = jest.fn();
    render(
      <SubscriptionCard
        connId="c1"
        config={{
          context: "vessels.self",
          subscribe: [{ path: "navigation.position", period: 1000 }]
        }}
        onNotify={() => {}}
        onSaved={onSaved}
      />
    );
    const edited = {
      context: "vessels.self",
      subscribe: [{ path: "navigation.position", period: 5000 }, { path: "environment.wind.*" }]
    };
    fireEvent.change(screen.getByLabelText("JSON Editor"), {
      target: { value: JSON.stringify(edited) }
    });
    fireEvent.click(screen.getByText("Save Subscription"));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body)).toEqual(edited);
    expect(screen.getByDisplayValue("environment.wind.*")).toBeInTheDocument();
  });

  test("invalid JSON blocks Save with a visible error", () => {
    jest.useFakeTimers();
    try {
      const onNotify = jest.fn();
      render(
        <SubscriptionCard connId="c1" config={baseConfig} onNotify={onNotify} onSaved={() => {}} />
      );
      fireEvent.change(screen.getByLabelText("JSON Editor"), {
        target: { value: '{"context":"*","subscribe":[{"path":"a"},]}' }
      });
      act(() => {
        jest.advanceTimersByTime(400);
      });
      fireEvent.click(screen.getByText("Save Subscription"));

      expect(apiFetch).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(/nothing was saved/);
      expect(onNotify).toHaveBeenCalledWith(
        expect.stringMatching(/Error saving subscription: JSON editor/),
        "error"
      );
      expect(onNotify).not.toHaveBeenCalledWith(expect.anything(), "success");
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([
    ['"intervalSec": "60"', "meta.intervalSec"],
    ['"maxPathsPerPacket": "50"', "meta.maxPathsPerPacket"],
    ['"includePathsMatching": 5', "meta.includePathsMatching"]
  ])("a metadata field of the wrong type (%s) blocks Save", (field, name) => {
    const onNotify = jest.fn();
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={onNotify} onSaved={() => {}} />
    );
    fireEvent.change(screen.getByLabelText("JSON Editor"), {
      target: {
        value: `{"context":"*","subscribe":[{"path":"a"}],"meta":{"enabled":true,${field}}}`
      }
    });
    fireEvent.click(screen.getByText("Save Subscription"));

    expect(apiFetch).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(name);
    expect(onNotify).not.toHaveBeenCalledWith(expect.anything(), "success");
  });

  test('a non-boolean "meta.enabled" blocks Save instead of dropping the metadata', () => {
    const onNotify = jest.fn();
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={onNotify} onSaved={() => {}} />
    );
    fireEvent.change(screen.getByLabelText("JSON Editor"), {
      target: {
        value:
          '{"context":"*","subscribe":[{"path":"a"}],"meta":{"enabled":"true","intervalSec":60}}'
      }
    });
    fireEvent.click(screen.getByText("Save Subscription"));

    expect(apiFetch).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("meta.enabled");
    expect(onNotify).not.toHaveBeenCalledWith(expect.anything(), "success");
  });

  test('an explicit "meta.enabled": false still saves without metadata', async () => {
    (apiFetch as jest.Mock).mockResolvedValue(SAVED);
    const onSaved = jest.fn();
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={() => {}} onSaved={onSaved} />
    );
    fireEvent.change(screen.getByLabelText("JSON Editor"), {
      target: { value: '{"context":"*","subscribe":[{"path":"a"}],"meta":{"enabled":false}}' }
    });
    fireEvent.click(screen.getByText("Save Subscription"));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body).meta).toBeUndefined();
  });

  test("omitted metadata fields still take their defaults", async () => {
    (apiFetch as jest.Mock).mockResolvedValue(SAVED);
    const onSaved = jest.fn();
    render(
      <SubscriptionCard connId="c1" config={baseConfig} onNotify={() => {}} onSaved={onSaved} />
    );
    fireEvent.change(screen.getByLabelText("JSON Editor"), {
      target: {
        value:
          '{"context":"*","subscribe":[{"path":"a"}],"meta":{"enabled":true,"includePathsMatching":null}}'
      }
    });
    fireEvent.click(screen.getByText("Save Subscription"));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body).meta).toEqual({
      enabled: true,
      intervalSec: 300,
      includePathsMatching: null,
      maxPathsPerPacket: 500
    });
  });

  test("JSON that changes no field does not swallow the next form edit", async () => {
    jest.useFakeTimers();
    try {
      (apiFetch as jest.Mock).mockResolvedValue(SAVED);
      const onSaved = jest.fn();
      render(
        <SubscriptionCard connId="c1" config={baseConfig} onNotify={() => {}} onSaved={onSaved} />
      );
      // Same context, no subscribe, metadata still off: nothing in the form changes.
      fireEvent.change(screen.getByLabelText("JSON Editor"), {
        target: { value: '{"context":"vessels.self"}' }
      });
      act(() => {
        jest.advanceTimersByTime(400);
      });
      fireEvent.change(screen.getByLabelText("Context:"), { target: { value: "vessels.other" } });
      fireEvent.click(screen.getByText("Save Subscription"));

      await act(async () => {
        await Promise.resolve();
      });
      expect(JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body).context).toBe(
        "vessels.other"
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("path inputs and Remove buttons are labelled per path", () => {
    render(
      <SubscriptionCard
        connId="c1"
        config={{ context: "*", subscribe: [{ path: "a.b" }, { path: "c.d" }] }}
        onNotify={() => {}}
        onSaved={() => {}}
      />
    );
    expect(screen.getByLabelText("Subscription path 2")).toHaveValue("c.d");
    fireEvent.click(screen.getByRole("button", { name: "Remove path a.b" }));
    expect(screen.queryByDisplayValue("a.b")).not.toBeInTheDocument();
    expect(screen.getByDisplayValue("c.d")).toBeInTheDocument();
  });
});
