"use strict";

const { createRememberedSources } = require("../../lib/domain/source-registry/remembered-sources");

const entry = (length, tsMs = 0) => ({ source: { label: "x" }, tsMs, length });

describe("remembered sources", () => {
  test("drops the oldest entries to stay within the total JSON length", () => {
    const remembered = createRememberedSources(10, 100);
    remembered.set("a", entry(40));
    remembered.set("b", entry(40));
    remembered.set("c", entry(40));

    expect(remembered.get("a")).toBeUndefined();
    expect(remembered.get("b")).toBeDefined();
    expect(remembered.get("c")).toBeDefined();
  });

  test("drops the oldest entries to stay within the entry count", () => {
    const remembered = createRememberedSources(2, 1000);
    remembered.set("a", entry(1));
    remembered.set("b", entry(1));
    remembered.set("a", entry(1, 5));
    remembered.set("c", entry(1));

    expect(remembered.get("b")).toBeUndefined();
    expect(remembered.get("a").tsMs).toBe(5);
    expect(remembered.get("c")).toBeDefined();
  });

  test("replacing an entry counts only its new length", () => {
    const remembered = createRememberedSources(10, 100);
    remembered.set("a", entry(60));
    remembered.set("a", entry(30));
    remembered.set("b", entry(60));

    expect(remembered.get("a")).toBeDefined();
    expect(remembered.get("b")).toBeDefined();
  });
});
