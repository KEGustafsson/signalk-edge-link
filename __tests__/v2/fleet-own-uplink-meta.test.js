"use strict";

/**
 * A hub sends a vessel's first-sight metadata in a source-less update next to
 * the values it describes. When those values are this client's own uplink
 * coming back, the metadata update alone must not make the client learn the
 * context: its loop guard would then drop the client's own uplink of it.
 */

const {
  dispatchFleetDeltas
} = require("../../lib/transport/pipeline/reliable-client/fleet-dispatch");
const { LearnedContexts } = require("../../lib/transport/pipeline/reliable-client/fleet-learned");

const MEMBER = "vessels.urn:mrn:imo:mmsi:230000001";
const TARGET = "vessels.urn:mrn:imo:mmsi:244000001";
const SOG = "navigation.speedOverGround";

function runtime(learned) {
  return { self: MEMBER, pathFilter: null, appliedTimes: new Map(), learnedContexts: learned };
}

function makeCtx() {
  return { app: { handleMessage: jest.fn(), debug: jest.fn() }, metricsApi: { metrics: {} } };
}

/** A value update from `$source` plus the hub's source-less metadata update. */
function valueWithFirstSightMeta(context, $source, extraValues = []) {
  return {
    context,
    updates: [
      {
        $source,
        timestamp: "2026-12-09T12:00:00.000Z",
        values: [{ path: SOG, value: 3 }]
      },
      ...extraValues,
      { values: [], meta: [{ path: SOG, value: { units: "m/s" } }] }
    ]
  };
}

afterEach(() => jest.restoreAllMocks());

/** Which values of one path are applied. Each is [when it arrives in s, its time of day]. */
function applied(values) {
  const ctx = makeCtx();
  const rt = runtime(new LearnedContexts(null));
  const elapsed = jest.spyOn(performance, "now");
  const taken = values.filter(([seconds, time]) => {
    elapsed.mockReturnValue(seconds * 1000);
    ctx.app.handleMessage.mockClear();
    const timestamp = `2026-12-09T${time}.000Z`;
    const update = { $source: "gps", timestamp, values: [{ path: SOG, value: 3 }] };
    dispatchFleetDeltas(ctx, rt, [{ context: TARGET, updates: [update] }]);
    return ctx.app.handleMessage.mock.calls.length > 0;
  });
  expect(ctx.metricsApi.metrics.fleet.staleValues).toBe(values.length - taken.length);
  return taken.map(([, time]) => time);
}

describe("a value older than the last one", () => {
  test("is refused, however late it comes, and however often", () => {
    const values = [
      [1, "12:00:03"],
      [2, "12:00:01"],
      [3, "12:00:02"],
      // For example from the snapshot after a new start of the stream.
      [100, "12:00:02"],
      [200, "12:00:02"],
      [201, "12:00:01"],
      [300, "12:00:02"],
      [301, "12:05:00"],
      [302, "12:04:59"],
      [400, "12:06:00"]
    ];
    expect(applied(values)).toEqual(["12:00:03", "12:05:00", "12:06:00"]);
  });

  test("is applied if such ones go on for a minute: the clock of the vessel was set back", () => {
    const values = [
      [1, "12:00:00"],
      // A late one, from before.
      [2, "11:59:59"],
      [300, "11:00:00"],
      [330, "11:00:30"],
      // One that was sent again.
      [331, "11:00:29"],
      [359, "11:00:59"],
      [360, "11:01:00"],
      [361, "11:01:01"],
      [362, "11:01:00"]
    ];
    expect(applied(values)).toEqual(["12:00:00", "11:01:00", "11:01:01"]);
  });
});

describe("own uplink with first-sight metadata", () => {
  test("is dropped whole, and the context is not learned", () => {
    const learned = new LearnedContexts(null);
    learned.noteUplink(TARGET, "ais.local", Date.now());
    const ctx = makeCtx();

    dispatchFleetDeltas(ctx, runtime(learned), [valueWithFirstSightMeta(TARGET, "ais.local")]);

    expect(learned.has(TARGET)).toBe(false);
    expect(ctx.app.handleMessage).not.toHaveBeenCalled();
    expect(ctx.metricsApi.metrics.fleet.ownUplinkDrops).toBe(1);
  });

  test("keeps the metadata beside another source's values for the same vessel", () => {
    const learned = new LearnedContexts(null);
    learned.noteUplink(TARGET, "ais.local", Date.now());
    const ctx = makeCtx();
    const other = {
      $source: "ais.hub",
      timestamp: "2026-12-09T12:00:00.000Z",
      values: [{ path: "navigation.courseOverGroundTrue", value: 1 }]
    };

    dispatchFleetDeltas(ctx, runtime(learned), [
      valueWithFirstSightMeta(TARGET, "ais.local", [other])
    ]);

    expect(learned.has(TARGET)).toBe(true);
    const sent = ctx.app.handleMessage.mock.calls.map((c) => c[c.length - 1]);
    const updates = sent.flatMap((d) => d.updates);
    expect(updates.some((u) => u.$source === "ais.local")).toBe(false);
    expect(updates.some((u) => u.$source === "ais.hub")).toBe(true);
    expect(updates.some((u) => Array.isArray(u.meta))).toBe(true);
  });

  test("is dropped whole when the other source's value beside it is stale", () => {
    const learned = new LearnedContexts(null);
    learned.noteUplink(TARGET, "ais.local", Date.now());
    const ctx = makeCtx();
    const rt = runtime(learned);
    const COG = "navigation.courseOverGroundTrue";
    // A newer COG from ais.hub was already applied; this packet was delayed.
    rt.appliedTimes.set(`${TARGET}\u0000ais.hub\u0000${COG}`, {
      at: Date.parse("2026-12-09T12:05:00.000Z")
    });
    const stale = {
      $source: "ais.hub",
      timestamp: "2026-12-09T12:00:00.000Z",
      values: [{ path: COG, value: 1 }]
    };

    dispatchFleetDeltas(ctx, rt, [valueWithFirstSightMeta(TARGET, "ais.local", [stale])]);

    expect(learned.has(TARGET)).toBe(false);
    expect(ctx.app.handleMessage).not.toHaveBeenCalled();
  });

  test("another vessel's metadata-only delta is still learned", () => {
    const learned = new LearnedContexts(null);
    const ctx = makeCtx();

    dispatchFleetDeltas(ctx, runtime(learned), [
      { context: TARGET, updates: [{ values: [], meta: [{ path: SOG, value: { units: "m/s" } }] }] }
    ]);

    expect(learned.has(TARGET)).toBe(true);
  });
});
