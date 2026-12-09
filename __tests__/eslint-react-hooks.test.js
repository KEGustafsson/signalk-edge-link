const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
// Run the CLI in a child process: jest's moduleNameMapper rewrites eslint's
// own `../../lib/*` requires, so the Node API cannot be loaded in-process.
const ESLINT_BIN = path.join(
  path.dirname(require.resolve("eslint/package.json")),
  "bin",
  "eslint.js"
);

function ruleIds(code, filePath) {
  const out = spawnSync(
    process.execPath,
    [ESLINT_BIN, "--stdin", "--stdin-filename", filePath, "--format", "json"],
    { cwd: ROOT, input: code, encoding: "utf8", timeout: 60000 }
  );
  const [result] = JSON.parse(out.stdout);
  return result.messages.map((m) => `${m.ruleId}:${m.severity}`);
}

// The web UI lint override must apply the React hooks rules; a conditional
// hook or a stale effect dependency otherwise passes `npm run lint`.
describe("eslint react-hooks rules for src/webapp", () => {
  test("a conditional hook is an error", () => {
    const code = [
      'import { useState } from "react";',
      "export function C({ on }: { on: boolean }) {",
      "  if (on) {",
      "    useState(0);",
      "  }",
      "  return null;",
      "}"
    ].join("\n");
    expect(ruleIds(code, "src/webapp/components/Example.tsx")).toContain(
      "react-hooks/rules-of-hooks:2"
    );
  });

  test("a missing effect dependency is an error", () => {
    const code = [
      'import { useEffect } from "react";',
      "export function C({ id }: { id: string }) {",
      "  useEffect(() => {",
      "    console.warn(id);",
      "  }, []);",
      "  return null;",
      "}"
    ].join("\n");
    expect(ruleIds(code, "src/webapp/components/Example.tsx")).toContain(
      "react-hooks/exhaustive-deps:2"
    );
  });
});
