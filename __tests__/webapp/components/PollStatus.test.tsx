/**
 * @jest-environment jsdom
 */
import React from "react";
import { act, render, screen } from "@testing-library/react";
import { PollStatus } from "../../../src/webapp/components/PollStatus";

// Ages are exact, however slow the machine is.
beforeEach(() => jest.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => jest.useRealTimers());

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
  expect(screen.getByRole("alert")).toHaveTextContent("Metrics unavailable (HTTP 503).");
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
  expect(region).toHaveTextContent(/^Updates work again\.$/);

  rerender(<PollStatus hasData status={{ lastError: null, updatedAt: recoveredAt + 10000 }} />);
  expect(region).not.toHaveTextContent("Updates work again");
});

test("the age keeps counting while nothing else changes, and is not announced", () => {
  render(<PollStatus hasData status={{ lastError: null, updatedAt: Date.now() }} />);
  expect(screen.getByText("Updated just now")).toBeInTheDocument();
  act(() => jest.advanceTimersByTime(20000));
  expect(screen.getByText("Updated 20s ago")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("");
});
