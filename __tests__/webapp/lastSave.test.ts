/**
 * @jest-environment jsdom
 */
import { afterSave, closePanel, lastSaved, openPanel } from "../../src/webapp/utils/lastSave";

const SETTINGS = "#/apps/configuration/signalk-edge-link";
const OTHER_PAGE = "#/dashboard";
const SAVED = { message: "Saved.", tokenNote: null, configuration: {} };

beforeEach(() => {
  jest.useFakeTimers();
  window.history.replaceState(null, "", SETTINGS);
});
afterEach(closePanel);

test("leaves the settings and comes back once, without a new entry in the history", () => {
  const entries = window.history.length;
  openPanel();
  afterSave(SAVED, true);
  expect(window.location.hash).toBe(OTHER_PAGE);
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
  expect(window.history.length).toBe(entries);
  expect(openPanel()).toBe(false);
  expect(lastSaved()).toBe(SAVED);

  // The user goes there later.
  window.location.hash = OTHER_PAGE;
  closePanel();
  expect(window.location.hash).toBe(OTHER_PAGE);
  expect(lastSaved()).toBeNull();
});

test("forgets the result when the user has chosen another page meanwhile", () => {
  openPanel();
  afterSave(SAVED, true);
  window.location.hash = "#/log";
  closePanel();
  expect(window.location.hash).toBe("#/log");
  expect(lastSaved()).toBeNull();
});

test("forgets the result after 5 seconds", () => {
  openPanel();
  afterSave(SAVED, true);
  closePanel();
  jest.advanceTimersByTime(5_000);
  expect(lastSaved()).toBeNull();
});

test("comes back without the result when an earlier save ends before the page has changed", () => {
  openPanel();
  afterSave(SAVED, true);
  afterSave(SAVED, false);
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
  expect(lastSaved()).toBeNull();
});

test("leaves it to the next panel when none is open", () => {
  afterSave(SAVED, false);
  expect(window.location.hash).toBe(SETTINGS);
  expect(openPanel()).toBe(true);
  expect(window.location.hash).toBe(OTHER_PAGE);
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
  expect(openPanel()).toBe(false);
  expect(lastSaved()).toBeNull();
});
