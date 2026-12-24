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

  test("returns every poll failure and the time of the last success", async () => {
    (apiFetch as jest.Mock)
      .mockResolvedValueOnce({ status: 200, ok: true, json: () => Promise.resolve(fakeMetrics) })
      .mockResolvedValue({ status: 503, ok: false });
    const onError = jest.fn();
    const { result } = renderHook(() => useMetricsPolling("conn-1", jest.fn(), onError));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(result.current.lastError).toBeNull();
    const firstSuccess = result.current.updatedAt;
    expect(firstSuccess).not.toBeNull();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(15000);
    });
    const firstFailure = result.current.lastError;
    expect(firstFailure?.message).toBe("Metrics unavailable (HTTP 503)");

    await act(async () => {
      await jest.advanceTimersByTimeAsync(15000);
    });
    // The toast callback fires once per streak; the returned status tracks
    // every failure so the card can show its age.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(result.current.lastError!.at).toBeGreaterThan(firstFailure!.at);
    expect(result.current.updatedAt).toBe(firstSuccess);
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

  test("a poll without an answer fails after the timeout, and polling goes on", async () => {
    const signals: AbortSignal[] = [];
    (apiFetch as jest.Mock).mockImplementation((_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      return new Promise(() => {});
    });
    const onError = jest.fn();
    const { result } = renderHook(() => useMetricsPolling("conn-1", jest.fn(), onError));
    await act(() => jest.advanceTimersByTimeAsync(8000));
    expect(signals[0].aborted).toBe(true);
    expect(result.current.lastError?.message).toMatch(/does not answer/);
    expect(onError).toHaveBeenCalledTimes(1);

    (apiFetch as jest.Mock).mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve(fakeMetrics)
    });
    await act(() => jest.advanceTimersByTimeAsync(10000));
    expect(result.current.lastError).toBeNull();
  });
});
