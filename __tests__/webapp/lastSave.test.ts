/**
 * @jest-environment jsdom
 */
import {
  type Notice,
  comeBack,
  forgetNotice,
  lastSaveHasEnded,
  readNotice,
  reopenSettings,
  tellLater,
  trackSave
} from "../../src/webapp/utils/lastSave";

const SETTINGS = "#/apps/configuration/signalk-edge-link";
const OTHER_PAGE = "#/dashboard";

beforeEach(() => {
  jest.useFakeTimers();
  window.history.replaceState(null, "", SETTINGS);
});
afterEach(() => {
  comeBack();
  jest.useRealTimers();
});

test("leaves the settings and comes back once, without a new entry in the history", () => {
  const entries = window.history.length;
  void reopenSettings();
  expect(window.location.hash).toBe(OTHER_PAGE);
  comeBack();
  expect(window.location.hash).toBe(SETTINGS);
  expect(window.history.length).toBe(entries);

  // The user goes there later.
  window.location.hash = OTHER_PAGE;
  comeBack();
  expect(window.location.hash).toBe(OTHER_PAGE);
});

test("does not come back when the user has chosen another page meanwhile", () => {
  void reopenSettings();
  window.location.hash = "#/log";
  comeBack();
  expect(window.location.hash).toBe("#/log");
  window.location.hash = OTHER_PAGE;
  comeBack();
  expect(window.location.hash).toBe(OTHER_PAGE);
});

test("goes on after 3 seconds when Signal K stays on its page", async () => {
  let hasStayed = false;
  void reopenSettings().then(() => (hasStayed = true));
  await jest.advanceTimersByTimeAsync(2_999);
  expect(hasStayed).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(hasStayed).toBe(true);
});

test("keeps what a save has led to until that is forgotten", () => {
  const notice: Notice = { type: "error", message: "Failed", tokenNote: null, settings: null };
  expect(readNotice()).toBeNull();
  tellLater(notice);
  // React can render twice before the page is on screen.
  expect([readNotice(), readNotice()]).toEqual([notice, notice]);
  forgetNotice();
  expect(readNotice()).toBeNull();
});

test("drops the settings of a save after 5 seconds, and nothing else", () => {
  const settings = {
    connections: [],
    managementApiToken: "a-token",
    requireManagementApiToken: false,
    expandedIndex: null
  };
  tellLater({ type: "success", message: "Saved.", tokenNote: "Note", settings });
  jest.advanceTimersByTime(4_999);
  expect(readNotice()?.settings).toBe(settings);
  jest.advanceTimersByTime(1);
  expect(readNotice()).toEqual({
    type: "success",
    message: "Saved.",
    tokenNote: "Note",
    settings: null
  });
});

test("waits for the end of the last save, but not for ever", async () => {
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
  // The settings that are opened again belong to that save.
  void reopenSettings();
  expect(await lastSaveHasEnded()).toBeNull();
});
