/**
 * @jest-environment jsdom
 */
import {
  currentTokenGeneration,
  forgetStoredToken,
  onAuthRequired,
  readStoredToken,
  reportAuthRequired,
  storeToken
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

  test("counts a change that another tab makes to the stored token", () => {
    window.__EDGE_LINK_AUTH__ = { localStorageKey: "customKey" };
    const before = currentTokenGeneration();
    // Null: the other tab has cleared the storage.
    for (const key of ["customKey", null, "anotherKey"]) {
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }
    expect(currentTokenGeneration()).toBe(before + 2);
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
