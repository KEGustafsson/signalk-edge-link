/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { SendSettings } from "../../../src/webapp/components/SendSettings";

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

function renderSettings(onNotify = jest.fn()) {
  render(<SendSettings connId="c1" onNotify={onNotify} />);
  return onNotify;
}

const SAVE_LABELS = ["Save Delta Timer", "Save Subscription", "Save Sentence Filter"];

describe("SendSettings config file loading", () => {
  beforeEach(() => jest.clearAllMocks());

  test("a failed GET shows the error and keeps Save disabled", async () => {
    (apiFetch as jest.Mock).mockImplementation(() =>
      Promise.resolve(jsonResponse(429, { error: "Too many requests" }))
    );
    const onNotify = renderSettings();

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

  test("a save names the version it changes, then the one it made", async () => {
    const tagged = (body: unknown, tag: string) => ({
      ...jsonResponse(200, body),
      headers: new Headers({ ETag: tag })
    });
    const sent: Array<string | undefined> = [];
    (apiFetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method !== "POST") {
        return Promise.resolve(
          tagged(url.endsWith("delta_timer.json") ? { deltaTimer: 1500 } : {}, '"loaded"')
        );
      }
      sent.push((init.headers as Record<string, string>)["If-Match"]);
      return Promise.resolve(tagged({ success: true, applied: true }, '"saved"'));
    });
    const onNotify = renderSettings();
    const field = await screen.findByLabelText("Delta Timer (ms):");
    await waitFor(() => expect(field).toHaveValue(1500));
    for (const calls of [1, 2]) {
      fireEvent.click(screen.getByText("Save Delta Timer"));
      await waitFor(() => expect(onNotify).toHaveBeenCalledTimes(calls));
    }
    expect(sent).toEqual(['"loaded"', '"saved"']);
  });

  describe.each(SAVE_LABELS)("%s", (label) => {
    const files = { deltaTimer: 1000, context: "*", subscribe: [], excludedSentences: [] };
    const applied = { success: true, applied: true };
    const save = (name: string) => fireEvent.click(screen.getByText(name));

    test.each([
      ["says that the connection does not use it", () => Promise.resolve({ applied: false })],
      ["with an unreadable answer", () => Promise.reject(new SyntaxError("cut off"))]
    ])("warns until the next one of its kind: %s", async (_what, body) => {
      let answers = [body];
      (apiFetch as jest.Mock).mockImplementation((_url: string, init?: RequestInit) => {
        if (init?.method !== "POST") return Promise.resolve(jsonResponse(200, files));
        const json = answers.shift() ?? (() => Promise.resolve(applied));
        return Promise.resolve({ ...jsonResponse(200, {}), clone: () => ({ json }) });
      });
      const onNotify = renderSettings();
      await waitFor(() => expect(screen.getByText(label)).toBeEnabled());
      save(label);
      expect(await screen.findByRole("alert")).toHaveTextContent(/has not confirmed that it uses/);
      expect(onNotify).not.toHaveBeenCalled();

      // The success of another setting does not hide it.
      save(SAVE_LABELS.find((other) => other !== label)!);
      await waitFor(() => expect(onNotify).toHaveBeenCalledTimes(1));
      expect(screen.getByRole("alert")).toBeVisible();
      save(label);
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

      answers = [body];
      save(label);
      fireEvent.click(await screen.findByText("Dismiss"));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  test("an empty {} file is flagged and Save stays available", async () => {
    (apiFetch as jest.Mock).mockImplementation(() => Promise.resolve(jsonResponse(200, {})));
    renderSettings();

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
    renderSettings();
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
    renderSettings();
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
    renderSettings();

    expect(await screen.findByDisplayValue("navigation.position")).toBeInTheDocument();
    expect((screen.getByLabelText("Context:") as HTMLInputElement).value).toBe("*");
    expect(screen.queryByText(/subscription\.json is missing, empty or invalid/)).toBeNull();
  });
});
