/**
 * @jest-environment jsdom
 */
import { closePanel, openPanel, reopenSettings } from "../../src/webapp/utils/lastSave";

const SETTINGS = "#/apps/configuration/signalk-edge-link";
const OTHER_PAGE = "#/dashboard";

beforeEach(() => window.history.replaceState(null, "", SETTINGS));
afterEach(() => closePanel());

test("leaves the settings and comes back once, without a new entry in the history", () => {
  const entries = window.history.length;
  openPanel();
  reopenSettings();
  expect(window.location.hash).toBe(OTHER_PAGE);
  // An earlier save ends before the page has changed.
  reopenSettings();
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
  expect(window.history.length).toBe(entries);
  expect(openPanel()).toBe(false);

  // The user goes there later.
  window.location.hash = OTHER_PAGE;
  closePanel();
  expect(window.location.hash).toBe(OTHER_PAGE);
});

test("does not come back when the user has chosen another page meanwhile", () => {
  openPanel();
  reopenSettings();
  window.location.hash = "#/log";
  closePanel();
  expect(window.location.hash).toBe("#/log");
});

test("comes back to the settings when a save ends just as the user leaves them", () => {
  openPanel();
  window.location.hash = "#/log";
  reopenSettings();
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
});

test("leaves it to the next panel when none is open", () => {
  reopenSettings();
  expect(window.location.hash).toBe(SETTINGS);
  expect(openPanel()).toBe(true);
  expect(window.location.hash).toBe(OTHER_PAGE);
  closePanel();
  expect(window.location.hash).toBe(SETTINGS);
  expect(openPanel()).toBe(false);
});
