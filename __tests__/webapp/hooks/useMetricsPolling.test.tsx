/**
 * @jest-environment jsdom
 */
import { renderHook, act, waitFor } from "@testing-library/react";
import { useMetricsPolling } from "../../../src/webapp/hooks/useMetricsPolling";

jest.mock("../../../src/webapp/utils/apiFetch", () => ({
  apiFetch: jest.fn(),
  getTokenHelpText: () => "",
  MANAGEMENT_TOKEN_ERROR_MESSAGE: "Management token required/invalid."
}));

const { apiFetch } = require("../../../src/webapp/utils/apiFetch");

const fakeMetrics = {
  mode: "client",
  protocolVersion: 1,
  stats: {},
  status: {},
  uptime: { formatted: "1m" }
};

describe("useMetricsPolling", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });
  afterEach(() => jest.useRealTimers());

  test("calls onData immediately on mount", async () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve(fakeMetrics)
    });

    const onData = jest.fn();
    renderHook(() => useMetricsPolling("conn-1", onData));

    await waitFor(() => expect(onData).toHaveBeenCalledWith(fakeMetrics));
  });

  test("does not poll when connId is null", () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(fakeMetrics)
    });
    const onData = jest.fn();

    renderHook(() => useMetricsPolling(null, onData));
    // Polling is disabled for a null connId, so no async work is scheduled and
    // a synchronous act() is sufficient to advance the timers.
    act(() => {
      jest.advanceTimersByTime(20000);
    });

    expect(apiFetch).not.toHaveBeenCalled();
    expect(onData).not.toHaveBeenCalled();
  });

  test("cleans up interval on unmount", () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(fakeMetrics)
    });
    const onData = jest.fn();
    const { unmount } = renderHook(() => useMetricsPolling("conn-1", onData));
    const clearSpy = jest.spyOn(global, "clearInterval");
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });

  test("skips polls while the page is hidden and polls when it is shown", async () => {
    const hidden = jest.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      (apiFetch as jest.Mock).mockResolvedValue({
        status: 200,
        ok: true,
        json: () => Promise.resolve(fakeMetrics)
      });
      renderHook(() => useMetricsPolling("conn-1", jest.fn()));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(apiFetch).toHaveBeenCalledTimes(1);

      hidden.mockReturnValue(true);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(60000);
      });
      expect(apiFetch).toHaveBeenCalledTimes(1);

      hidden.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(apiFetch).toHaveBeenCalledTimes(2);
    } finally {
      hidden.mockRestore();
    }
  });
});
