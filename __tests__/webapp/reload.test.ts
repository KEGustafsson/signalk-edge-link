/**
 * @jest-environment jsdom
 */
import {
  forgetNotice,
  pageIsStale,
  readNotice,
  reloadWith,
  trackSave
} from "../../src/webapp/utils/reload";

const notice = { message: "Configuration saved.", tokenNote: null };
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
  reloadWith(notice);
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
  reloadWith(notice);
  expect(reported).toHaveBeenCalledTimes(1);
  expect(readNotice()).toBeNull();
  // Nor does it matter when the notice cannot be taken away.
  jest.spyOn(window.history, "state", "get").mockReturnValue({ signalkEdgeLinkNotice: notice });
  expect(forgetNotice).not.toThrow();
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
  ["an object in place of a text", { message: {}, tokenNote: null }],
  ["half a notice", { message: "Saved." }],
  ["a note that is no text", { message: "Saved.", tokenNote: {} }]
])("does not show %s that something else has stored", (_name, signalkEdgeLinkNotice) => {
  window.history.replaceState({ ...router, signalkEdgeLinkNotice }, "");
  expect(readNotice()).toBeNull();
});

test("the page can be stale once a save has ended, or does not end", async () => {
  jest.useFakeTimers();
  expect(await pageIsStale()).toBe(false);

  let end = (): void => undefined;
  trackSave(new Promise((resolve) => (end = resolve)));
  const afterSave = pageIsStale();
  expect(await Promise.race([afterSave, "under way"])).toBe("under way");
  end();
  expect(await afterSave).toBe(true);

  trackSave(new Promise(() => undefined));
  const withoutEnd = pageIsStale();
  jest.advanceTimersByTime(14_999);
  expect(await Promise.race([withoutEnd, "waits"])).toBe("waits");
  jest.advanceTimersByTime(1);
  expect(await withoutEnd).toBe(true);
});
