const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// Contributor guidance that names files which no longer exist sends people
// (and agents) looking in the wrong place. Globs and brace patterns are
// skipped; plain paths must exist.
describe.each([".planning/codebase/CONCERNS.md", "AGENTS.md"])("%s", (doc) => {
  test("every backticked repo path exists", () => {
    const paths = [...read(doc).matchAll(/`((?:src|__tests__|test|scripts|docs)\/[^`\s]*)`/g)]
      .map((m) => m[1])
      .filter((p) => !/[*{}<>]/.test(p));
    const missing = paths.filter((p) => !fs.existsSync(path.join(ROOT, p)));
    expect(missing).toEqual([]);
  });
});

test("AGENTS.md names the React major version the webapp is built with", () => {
  const major = require("../package.json").devDependencies.react.replace(/^\D*/, "").split(".")[0];
  expect(read("AGENTS.md")).toContain(`Target React ${major}.`);
});

test("CONCERNS.md does not describe the strict webapp tsconfig as non-strict", () => {
  const tsconfig = JSON.parse(read("tsconfig.webapp.json"));
  expect(tsconfig.compilerOptions.strict).toBe(true);
  expect(read(".planning/codebase/CONCERNS.md")).not.toMatch(
    /tsconfig\.webapp\.json` sets `strict: false/
  );
});
