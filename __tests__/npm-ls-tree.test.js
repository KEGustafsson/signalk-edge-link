"use strict";

/**
 * The npm audit test decides whether an advisory reaches the shipped bundle
 * from the `npm ls` tree. A lookup that does not finish must fail that check,
 * not read as "not bundled" and drop the package from the offenders.
 */

const { readNpmLsTree } = require("./helpers/npm-ls-tree");

const TREE = { dependencies: { ajv: { version: "8.0.0" } } };
const opts = (exec) => ({ exec, cwd: "/tmp", timeout: 1000 });

function failing(props) {
  return () => {
    throw Object.assign(new Error("npm ls failed"), props);
  };
}

describe("readNpmLsTree", () => {
  test("returns the parsed tree of a successful lookup", () => {
    expect(
      readNpmLsTree(
        "ajv",
        opts(() => JSON.stringify(TREE))
      )
    ).toEqual(TREE);
  });

  test("uses the tree a non-zero exit still prints", () => {
    const exec = failing({ status: 1, stdout: JSON.stringify(TREE) });
    expect(readNpmLsTree("ajv", opts(exec))).toEqual(TREE);
  });

  test("a timed-out lookup throws, even with output so far", () => {
    const exec = failing({ code: "ETIMEDOUT", signal: "SIGTERM", stdout: "{}" });
    expect(() => readNpmLsTree("ajv", opts(exec))).toThrow(/did not finish \(ETIMEDOUT\)/);
  });

  test("a lookup killed by a signal throws", () => {
    const exec = failing({ signal: "SIGKILL", stdout: "" });
    expect(() => readNpmLsTree("ajv", opts(exec))).toThrow(/did not finish \(SIGKILL\)/);
  });

  test("a failure without output throws", () => {
    const exec = failing({ status: 1, stdout: "" });
    expect(() => readNpmLsTree("ajv", opts(exec))).toThrow(/failed without output/);
  });

  test("output that is not JSON throws", () => {
    const exec = failing({ status: 1, stdout: "{ truncated" });
    expect(() => readNpmLsTree("ajv", opts(exec))).toThrow(/printed no JSON tree/);
  });
});
