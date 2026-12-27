/**
 * @jest-environment jsdom
 */
import {
  currentTokenGeneration,
  forgetStoredToken,
  onAuthRequired,
  readStoredToken,
  reportAuthRequired,
  storeToken,
  watchStoredToken
} from "../../src/webapp/utils/authToken";
import { getAuthToken } from "../../src/webapp/utils/apiFetch";

describe("authToken", () => {
  beforeEach(() => {
    delete window.__EDGE_LINK_AUTH__;
    window.localStorage.clear();
  });
  afterEach(() => jest.restoreAllMocks());

  test("storeToken writes the configured key and apiFetch reads it back", () => {
    window.__EDGE_LINK_AUTH__ = { localStorageKey: "customKey" };
    expect(storeToken("  abc  ")).toBe(true);
    expect(window.localStorage.getItem("customKey")).toBe("abc");
    expect(getAuthToken()).toBe("abc");
    forgetStoredToken();
    expect(readStoredToken()).toBe("");
  });

  test("storage that throws is reported, not raised", () => {
    jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    jest.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(storeToken("abc")).toBe(false);
    expect(readStoredToken()).toBe("");
    expect(getAuthToken()).toBe("");
    expect(() => forgetStoredToken()).not.toThrow();
  });

  test("watchStoredToken notices a change by its value or by the report of the browser", () => {
    window.__EDGE_LINK_AUTH__ = { localStorageKey: "customKey" };
    // Null: the other tab has cleared the storage.
    for (const [key, isChange] of [
      ["anotherKey", false],
      ["customKey", true],
      [null, true]
    ] as const) {
      const hasChanged = watchStoredToken();
      window.dispatchEvent(new StorageEvent("storage", { key }));
      expect(hasChanged()).toBe(isChange);
    }
    const hasChanged = watchStoredToken();
    expect(hasChanged()).toBe(false);
    window.localStorage.setItem("customKey", "newer");
    expect(hasChanged()).toBe(true);
  });

  test("a 401 for a request sent before the token changed is ignored", () => {
    const listener = jest.fn();
    const off = onAuthRequired(listener);
    const before = currentTokenGeneration();
    storeToken("new");
    reportAuthRequired("stale", before);
    expect(listener).not.toHaveBeenCalled();
    reportAuthRequired("fresh", currentTokenGeneration());
    expect(listener).toHaveBeenCalledWith("fresh");
    off();
    reportAuthRequired("after unsubscribe", currentTokenGeneration());
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
