/**
 * @jest-environment jsdom
 */
import { forgetNotice, readNotice, reloadWith } from "../../src/webapp/utils/reload";

const notice = { message: "Configuration saved.", tokenNote: null };

test("the page loads again, and has the notice until it is forgotten", () => {
  // jsdom cannot load a page, and reports each try.
  const reported = jest.spyOn(console, "error").mockImplementation(() => undefined);
  // The router of Signal K keeps its own state there.
  window.history.replaceState({ key: "abc", idx: 1 }, "");
  expect(readNotice()).toBeNull();
  reloadWith(notice);
  expect(reported.mock.calls.map(([error]) => String(error?.message))).toEqual([
    expect.stringMatching(/navigation/)
  ]);
  reported.mockRestore();
  expect(readNotice()).toEqual(notice);
  // React can render twice before the page is on screen.
  expect(readNotice()).toEqual(notice);
  forgetNotice();
  expect(readNotice()).toBeNull();
  expect(window.history.state).toEqual({ key: "abc", idx: 1 });
});

test("without a notice, the history stays as it is", () => {
  window.history.replaceState(null, "");
  expect(readNotice()).toBeNull();
  forgetNotice();
  expect(window.history.state).toBeNull();
});
