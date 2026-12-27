"use strict";

const {
  sanitizeDeltaForSignalK,
  sanitizeDeltaPayloadForSignalK,
  stripOwnDataFromDelta,
  MAX_VALUE_DEPTH,
  MAX_VALUE_NODES
} = require("../lib/delta-sanitizer");

afterEach(() => jest.restoreAllMocks());

describe("sanitizeDeltaForSignalK", () => {
  test("drops invalid value entries and empty updates", () => {
    const delta = {
      context: "vessels.self",
      updates: [
        {
          values: [
            { path: "navigation.speedOverGround", value: 5 },
            null,
            { value: 1 },
            { path: "", value: 2 }
          ]
        },
        { values: [] }
      ]
    };

    expect(sanitizeDeltaForSignalK(delta)).toEqual({
      context: "vessels.self",
      updates: [
        {
          values: [{ path: "navigation.speedOverGround", value: 5 }]
        }
      ]
    });
  });

  test("preserves metadata-only updates", () => {
    const delta = {
      context: "vessels.self",
      updates: [
        {
          timestamp: "2026-04-25T09:03:50.000Z",
          values: [],
          meta: [{ path: "navigation.speedOverGround", value: { units: "m/s" } }]
        }
      ]
    };

    expect(sanitizeDeltaForSignalK(delta)).toEqual(delta);
  });

  test("returns null when an array payload has no deliverable deltas", () => {
    expect(
      sanitizeDeltaPayloadForSignalK([
        { context: "vessels.self", updates: [{ values: [] }] },
        { context: "vessels.self", updates: [{ values: [{ value: 1 }] }] }
      ])
    ).toBeNull();
  });

  test("sanitizes indexed delta batch payloads without dropping the batch shape", () => {
    expect(
      sanitizeDeltaPayloadForSignalK({
        0: {
          context: "vessels.self",
          updates: [{ values: [{ path: "navigation.speedOverGround", value: 5 }] }]
        },
        1: {
          context: "vessels.self",
          updates: [{ values: [{ value: "missing path" }] }]
        }
      })
    ).toEqual({
      0: {
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.speedOverGround", value: 5 }] }]
      }
    });
  });
});

