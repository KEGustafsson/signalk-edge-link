/**
 * @jest-environment jsdom
 */
import { afterSave, closePanel, openPanel, takeSaved } from "../../src/webapp/utils/lastSave";

const SETTINGS = "#/apps/configuration/signalk-edge-link";
const OTHER_PAGE = "#/dashboard";

const SAVED = { message: "Saved.", tokenNote: null, configuration: {} };

beforeEach(() => {
  jest.useFakeTimers();
  window.history.replaceState(null, "", SETTINGS);
  openPanel();
});

test("leaves the settings and comes back once, without a new entry in the history", () => {
  const entries = window.history.length;
  afterSave(SAVED);
  expect(window.location.hash).toBe(OTHER_PAGE);
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
  expect(window.history.length).toBe(entries);

  // The user goes there later.
  openPanel();
  window.location.hash = OTHER_PAGE;
  closePanel();
  expect(window.location.hash).toBe(OTHER_PAGE);
});

test("does not come back when the user has chosen another page meanwhile", () => {
  afterSave(SAVED);
  window.location.hash = "#/log";
  closePanel();
  expect(window.location.hash).toBe("#/log");
});

test("hands the result over for 5 seconds, and only to one panel", () => {
  afterSave(SAVED);
  closePanel();
  expect(takeSaved()).toBe(SAVED);
  expect(takeSaved()).toBeNull();
  openPanel();
  afterSave(SAVED);
  jest.advanceTimersByTime(5_000);
  expect(takeSaved()).toBeNull();
});
