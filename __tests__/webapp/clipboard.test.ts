/**
 * @jest-environment jsdom
 */
import { copyText } from "../../src/webapp/utils/clipboard";

const setClipboard = (value: unknown) =>
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });

afterEach(() => setClipboard(undefined));

test("uses the clipboard API where it exists", async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  setClipboard({ writeText });
  await expect(copyText("hello")).resolves.toBe(true);
  expect(writeText).toHaveBeenCalledWith("hello");
});

test.each([
  ["missing, as over plain http", undefined],
  ["refused", { writeText: jest.fn().mockRejectedValue(new Error("denied")) }]
])("falls back to a selection when the API is %s", async (_case, clipboard) => {
  setClipboard(clipboard);
  let copied = "";
  document.execCommand = jest.fn(() => {
    copied = (document.activeElement as HTMLTextAreaElement).value;
    return true;
  });
  await expect(copyText("hello")).resolves.toBe(true);
  expect(copied).toBe("hello");
  expect(document.querySelector("textarea")).toBeNull();
});

test("reports a browser that refuses both", async () => {
  document.execCommand = jest.fn(() => {
    throw new Error("blocked");
  });
  await expect(copyText("hello")).resolves.toBe(false);
  expect(document.querySelector("textarea")).toBeNull();
});
