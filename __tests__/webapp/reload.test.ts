/**
 * @jest-environment jsdom
 */
import { forgetNotice, readNotice, reloadWith } from "../../src/webapp/utils/reload";

const notice = { message: "Configuration saved.", tokenNote: null };
// jsdom cannot load a page, and reports that.
let reported: jest.SpyInstance;

beforeEach(() => {
  reported = jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

test("the page loads again, and has the notice until it is forgotten", () => {
  reloadWith(notice);
  expect(reported).toHaveBeenCalledTimes(1);
  expect(readNotice()).toEqual(notice);
  // React can render twice before the page is on screen.
  expect(readNotice()).toEqual(notice);
  forgetNotice();
  expect(readNotice()).toBeNull();
});

test("a browser that blocks the storage loads the page all the same", () => {
  for (const method of ["setItem", "getItem", "removeItem"] as const) {
    jest.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new Error("blocked");
    });
  }
  reloadWith(notice);
  expect(reported).toHaveBeenCalledTimes(1);
  expect(readNotice()).toBeNull();
  expect(forgetNotice).not.toThrow();
});
