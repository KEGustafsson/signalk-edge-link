"use strict";

const {
  createSourceElisionState,
  elideRepeatedSources,
  resetSourceElision,
  sourceElisionStateFor,
  SOURCE_RESEND_INTERVAL_MS
} = require("../../src/codec/source-elision");
const { deltaBuffer } = require("../../lib/pipeline-utils");
const { handleMessageBySource } = require("../../lib/source-dispatch");

const N2K_SOURCE = {
  label: "n2k-gateway",
  type: "NMEA2000",
  pgn: 129026,
  src: "3",
  deviceInstance: 0
};

function delta(source = N2K_SOURCE, $source = "n2k-gateway.3", context = "vessels.self") {
  const update = { $source, timestamp: "2026-01-01T00:00:00.000Z", values: [] };
  if (source !== undefined) {
    update.source = source;
  }
  update.values.push({ path: "navigation.speedOverGround", value: 3.2 });
  return { context, updates: [update] };
}

describe("elideRepeatedSources", () => {
  test("sends source once per (context, $source) and omits it while unchanged", () => {
    const state = createSourceElisionState();
    const first = delta();
    expect(elideRepeatedSources(first, state, 1000)).toBe(first);

    const second = elideRepeatedSources(delta(), state, 2000);
    expect(second.updates[0].source).toBeUndefined();
    expect(second.updates[0].$source).toBe("n2k-gateway.3");
    expect(second.updates[0].values).toHaveLength(1);

    // Another context or $source is tracked separately.
    expect(
      elideRepeatedSources(delta(N2K_SOURCE, "n2k-gateway.4"), state, 2000).updates[0].source
    ).toEqual(N2K_SOURCE);
    expect(
      elideRepeatedSources(delta(N2K_SOURCE, "n2k-gateway.3", "vessels.other"), state, 2000)
        .updates[0].source
    ).toEqual(N2K_SOURCE);
  });

  test("resends a changed source, after the resend interval, and after a reset", () => {
    const owner = {};
    const state = sourceElisionStateFor(owner);
    elideRepeatedSources(delta(), state, 0);

    const changed = { ...N2K_SOURCE, deviceInstance: 1 };
    expect(elideRepeatedSources(delta(changed), state, 10).updates[0].source).toEqual(changed);
    expect(elideRepeatedSources(delta(changed), state, 20).updates[0].source).toBeUndefined();

    const later = 20 + SOURCE_RESEND_INTERVAL_MS;
    expect(elideRepeatedSources(delta(changed), state, later).updates[0].source).toEqual(changed);
    expect(
      elideRepeatedSources(delta(changed), state, later + 1).updates[0].source
    ).toBeUndefined();

    resetSourceElision(owner);
    expect(elideRepeatedSources(delta(changed), state, later + 2).updates[0].source).toEqual(
      changed
    );
  });

  test("keeps source when the receiver needs it to resolve the dispatch key", () => {
    const state = createSourceElisionState();
    for (let i = 0; i < 2; i++) {
      const noRef = delta(N2K_SOURCE, "");
      expect(elideRepeatedSources(noRef, state, i)).toBe(noRef);
      const stale = delta({ label: "gps", talker: "GP" }, "signalk-edge-link.XX");
      expect(elideRepeatedSources(stale, state, i)).toBe(stale);
    }
  });

  test("an update without source still dispatches under its $source", () => {
    const app = { handleMessage: jest.fn() };
    handleMessageBySource(app, delta(undefined));
    expect(app.handleMessage.mock.calls[0][1].updates[0].$source).toBe("n2k-gateway.3");
  });

  test("omitting the repeated source shrinks the encoded delta", () => {
    const state = createSourceElisionState();
    const withSource = deltaBuffer(elideRepeatedSources(delta(), state, 0), true).length;
    const without = deltaBuffer(elideRepeatedSources(delta(), state, 1), true).length;
    expect(without).toBeLessThan(withSource - 50);
  });
});
