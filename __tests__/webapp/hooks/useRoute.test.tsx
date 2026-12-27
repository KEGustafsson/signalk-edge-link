/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { parseRoute, routeHash, useRoute } from "../../../src/webapp/hooks/useRoute";

test.each([
  ["", null, "overview"],
  ["#/", null, "overview"],
  ["#/connections/", null, "overview"],
  ["#/connections/boat", "boat", "overview"],
  ["#/connections/boat/details", "boat", "details"],
  ["#/connections/boat/nonsense", "boat", "overview"],
  ["#/connections/a%2Fb/send", "a/b", "send"],
  ["#/connections/%E0%A4%A", null, "overview"]
])("parseRoute(%j)", (hash, connectionId, tab) => {
  expect(parseRoute(hash)).toEqual({ connectionId, tab });
});

test("the setup has an address for each step", () => {
  expect(parseRoute("#/setup").setup).toBe("choose");
  expect(parseRoute("#/setup/code").setup).toBe("code");
});

test("a route survives the trip through the URL", () => {
  const route = { connectionId: "a/b c", tab: "details" } as const;
  expect(parseRoute(routeHash(route))).toEqual(route);
});

test("navigating updates the URL, and the back button updates the route", () => {
  window.location.hash = "";
  const { result } = renderHook(() => useRoute());
  act(() => result.current[1]({ connectionId: "boat", tab: "send" }));
  expect(window.location.hash).toBe("#/connections/boat/send");
  expect(result.current[0]).toEqual({ connectionId: "boat", tab: "send" });

  act(() => {
    window.location.hash = "#/";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(result.current[0].connectionId).toBeNull();
});
