/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, within } from "@testing-library/react";
import { HealthPanel } from "../../../src/webapp/components/HealthPanel";
import type { LinkHealth } from "../../../src/shared/link-health";

const down: LinkHealth = {
  level: "down",
  headline: "No answer from the other end",
  checks: [
    { id: "running", label: "Running on this server", state: "pass" },
    { id: "contact", label: "The other end answers", state: "fail" },
    { id: "data", label: "Data is being sent", state: "waiting" }
  ],
  findings: [
    {
      code: "no-reply",
      severity: "down",
      title: "No answer from the other end",
      detail: "Nothing has come back yet.",
      steps: ["Check the server.", "Forward the port."]
    },
    {
      code: "updates-dropped",
      severity: "info",
      title: "12 updates were skipped",
      detail: "Too fast.",
      steps: []
    }
  ]
};

const ok: LinkHealth = {
  level: "ok",
  headline: "Sending data",
  checks: down.checks.map((check) => ({ ...check, state: "pass" })),
  findings: [down.findings[1]]
};

test("a problem shows its explanation and steps, without repeating the headline", () => {
  render(<HealthPanel health={down} />);
  const panel = screen.getByRole("region", { name: "Connection status" });
  expect(panel).toHaveAttribute("data-level", "down");
  expect(screen.getAllByText("No answer from the other end")).toHaveLength(1);
  expect(screen.getByText("Nothing has come back yet.")).toBeVisible();
  expect(screen.getByText("Forward the port.")).toBeVisible();
});

test("each check says its result in words, not only in colour", () => {
  render(<HealthPanel health={down} />);
  const checks = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(checks).toEqual(
    expect.arrayContaining([
      "Running on this server: yes",
      "The other end answers: no",
      "Data is being sent: not yet"
    ])
  );
});

test("notes on a working connection stay folded away", () => {
  render(<HealthPanel health={ok} />);
  const note = screen.getByText("12 updates were skipped").closest("details");
  expect(note).not.toHaveAttribute("open");
  expect(within(note as HTMLElement).getByText("Too fast.")).toBeInTheDocument();
});

test("a stale verdict is not shown as the current one", () => {
  render(<HealthPanel health={ok} stale />);
  expect(screen.getByRole("status")).toHaveTextContent("Last known: Sending data");
  for (const check of screen.getAllByRole("listitem")) {
    expect(check).toHaveTextContent(/: last known, (yes|no|not yet)$/);
  }
  expect(screen.getByRole("region", { name: "Connection status" })).toHaveAttribute(
    "data-level",
    "unknown"
  );
});
