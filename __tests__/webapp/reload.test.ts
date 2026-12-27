/**
 * @jest-environment jsdom
 */
import {
  type Notice,
  forgetNotice,
  lastSaveHasEnded,
  readNotice,
  reloadPage,
  tellLater,
  trackSave
} from "../../src/webapp/utils/reload";

const notice: Notice = { type: "success", message: "Configuration saved.", tokenNote: null };
// The router of Signal K keeps its own state there.
const router = { key: "abc", idx: 1 };

beforeEach(() => window.history.replaceState(router, ""));
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test("the page loads again, and has the notice until it is forgotten", () => {
  // jsdom cannot load a page, and reports each try.
  const reported = jest.spyOn(console, "error").mockImplementation(() => undefined);
  tellLater(notice);
  reloadPage();
  expect(reported.mock.calls.map(([error]) => String(error?.message))).toEqual([
    expect.stringMatching(/navigation/)
  ]);
  expect(readNotice()).toEqual(notice);
  // React can render twice before the page is on screen.
  expect(readNotice()).toEqual(notice);
  forgetNotice();
  expect(readNotice()).toBeNull();
  expect(window.history.state).toEqual(router);
});

test("a browser that refuses to keep the notice loads the page all the same", () => {
  const reported = jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(window.history, "replaceState").mockImplementation(() => {
    throw new DOMException("Too many calls", "SecurityError");
  });
  tellLater(notice);
  reloadPage();
  expect(reported).toHaveBeenCalledTimes(1);
  expect(readNotice()).toBeNull();
  // Nor does it matter when the notice cannot be taken away.
  jest.spyOn(window.history, "state", "get").mockReturnValue({ signalkEdgeLinkNotice: notice });
  expect(forgetNotice).not.toThrow();
});

test("what the user has not seen yet is told after the next load of the page", () => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  const failed: Notice = { type: "error", message: "Disk full", tokenNote: null };
  tellLater(failed);
  // The user is on another page, which has its own entry in the history.
  expect(readNotice()).toBeNull();
  reloadPage();
  expect(readNotice()).toEqual(failed);
});

test("a load of the page with nothing to tell leaves the history as it is", () => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.isolateModules(() => jest.requireActual("../../src/webapp/utils/reload").reloadPage());
  expect(window.history.state).toEqual(router);
});

test("without a notice, the history stays as it is", () => {
  for (const state of [router, null]) {
    window.history.replaceState(state, "");
    expect(readNotice()).toBeNull();
    forgetNotice();
    expect(window.history.state).toEqual(state);
  }
});

test.each([
  ["a text", "Saved."],
  ["a notice of another kind", { type: "saving", message: "Saved.", tokenNote: null }],
  ["an object in place of a text", { type: "error", message: {}, tokenNote: null }],
  ["half a notice", { type: "success", message: "Saved." }],
  ["a note that is no text", { type: "success", message: "Saved.", tokenNote: {} }]
])("does not show %s that something else has stored", (_name, signalkEdgeLinkNotice) => {
  window.history.replaceState({ ...router, signalkEdgeLinkNotice }, "");
  expect(readNotice()).toBeNull();
});

test("waits for the end of the last save, but not for ever", async () => {
  jest.useFakeTimers();
  expect(await lastSaveHasEnded()).toBeNull();

  let end = (): void => undefined;
  trackSave(new Promise((resolve) => (end = resolve)));
  // Two clicks: the second save does nothing while the first is under way.
  trackSave(Promise.resolve());
  const hasEnded = lastSaveHasEnded();
  await jest.advanceTimersByTimeAsync(4_999);
  expect(await Promise.race([hasEnded, "waits"])).toBe("waits");
  await jest.advanceTimersByTimeAsync(1);
  expect(await hasEnded).toBe(false);

  const again = lastSaveHasEnded();
  end();
  expect(await again).toBe(true);
});
