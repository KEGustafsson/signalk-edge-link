const pkg = require("../package.json");

// `npm publish` must not ship a build that skipped the CI checks.
describe("package publish gate", () => {
  test("prepublishOnly runs the CI-equivalent check script", () => {
    expect(pkg.scripts.prepublishOnly).toBe("npm run verify:ci-local");
  });

  test.each([
    "check:ts",
    "lint",
    "test:coverage",
    "check:ts:webapp",
    "build",
    "check:release-docs"
  ])("verify:ci-local runs %s", (script) => {
    expect(pkg.scripts["verify:ci-local"]).toContain(`npm run ${script}`);
  });
});
