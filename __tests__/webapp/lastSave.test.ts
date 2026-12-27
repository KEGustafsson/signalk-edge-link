/**
 * @jest-environment jsdom
 */
import { afterSave, closePanel, openPanel } from "../../src/webapp/utils/lastSave";

const SETTINGS = "#/apps/configuration/signalk-edge-link";
const OTHER_PAGE = "#/dashboard";

beforeEach(() => {
  window.history.replaceState(null, "", SETTINGS);
  openPanel();
});

test("leaves the settings and comes back once, without a new entry in the history", () => {
  const entries = window.history.length;
  afterSave({ message: "Saved.", tokenNote: null });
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
  afterSave({ message: "Saved.", tokenNote: null });
  window.location.hash = "#/log";
  closePanel();
  expect(window.location.hash).toBe("#/log");
});
