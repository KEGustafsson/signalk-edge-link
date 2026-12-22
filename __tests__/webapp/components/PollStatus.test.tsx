/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import { PollStatus } from "../../../src/webapp/components/PollStatus";

test("a failing first poll says why there are no figures", () => {
  render(
    <PollStatus
      hasData={false}
      status={{
        lastError: { message: "Metrics unavailable (HTTP 503)", at: Date.now() - 2000 },
        updatedAt: null
      }}
    />
  );
  expect(screen.getByRole("alert")).toHaveTextContent("Metrics unavailable (HTTP 503) (2s ago).");
  expect(screen.getByRole("alert")).not.toHaveTextContent("last successful update");
});

test("stale figures carry the poll error and their age", () => {
  render(
    <PollStatus
      hasData
      status={{
        lastError: { message: "Metrics unavailable (HTTP 429)", at: Date.now() },
        updatedAt: Date.now() - 45000
      }}
    />
  );
  expect(screen.getByRole("alert")).toHaveTextContent("from the last successful update");
  expect(screen.getByText("Updated 45s ago")).toBeInTheDocument();
});

test("recovery is announced in a persistent status region, once", () => {
  const { rerender } = render(
    <PollStatus
      hasData
      status={{
        lastError: { message: "Metrics unavailable (HTTP 503)", at: Date.now() - 20000 },
        updatedAt: Date.now() - 45000
      }}
    />
  );
  const region = screen.getByRole("status");

  const recoveredAt = Date.now();
  rerender(<PollStatus hasData status={{ lastError: null, updatedAt: recoveredAt }} />);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // Same element: a live region announces changes only to an existing node.
  expect(screen.getByRole("status")).toBe(region);
  expect(region).toHaveTextContent("Updates work again. Updated just now");

  rerender(<PollStatus hasData status={{ lastError: null, updatedAt: recoveredAt + 10000 }} />);
  expect(region).not.toHaveTextContent("Updates work again");
});
