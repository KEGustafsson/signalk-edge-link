/**
 * @jest-environment jsdom
 */
import { forgetNotice, readNotice, reloadWith } from "../../src/webapp/utils/reload";

const notice = { message: "Configuration saved.", tokenNote: null };
// jsdom cannot load a page, and reports each try.
let reported: jest.SpyInstance;
const loads = () =>
  reported.mock.calls.filter(([error]) => /navigation/.test(String(error?.message))).length;

beforeEach(() => {
  reported = jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

test("the page loads again, and has the notice until it is forgotten", () => {
  reloadWith(notice);
  expect(loads()).toBe(1);
  expect(readNotice()).toEqual(notice);
  // React can render twice before the page is on screen.
  expect(readNotice()).toEqual(notice);
  forgetNotice();
  expect(readNotice()).toBeNull();
});

test.each([
  "",
  "null",
  "{}",
  '{"message":{},"tokenNote":null}',
  '{"message":"Saved.","tokenNote":{}}'
])("takes nothing else for a notice: %j", (stored) => {
  sessionStorage.setItem("signalkEdgeLinkNotice", stored);
  expect(readNotice()).toBeNull();
  forgetNotice();
});

test("a browser that blocks the storage loads the page all the same", () => {
  for (const method of ["setItem", "getItem", "removeItem"] as const) {
    jest.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new Error("blocked");
    });
  }
  reloadWith(notice);
  expect(loads()).toBe(1);
  expect(readNotice()).toBeNull();
  expect(forgetNotice).not.toThrow();
});