describe("sanitizeDeltaForSignalK value bounds", () => {
  function deltaWith(values, context = "vessels.self") {
    return { context, updates: [{ $source: "s.1", values }] };
  }

  function nested(depth) {
    let value = 1;
    for (let i = 0; i < depth; i++) {
      value = { a: value };
    }
    return value;
  }

  test("drops a value nested beyond MAX_VALUE_DEPTH and keeps one within it", () => {
    const deep = JSON.parse(`${'{"a":'.repeat(5000)}1${"}".repeat(5000)}`);
    const out = sanitizeDeltaForSignalK(
      deltaWith([
        { path: "a.deep", value: deep },
        { path: "a.ok", value: nested(MAX_VALUE_DEPTH) }
      ])
    );
    expect(out.updates[0].values.map((v) => v.path)).toEqual(["a.ok"]);
    expect(() => JSON.stringify(out)).not.toThrow();
    expect(
      sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: nested(MAX_VALUE_DEPTH + 1) }]))
    ).toBeNull();
  });

  test("drops a value with more than MAX_VALUE_NODES nodes", () => {
    const wide = new Array(MAX_VALUE_NODES).fill(0);
    expect(sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: wide }]))).toBeNull();
    const fits = new Array(MAX_VALUE_NODES - 1).fill(0);
    expect(sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: fits }]))).not.toBeNull();
  });

  test("counts undefined array slots as the null nodes JSON sends", () => {
    // The sender must reject what the receiver will reject after JSON turns
    // each undefined slot into null.
    const wide = new Array(MAX_VALUE_NODES).fill(undefined);
    expect(sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: wide }]))).toBeNull();
    const received = JSON.parse(JSON.stringify(wide));
    expect(sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: received }]))).toBeNull();
    const fits = new Array(MAX_VALUE_NODES - 1).fill(undefined);
    expect(sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: fits }]))).not.toBeNull();
    const holes = new Array(MAX_VALUE_NODES);
    expect(sanitizeDeltaForSignalK(deltaWith([{ path: "a.b", value: holes }]))).toBeNull();
  });

  test("drops entries without a value but keeps null", () => {
    const out = sanitizeDeltaForSignalK(
      deltaWith([{ path: "a.c" }, { path: "a.d", value: undefined }, { path: "a.e", value: null }])
    );
    expect(out.updates[0].values).toEqual([{ path: "a.e", value: null }]);
  });

  test("replaces non-finite numbers with null, matching JSON", () => {
    const out = sanitizeDeltaForSignalK(
      deltaWith([
        { path: "a.n", value: NaN },
        { path: "a.o", value: { x: -Infinity, y: [Infinity, 2] } }
      ])
    );
    expect(out.updates[0].values).toEqual([
      { path: "a.n", value: null },
      { path: "a.o", value: { x: null, y: [null, 2] } }
    ]);
  });

  test("normalizing non-finite numbers keeps non-plain objects as they are", () => {
    const when = new Date("2026-01-02T03:04:05.000Z");
    const out = sanitizeDeltaForSignalK(
      deltaWith([
        {
          path: "a.o",
          value: { when, x: NaN, nested: Object.assign(Object.create(null), { y: Infinity }) }
        }
      ])
    );
    const value = out.updates[0].values[0].value;
    expect(value.when).toBe(when);
    expect(value.x).toBeNull();
    expect(value.nested).toEqual({ y: null });
    expect(JSON.parse(JSON.stringify(value))).toEqual({
      when: "2026-01-02T03:04:05.000Z",
      x: null,
      nested: { y: null }
    });
  });

  test("drops values JSON cannot carry", () => {
    expect(
      sanitizeDeltaForSignalK(
        deltaWith([
          { path: "a.b", value: 1n },
          { path: "a.c", value: { f: () => 1 } }
        ])
      )
    ).toBeNull();
  });

  test("rejects a non-string context and keeps a missing one", () => {
    const values = [{ path: "a.b", value: 1 }];
    expect(sanitizeDeltaForSignalK(deltaWith(values, 42))).toBeNull();
    expect(sanitizeDeltaForSignalK(deltaWith(values, { x: 1 }))).toBeNull();
    const noContext = { updates: [{ values }] };
    expect(sanitizeDeltaForSignalK(noContext)).toBe(noContext);
  });

  test("rejects prototype-bearing path segments and value keys", () => {
    const out = sanitizeDeltaForSignalK(
      deltaWith([
        { path: "__proto__.polluted", value: 1 },
        { path: "a.constructor", value: 1 },
        { path: "a.prototype.b", value: 1 },
        { path: "", value: JSON.parse('{"__proto__":{"polluted":1}}') },
        { path: "a.constructorName", value: 1 }
      ])
    );
    expect(out.updates[0].values).toEqual([{ path: "a.constructorName", value: 1 }]);
  });

  test("returns the input reference when every value is acceptable", () => {
    const delta = deltaWith([
      { path: "navigation.position", value: { latitude: 60, longitude: 24 } },
      { path: "", value: { name: "X" } },
      { path: "a.b", value: null }
    ]);
    expect(sanitizeDeltaForSignalK(delta)).toBe(delta);
  });
});

