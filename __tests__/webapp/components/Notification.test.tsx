/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { Notification } from "../../../src/webapp/components/Notification";

describe("Notification", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("an error stays until dismissed", () => {
    const onDismiss = jest.fn();
    render(
      <Notification message="Metrics unavailable (HTTP 503)" type="error" onDismiss={onDismiss} />
    );
    act(() => {
      jest.advanceTimersByTime(60000);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test("a success message dismisses itself after 4 s", () => {
    const onDismiss = jest.fn();
    render(<Notification message="Saved" type="success" onDismiss={onDismiss} />);
    act(() => {
      jest.advanceTimersByTime(3999);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
