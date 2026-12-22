/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { useTheme } from "../../../src/webapp/hooks/useTheme";

beforeEach(() => window.localStorage.clear());

test("follows the device until a theme is chosen, then remembers it", () => {
  const first = renderHook(() => useTheme());
  expect(first.result.current[0]).toBe("auto");
  expect(document.documentElement).not.toHaveAttribute("data-theme");

  act(() => first.result.current[1]("night"));
  expect(document.documentElement).toHaveAttribute("data-theme", "night");
  first.unmount();

  const second = renderHook(() => useTheme());
  expect(second.result.current[0]).toBe("night");
  act(() => second.result.current[1]("auto"));
  expect(document.documentElement).not.toHaveAttribute("data-theme");
});

test("works without storage", () => {
  const blocked = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  const { result } = renderHook(() => useTheme());
  expect(result.current[0]).toBe("auto");
  blocked.mockRestore();
});