describe("stripOwnDataFromDelta", () => {
  test("drops networking.edgeLink.* but always keeps RTT paths", () => {
    const delta = {
      context: "vessels.self",
      updates: [
        {
          values: [
            { path: "navigation.speedOverGround", value: 5 },
            { path: "networking.edgeLink.rtt", value: 42 },
            { path: "networking.edgeLink.shore-server.rtt", value: 50 },
            { path: "networking.edgeLink.shore-server.jitter", value: 1 },
            { path: "networking.modem.rtt", value: 0.05 },
            { path: "networking.modem.shore-server.rtt", value: 0.05 },
            { path: "navigation.position", value: { latitude: 1, longitude: 2 } }
          ]
        }
      ]
    };

    expect(stripOwnDataFromDelta(delta)).toEqual({
      context: "vessels.self",
      updates: [
        {
          values: [
            { path: "navigation.speedOverGround", value: 5 },
            { path: "networking.edgeLink.rtt", value: 42 },
            { path: "networking.edgeLink.shore-server.rtt", value: 50 },
            { path: "networking.modem.rtt", value: 0.05 },
            { path: "networking.modem.shore-server.rtt", value: 0.05 },
            { path: "navigation.position", value: { latitude: 1, longitude: 2 } }
          ]
        }
      ]
    });
  });

  test("preserves non-RTT data under networking.modem.* alongside RTT", () => {
    const delta = {
      context: "vessels.self",
      updates: [
        {
          values: [
            { path: "networking.modem.signalStrength", value: -72 },
            { path: "networking.modem.lte.txBytes", value: 12345 },
            { path: "networking.modem.shore-server.rtt", value: 0.05 }
          ]
        }
      ]
    };

    expect(stripOwnDataFromDelta(delta)).toBe(delta);
  });

  test("drops non-RTT edgeLink entries while keeping RTT", () => {
    expect(
      stripOwnDataFromDelta({
        context: "vessels.self",
        updates: [
          { values: [{ path: "networking.edgeLink.jitter", value: 1 }] },
          {
            values: [
              { path: "networking.edgeLink.rtt", value: 42 },
              { path: "navigation.speedOverGround", value: 5 }
            ]
          }
        ]
      })
    ).toEqual({
      context: "vessels.self",
      updates: [
        {
          values: [
            { path: "networking.edgeLink.rtt", value: 42 },
            { path: "navigation.speedOverGround", value: 5 }
          ]
        }
      ]
    });
  });

  test("returns null when nothing remains after stripping", () => {
    expect(
      stripOwnDataFromDelta({
        context: "vessels.self",
        updates: [
          { values: [{ path: "networking.edgeLink.jitter", value: 1 }] },
          { values: [{ path: "networking.edgeLink.shore-server.packetLoss", value: 0 }] }
        ]
      })
    ).toBeNull();
  });

  test("returns the original delta unchanged when no own-data paths present", () => {
    const delta = {
      context: "vessels.self",
      updates: [{ values: [{ path: "navigation.speedOverGround", value: 5 }] }]
    };
    expect(stripOwnDataFromDelta(delta)).toBe(delta);
  });

  test("strips own-data meta entries but keeps RTT meta", () => {
    expect(
      stripOwnDataFromDelta({
        context: "vessels.self",
        updates: [
          {
            values: [{ path: "navigation.speedOverGround", value: 5 }],
            meta: [
              { path: "navigation.speedOverGround", value: { units: "m/s" } },
              { path: "networking.edgeLink.rtt", value: { units: "ms" } },
              { path: "networking.edgeLink.jitter", value: { units: "ms" } }
            ]
          }
        ]
      })
    ).toEqual({
      context: "vessels.self",
      updates: [
        {
          values: [{ path: "navigation.speedOverGround", value: 5 }],
          meta: [
            { path: "navigation.speedOverGround", value: { units: "m/s" } },
            { path: "networking.edgeLink.rtt", value: { units: "ms" } }
          ]
        }
      ]
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("quantizeDelta — per-path numeric precision", () => {
  const { quantizeDelta, quantizeDeltaPayload } = require("../lib/delta-sanitizer");

  function makeDelta(values) {
    return {
      context: "vessels.self",
      updates: [{ source: { label: "test" }, timestamp: "2026-05-28T00:00:00Z", values }]
    };
  }

  test("rounds a configured numeric path to N decimals", () => {
    const out = quantizeDelta(
      makeDelta([{ path: "navigation.speedOverGround", value: 7.234567890123456 }]),
      { "navigation.speedOverGround": 2 }
    );
    expect(out.updates[0].values[0].value).toBe(7.23);
  });

  test("leaves paths not in the map unchanged", () => {
    const original = makeDelta([
      { path: "navigation.speedOverGround", value: 7.234567 },
      { path: "navigation.headingTrue", value: 1.523456 }
    ]);
    const out = quantizeDelta(original, { "navigation.speedOverGround": 2 });
    expect(out.updates[0].values[0].value).toBe(7.23);
    expect(out.updates[0].values[1].value).toBe(1.523456);
  });

  test("recurses into object values using dotted paths", () => {
    const out = quantizeDelta(
      makeDelta([
        {
          path: "navigation.position",
          value: { latitude: 60.16958123, longitude: 24.93547651 }
        }
      ]),
      {
        "navigation.position.latitude": 5,
        "navigation.position.longitude": 5
      }
    );
    expect(out.updates[0].values[0].value).toEqual({
      latitude: 60.16958,
      longitude: 24.93548
    });
  });

  test("returns the same object reference when no values change (no allocation)", () => {
    const original = makeDelta([{ path: "navigation.headingTrue", value: 1.5 }]);
    expect(quantizeDelta(original, {})).toBe(original);
    expect(quantizeDelta(original, { "environment.wind.speed": 1 })).toBe(original);
  });

  test("leaves non-numeric values untouched", () => {
    const original = makeDelta([
      { path: "navigation.state", value: "moored" },
      { path: "design.aisShipType", value: { id: 36, name: "Sailing" } }
    ]);
    const out = quantizeDelta(original, { "navigation.state": 2 });
    expect(out.updates[0].values[0].value).toBe("moored");
  });

  test("undefined or empty precisionMap → identity", () => {
    const original = makeDelta([{ path: "p", value: 1.234 }]);
    expect(quantizeDelta(original, undefined)).toBe(original);
    expect(quantizeDelta(original, {})).toBe(original);
  });

  test("handles negative numbers and zero decimals", () => {
    const out = quantizeDelta(
      makeDelta([
        { path: "p1", value: -7.876 },
        { path: "p2", value: 12345.678 }
      ]),
      { p1: 1, p2: 0 }
    );
    expect(out.updates[0].values[0].value).toBe(-7.9);
    expect(out.updates[0].values[1].value).toBe(12346);
  });

  test("non-finite numbers (NaN, Infinity) are passed through unchanged", () => {
    const out = quantizeDelta(
      makeDelta([
        { path: "p1", value: NaN },
        { path: "p2", value: Infinity }
      ]),
      { p1: 2, p2: 2 }
    );
    expect(Number.isNaN(out.updates[0].values[0].value)).toBe(true);
    expect(out.updates[0].values[1].value).toBe(Infinity);
  });

  test("quantizeDeltaPayload handles array payloads", () => {
    const out = quantizeDeltaPayload(
      [makeDelta([{ path: "p", value: 1.234 }]), makeDelta([{ path: "p", value: 5.678 }])],
      { p: 1 }
    );
    expect(out[0].updates[0].values[0].value).toBe(1.2);
    expect(out[1].updates[0].values[0].value).toBe(5.7);
  });

  test("quantizeDeltaPayload handles Record-style payloads", () => {
    const out = quantizeDeltaPayload(
      {
        alpha: makeDelta([{ path: "p", value: 1.234 }]),
        beta: makeDelta([{ path: "p", value: 5.678 }])
      },
      { p: 1 }
    );
    expect(out.alpha.updates[0].values[0].value).toBe(1.2);
    expect(out.beta.updates[0].values[0].value).toBe(5.7);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("throttleDelta — per-path rate limit + deadband", () => {
  const {
    throttleDelta,
    throttleDeltaPayload,
    createPathThrottleState
  } = require("../lib/delta-sanitizer");

  function makeDelta(path, value, timestamp = "2026-05-28T00:00:00Z") {
    return {
      context: "vessels.self",
      updates: [{ source: { label: "test" }, timestamp, values: [{ path, value }] }]
    };
  }

  test("first value through any path is always sent (state empty)", () => {
    const state = createPathThrottleState();
    const out = throttleDelta(
      makeDelta("propulsion.main.revolutions", 1500),
      { "propulsion.main.revolutions": { minIntervalMs: 500 } },
      state,
      0
    );
    expect(out.updates[0].values[0].value).toBe(1500);
  });

  test("minIntervalMs drops subsequent values within the window", () => {
    const state = createPathThrottleState();
    const rules = { "propulsion.main.revolutions": { minIntervalMs: 500 } };
    expect(
      throttleDelta(makeDelta("propulsion.main.revolutions", 1500), rules, state, 0)
    ).not.toBeNull();
    expect(throttleDelta(makeDelta("propulsion.main.revolutions", 1505), rules, state, 200)).toBe(
      null
    );
    // 600 ms after first — outside window, kept
    const after = throttleDelta(makeDelta("propulsion.main.revolutions", 1510), rules, state, 600);
    expect(after.updates[0].values[0].value).toBe(1510);
  });

  test.each(["throttleDelta", "throttleDeltaPayload"])(
    "%s does not depend on the clock",
    (name) => {
      const throttle = require("../lib/delta-sanitizer")[name];
      const state = createPathThrottleState();
      const elapsed = jest.spyOn(performance, "now");
      const clock = jest.spyOn(Date, "now");
      const isKeptAt = (ms, time) => {
        elapsed.mockReturnValue(ms);
        clock.mockReturnValue(time);
        return throttle(makeDelta("p", ms), { p: { minIntervalMs: 500 } }, state) !== null;
      };
      expect([
        isKeptAt(1000, 7_200_000),
        isKeptAt(1499, 3_600_000),
        isKeptAt(1500, 3_600_000)
      ]).toEqual([true, false, true]);
    }
  );

  test("deadband drops values whose change is below the threshold", () => {
    const state = createPathThrottleState();
    const rules = { "electrical.batteries.house.voltage": { deadband: 0.05 } };
    expect(
      throttleDelta(makeDelta("electrical.batteries.house.voltage", 12.8), rules, state, 0)
    ).not.toBeNull();
    expect(
      throttleDelta(makeDelta("electrical.batteries.house.voltage", 12.83), rules, state, 100)
    ).toBe(null);
    // change 0.1 ≥ 0.05 deadband → kept
    const after = throttleDelta(
      makeDelta("electrical.batteries.house.voltage", 12.9),
      rules,
      state,
      200
    );
    expect(after.updates[0].values[0].value).toBe(12.9);
  });

  test("throttle state is keyed per source — two sources on the same path do not suppress each other", () => {
    const state = createPathThrottleState();
    const rules = { "navigation.position": { minIntervalMs: 500 } };
    const makeSourced = (src, value) => ({
      context: "vessels.self",
      updates: [
        {
          $source: src,
          timestamp: "2026-05-28T00:00:00Z",
          values: [{ path: "navigation.position", value }]
        }
      ]
    });

    // Source A at t=0 is sent and primes A's slot.
    expect(throttleDelta(makeSourced("gpsA", 1), rules, state, 0)).not.toBeNull();
    // Source B at t=100 must NOT be dropped by A's window — it has its own slot.
    expect(throttleDelta(makeSourced("gpsB", 2), rules, state, 100)).not.toBeNull();
    // Source A again at t=100 IS within A's own window → dropped.
    expect(throttleDelta(makeSourced("gpsA", 3), rules, state, 100)).toBeNull();
  });

  test("both filters apply — value passes only if BOTH allow", () => {
    const state = createPathThrottleState();
    const rules = { p: { minIntervalMs: 500, deadband: 1 } };
    expect(throttleDelta(makeDelta("p", 100), rules, state, 0)).not.toBeNull();
    expect(throttleDelta(makeDelta("p", 100.5), rules, state, 600)).toBe(null);
    // interval elapsed AND change exceeds deadband → passes
    expect(throttleDelta(makeDelta("p", 105), rules, state, 1200)).not.toBeNull();
  });

  test("paths not in the map are never throttled", () => {
    const state = createPathThrottleState();
    const rules = { p1: { minIntervalMs: 1000 } };
    // p2 has no rule → always passes
    const d = {
      context: "vessels.self",
      updates: [
        {
          source: { label: "t" },
          values: [
            { path: "p1", value: 1 },
            { path: "p2", value: 2 }
          ]
        }
      ]
    };
    const out1 = throttleDelta(d, rules, state, 0);
    expect(out1.updates[0].values.length).toBe(2);
    // 100ms later — p1 dropped, p2 still passes
    const out2 = throttleDelta(d, rules, state, 100);
    expect(out2.updates[0].values.length).toBe(1);
    expect(out2.updates[0].values[0].path).toBe("p2");
  });

  test("returns null when every value in the delta is throttled out", () => {
    const state = createPathThrottleState();
    const rules = { p: { minIntervalMs: 1000 } };
    throttleDelta(makeDelta("p", 1), rules, state, 0);
    expect(throttleDelta(makeDelta("p", 2), rules, state, 100)).toBeNull();
  });

  test("identity when throttleMap is undefined or empty (no allocation)", () => {
    const state = createPathThrottleState();
    const d = makeDelta("p", 1);
    expect(throttleDelta(d, undefined, state, 0)).toBe(d);
    expect(throttleDelta(d, {}, state, 0)).toBe(d);
  });

  test("deadband ignored when current value is non-numeric", () => {
    const state = createPathThrottleState();
    const rules = { "navigation.state": { deadband: 0.5 } };
    expect(throttleDelta(makeDelta("navigation.state", "moored"), rules, state, 0)).not.toBeNull();
    // Second time — same string value, deadband can't compare strings → passes
    const out = throttleDelta(makeDelta("navigation.state", "moored"), rules, state, 1);
    expect(out.updates[0].values[0].value).toBe("moored");
  });

  test("a link report goes out complete, or not at all", () => {
    const { CLIENT_TELEMETRY_SOURCE } = require("../lib/constants");
    const state = createPathThrottleState();
    const report = (rtt, packetLoss) => {
      const values = Object.entries({ rtt, packetLoss }).map(([path, value]) => ({ path, value }));
      return { updates: [{ source: { label: CLIENT_TELEMETRY_SOURCE }, values }] };
    };
    const rules = { rtt: { minIntervalMs: 1000 }, packetLoss: { deadband: 0.1 } };
    const sent = (delta, at) => throttleDelta(delta, rules, state, at);
    for (const [at, rtt, packetLoss] of [
      [0, 40, 0.5],
      [500, 50, 0.7],
      [1000, 60, 0.7]
    ]) {
      const delta = report(rtt, packetLoss);
      expect(sent(delta, at)).toBe(delta);
    }
    expect(sent(report(70, 0.7), 1500)).toBeNull();
  });

  test("throttleDeltaPayload handles array payloads", () => {
    const state = createPathThrottleState();
    const rules = { p: { minIntervalMs: 500 } };
    const out = throttleDeltaPayload(
      [makeDelta("p", 1), makeDelta("p", 2), makeDelta("p", 3)],
      rules,
      state,
      0
    );
    expect(out.length).toBe(1);
    expect(out[0].updates[0].values[0].value).toBe(1);
  });

  test("throttleDeltaPayload returns null when all deltas are throttled out", () => {
    const state = createPathThrottleState();
    const rules = { p: { minIntervalMs: 500 } };
    // Prime state
    throttleDeltaPayload([makeDelta("p", 1)], rules, state, 0);
    // All subsequent within window → null
    expect(
      throttleDeltaPayload([makeDelta("p", 2), makeDelta("p", 3)], rules, state, 100)
    ).toBeNull();
  });

  test("lastSent state is bounded by LRU eviction", () => {
    const { PATH_THROTTLE_STATE_MAX } = require("../lib/constants");
    const state = createPathThrottleState();
    // A rule that matches every path; deadband is irrelevant since each path
    // is seen once, so every entry is recorded in lastSent.
    const rule = { minIntervalMs: 500 };
    for (let i = 0; i < PATH_THROTTLE_STATE_MAX + 500; i++) {
      const path = `p.${i}`;
      throttleDelta(makeDelta(path, i), { [path]: rule }, state, i);
    }
    expect(state.lastSent.size).toBe(PATH_THROTTLE_STATE_MAX);
  });
});
