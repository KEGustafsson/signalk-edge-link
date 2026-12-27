"use strict";

/**
 * Outbound filters in processDelta: the NMEA 0183 sentence filter, and the
 * structured source left on enqueued deltas for the send pipeline to omit.
 */

jest.mock("ping-monitor", () =>
  jest.fn().mockImplementation(() => ({ on: jest.fn(), stop: jest.fn() }))
);

const path = require("path");
const { createConnection } = require("../../lib/app/connection");

function makeMockApp() {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn(),
    getSelfPath: jest.fn(() => "123456789"),
    handleMessage: jest.fn(),
    reportOutputMessages: jest.fn(),
    getDataDirPath: jest.fn(() =>
      path.join(
        process.cwd(),
        "__tests__",
        "temp",
        "pd-filters-" + Math.random().toString(36).slice(2)
      )
    ),
    subscriptionmanager: { subscribe: jest.fn() }
  };
}

function makeReadyConnection(name) {
  const app = makeMockApp();
  const inst = createConnection(
    app,
    {
      name,
      serverType: "client",
      udpPort: 14446,
      secretKey: "6162636465666768696a6b6c6d6e6f707172737475767778797a313233343536",
      protocolVersion: 1,
      udpAddress: "127.0.0.1",
      testAddress: "127.0.0.1",
      testPort: 80,
      pingIntervalTime: 1,
      helloMessageSender: 60
    },
    name,
    "plugin",
    jest.fn()
  );
  const state = inst.getState();
  state.readyToSend = true;
  // Keep processDelta from flushing so state.deltas shows what was enqueued.
  state.maxDeltasPerBatch = 1000;
  return { app, inst, state };
}

function nmeaUpdate(sentence, path, value, ts = "2026-01-01T00:00:00.000Z") {
  return {
    source: { label: "gps", type: "NMEA0183", talker: "GP", sentence },
    $source: "gps.GP",
    timestamp: ts,
    values: [{ path, value }]
  };
}

describe("sentence filter", () => {
  afterEach(() => jest.restoreAllMocks());

  test("drops updates from the default excluded sentence (GSV)", () => {
    const { state } = makeReadyConnection("sentence-default");
    expect(state.excludedSentences).toEqual(["GSV"]);

    state.processDelta({
      context: "vessels.self",
      updates: [nmeaUpdate("GSV", "navigation.gnss.satellitesInView", { count: 9 })]
    });
    expect(state.deltas).toHaveLength(0);

    state.processDelta({
      context: "vessels.self",
      updates: [nmeaUpdate("RMC", "navigation.speedOverGround", 3.1)]
    });
    expect(state.deltas).toHaveLength(1);
  });

  test("keeps the other updates of a mixed delta and matches case-insensitively", () => {
    const { app, state } = makeReadyConnection("sentence-mixed");
    // The initial file load stores entries as written (not upper-cased).
    state.excludedSentences = ["gsa", " vtg "];

    state.processDelta({
      context: "vessels.self",
      updates: [
        nmeaUpdate("GSA", "navigation.gnss.horizontalDilution", 0.9),
        nmeaUpdate("RMC", "navigation.speedOverGround", 3.1),
        nmeaUpdate("vtg", "navigation.courseOverGroundTrue", 1.2)
      ]
    });
    expect(state.deltas).toHaveLength(1);
    expect(state.deltas[0].updates.map((u) => u.values[0].path)).toEqual([
      "navigation.speedOverGround"
    ]);
    expect(app.debug).toHaveBeenCalledWith(
      expect.stringContaining("Sentence filter dropped 2 update(s)")
    );
  });

  test("says at most every 10 seconds what was dropped, also when the clock was set back", () => {
    const { app, state } = makeReadyConnection("sentence-log");
    const elapsed = jest.spyOn(performance, "now");
    const drop = (at) => {
      elapsed.mockReturnValue(at);
      const updates = [nmeaUpdate("GSV", "navigation.gnss.satellitesInView", { count: 9 })];
      state.processDelta({ context: "vessels.self", updates });
      const lines = app.debug.mock.calls.map(([line]) => line);
      return lines.filter((line) => line.includes("Sentence filter")).length;
    };
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now());
    expect(drop(1000)).toBe(1);
    clock.mockReturnValue(Date.now() - 3600_000);
    expect([drop(10_999), drop(11_000)]).toEqual([1, 2]);
  });

  test("an empty filter and updates without a sentence pass through", () => {
    const { state } = makeReadyConnection("sentence-empty");
    state.processDelta({
      context: "vessels.self",
      updates: [
        {
          $source: "n2k.3",
          timestamp: "2026-01-01T00:00:00.000Z",
          values: [{ path: "navigation.speedOverGround", value: 1 }]
        }
      ]
    });
    expect(state.deltas).toHaveLength(1);

    state.excludedSentences = [];
    state.processDelta({
      context: "vessels.self",
      updates: [nmeaUpdate("GSV", "navigation.gnss.satellitesInView", { count: 9 })]
    });
    expect(state.deltas).toHaveLength(2);
  });
});

describe("repeated structured source", () => {
  test("stays on enqueued deltas; the send pipeline omits it after filtering", () => {
    const { state } = makeReadyConnection("source-elision");
    const send = (value, ts) =>
      state.processDelta({
        context: "vessels.self",
        updates: [nmeaUpdate("RMC", "navigation.speedOverGround", value, ts)]
      });

    send(1, "2026-01-01T00:00:00.000Z");
    send(2, "2026-01-01T00:00:01.000Z");
    expect(state.deltas).toHaveLength(2);
    expect(state.deltas[0].updates[0].source).toEqual(nmeaUpdate("RMC").source);
    expect(state.deltas[1].updates[0].source).toEqual(nmeaUpdate("RMC").source);
  });
});
