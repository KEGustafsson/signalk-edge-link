/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import {
  ConnectionsHome,
  roleText,
  summaryText
} from "../../../src/webapp/components/ConnectionsHome";
import type { HealthLevel } from "../../../src/shared/link-health";
import type { ConnectionInfo } from "../../../src/webapp/types";

function connection(id: string, level?: HealthLevel, over = {}): ConnectionInfo {
  return {
    id,
    name: id,
    type: "client",
    port: 4446,
    address: "shore",
    ...(level && {
      health: {
        level,
        headline: `${id} headline`,
        checks: [],
        findings:
          level === "ok"
            ? []
            : [{ code: "x", severity: level, title: `${id} title`, detail: "Detail.", steps: [] }]
      }
    }),
    ...over
  };
}

test("connections that need something done come first, then configured order", () => {
  render(
    <ConnectionsHome
      connections={[
        connection("alpha", "ok"),
        connection("bravo", "idle"),
        connection("charlie", "ok"),
        connection("delta", "down")
      ]}
    />
  );
  expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
    "#/connections/delta",
    "#/connections/bravo",
    "#/connections/alpha",
    "#/connections/charlie"
  ]);
  expect(screen.getByText("delta title.")).toBeInTheDocument();
  expect(screen.queryByText("alpha title.")).not.toBeInTheDocument();
});

test.each([
  [["ok", "ok"], "All 2 connections are working"],
  [["ok", "down"], "1 of 2 connections needs your attention"],
  [["attention", "down", "idle"], "2 of 3 connections need your attention"],
  [["ok", "idle"], "1 of 2 connections working, the others are waiting"]
] as Array<[HealthLevel[], string]>)("summary for %j", (levels, text) => {
  expect(summaryText(levels.map((level, i) => connection(`c${i}`, level)))).toBe(text);
});

test.each([
  [{}, "Sends to shore, UDP port 4446"],
  [{ address: undefined }, "Sends to UDP port 4446"],
  [{ port: undefined }, "Sends to shore"],
  [{ address: undefined, port: undefined }, "Sends data"],
  [{ type: "server" }, "Receives on UDP port 4446"],
  [{ type: "server", port: undefined }, "Receives data"]
])("role text for %j", (over, text) => {
  expect(roleText(connection("a", "ok", over))).toBe(text);
});
