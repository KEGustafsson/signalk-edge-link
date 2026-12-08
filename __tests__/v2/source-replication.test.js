"use strict";

const {
  createSourceRegistry,
  SOURCE_REPLICATION_SCHEMA_VERSION
} = require("../../lib/source-replication");
const { mergeSourceSnapshot } = require("../../lib/source-snapshot");
const { SOURCE_REGISTRY_MAX_RECORDS } = require("../../lib/foundation/constants");

describe("source replication registry", () => {
  test("preserves client source payload without label parsing side-effects", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            timestamp: "2026-04-27T00:00:00.000Z",
            source: {
              label: "Boat Inputs ws.DEV_01",
              type: "WS",
              sentence: "MWV"
            },
            values: [{ path: "environment.wind.speedApparent", value: 2.1 }]
          }
        ]
      },
      "client-a"
    );

    const snap = registry.snapshot();
    expect(snap.schemaVersion).toBe(SOURCE_REPLICATION_SCHEMA_VERSION);
    expect(snap.size).toBe(1);
    expect(snap.sources[0].raw.source).toEqual({
      label: "Boat Inputs ws.DEV_01",
      type: "WS",
      sentence: "MWV"
    });
    expect(snap.sources[0].identity.deviceId).toBe("client-a");
    expect(snap.sources[0].identity.type).toBe("WS");
    expect(snap.sources[0].metadata).toEqual({});
  });

  test("merges partial legacy and structured source metadata", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            timestamp: "2026-04-27T00:00:00.000Z",
            $source: "n2k.123.1",
            values: [{ path: "navigation.speedOverGround", value: 3.4 }]
          }
        ]
      },
      "client-a"
    );
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            timestamp: "2026-04-27T00:00:01.000Z",
            $source: "n2k.123.1",
            source: {
              label: "N2K speed",
              type: "NMEA2000",
              pgn: 128259
            },
            values: [{ path: "navigation.speedOverGround", value: 3.6 }]
          }
        ]
      },
      "client-b"
    );

    const snap = registry.snapshot();
    const n2k = snap.sources.find((s) => s.raw.$source === "n2k.123.1");
    expect(n2k).toBeDefined();
    expect(n2k.identity.pgn).toBe(128259);
    expect(n2k.provenance.sourceClientInstanceId).toBe("client-b");
    expect(snap.legacy.bySourceRef["n2k.123.1"]).toBe(n2k.key);
  });

  test("dedupes no-op merges via hash", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const delta = {
      context: "vessels.self",
      updates: [
        {
          timestamp: "2026-04-27T00:00:00.000Z",
          source: { label: "A", type: "plugin" },
          values: [{ path: "x", value: 1 }]
        }
      ]
    };
    registry.upsertFromDelta(delta, "client-a");
    registry.upsertFromDelta(delta, "client-a");
    const metrics = registry.getMetrics();
    expect(metrics.upserts).toBe(1);
    expect(metrics.noops).toBe(1);
  });

  test("an update whose repeated source was omitted keeps the remembered identity", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const update = (ts, withSource) => ({
      timestamp: ts,
      $source: "n2k.3",
      ...(withSource ? { source: { label: "N2K", type: "NMEA2000", src: "3", pgn: 129026 } } : {}),
      values: [{ path: "navigation.speedOverGround", value: 1 }]
    });
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("2026-04-27T00:00:00.000Z", true)] },
      "client-a"
    );
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("2026-04-27T00:00:01.000Z", false)] },
      "client-a"
    );

    const [record] = registry.snapshot().sources;
    expect(record.identity).toMatchObject({ label: "N2K", type: "NMEA2000", src: "3" });
    expect(record.raw.source).toEqual({ label: "N2K", type: "NMEA2000", src: "3", pgn: 129026 });
    expect(registry.getMetrics().conflicts).toBe(0);

    // Another client's $source-only update does not borrow client-a's source.
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("2026-04-27T00:00:02.000Z", false)] },
      "client-b"
    );
    expect(registry.getMetrics().conflicts).toBeGreaterThan(0);
  });

  test("an omitted source keeps the record's identity after the remembered one is evicted", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const n2k = { label: "N2K", type: "NMEA2000", src: "3", pgn: 129026 };
    const update = ($source, source) => ({
      timestamp: "2026-04-27T00:00:00.000Z",
      $source,
      ...(source ? { source } : {}),
      values: [{ path: "navigation.speedOverGround", value: 1 }]
    });
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("n2k.3", n2k)] },
      "client-a"
    );
    // Another client's (context, $source) pairs push client-a's remembered
    // source out of the shared cache; client-a still omits it.
    for (let i = 0; i < SOURCE_REGISTRY_MAX_RECORDS; i++) {
      registry.upsertFromDelta(
        {
          context: `vessels.urn:mrn:imo:mmsi:${230000000 + i}`,
          updates: [update("ais.1", { label: "ais", type: "NMEA0183" })]
        },
        "client-b"
      );
    }
    registry.upsertFromDelta({ context: "vessels.self", updates: [update("n2k.3")] }, "client-a");

    const record = registry.snapshot().sources.find((s) => s.raw.$source === "n2k.3");
    expect(record.identity).toMatchObject({ label: "N2K", type: "NMEA2000", pgn: 129026 });
    expect(record.raw.source).toEqual(n2k);
  });

  test("an omitted source with no record or remembered source is restored by the next full one", () => {
    // A receiver restart: the sender still omits the source it sent before.
    const registry = createSourceRegistry({ debug: jest.fn() });
    const n2k = { label: "N2K", type: "NMEA2000", src: "3", pgn: 129026 };
    const update = (timestamp, source) => ({
      timestamp,
      $source: "n2k.3",
      ...(source ? { source } : {}),
      values: [{ path: "navigation.speedOverGround", value: 1 }]
    });
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("2026-04-27T00:00:10.000Z")] },
      "client-a"
    );
    let record = registry.snapshot().sources.find((s) => s.raw.$source === "n2k.3");
    expect(record.identity).toMatchObject({ label: "legacy:n2k.3", type: "legacy" });

    // The resend carries an older timestamp (a delayed packet); it still
    // replaces the placeholder.
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("2026-04-27T00:00:05.000Z", n2k)] },
      "client-a"
    );
    record = registry.snapshot().sources.find((s) => s.raw.$source === "n2k.3");
    expect(record.identity).toMatchObject({ label: "N2K", type: "NMEA2000", pgn: 129026 });
    expect(registry.getMetrics().conflicts).toBe(0);
  });

  test("an omitted source whose record was evicted is restored by the next full one", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const n2k = { label: "N2K", type: "NMEA2000", src: "3", pgn: 129026 };
    const update = ($source, timestamp, source) => ({
      timestamp,
      $source,
      ...(source ? { source } : {}),
      values: [{ path: "navigation.speedOverGround", value: 1 }]
    });
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("n2k.3", "2026-04-27T00:00:00.000Z", n2k)] },
      "client-a"
    );
    // Distinct `$source` values evict both the record and the remembered source.
    for (let i = 0; i < SOURCE_REGISTRY_MAX_RECORDS; i++) {
      registry.upsertFromDelta(
        {
          context: "vessels.self",
          updates: [
            update(`ais.${i}`, "2026-04-27T00:00:01.000Z", { label: "ais", type: "NMEA0183" })
          ]
        },
        "client-b"
      );
    }
    expect(registry.snapshot().sources.find((s) => s.raw.$source === "n2k.3")).toBeUndefined();

    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("n2k.3", "2026-04-27T00:00:30.000Z")] },
      "client-a"
    );
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("n2k.3", "2026-04-27T00:00:20.000Z", n2k)] },
      "client-a"
    );
    const record = registry.snapshot().sources.find((s) => s.raw.$source === "n2k.3");
    expect(record.identity).toMatchObject({ label: "N2K", type: "NMEA2000", pgn: 129026 });
  });

  test("a later $source-only update from another client keeps the structured label and type", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const update = (timestamp, source) => ({
      timestamp,
      $source: "n2k.3",
      ...(source ? { source } : {}),
      values: [{ path: "navigation.speedOverGround", value: 1 }]
    });
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [update("2026-04-27T00:00:00.000Z", { label: "N2K", type: "NMEA2000" })]
      },
      "client-a"
    );
    registry.upsertFromDelta(
      { context: "vessels.self", updates: [update("2026-04-27T00:00:01.000Z")] },
      "client-b"
    );

    const record = registry.snapshot().sources.find((s) => s.raw.$source === "n2k.3");
    expect(record.identity).toMatchObject({ label: "N2K", type: "NMEA2000" });
    expect(record.provenance.sourceClientInstanceId).toBe("client-b");
  });

  test("an omitted source is taken from the same context, not another one", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const nmea = (sentence) => ({ label: "gps", type: "NMEA0183", talker: "GP", sentence });
    const send = (context, ts, source) =>
      registry.upsertFromDelta(
        {
          context,
          updates: [
            {
              timestamp: ts,
              $source: "gps.GP",
              ...(source ? { source } : {}),
              values: [{ path: "navigation.speedOverGround", value: 1 }]
            }
          ]
        },
        "client-a"
      );

    send("vessels.self", "2026-04-27T00:00:00.000Z", nmea("RMC"));
    send("vessels.urn:mrn:imo:mmsi:230000002", "2026-04-27T00:00:01.000Z", nmea("GGA"));
    send("vessels.self", "2026-04-27T00:00:02.000Z", undefined);

    const [record] = registry.snapshot().sources;
    expect(record.raw.source).toEqual(nmea("RMC"));
  });

  test("a delayed older source does not replace the remembered newer one", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const n2k = (pgn) => ({ label: "N2K", type: "NMEA2000", src: "3", pgn });
    const send = (second, source) =>
      registry.upsertFromDelta(
        {
          context: "vessels.self",
          updates: [
            {
              timestamp: `2026-04-27T00:00:0${second}.000Z`,
              $source: "n2k.3",
              ...(source ? { source } : {}),
              values: [{ path: "navigation.speedOverGround", value: second }]
            }
          ]
        },
        "client-a"
      );

    // Delivery order 0, 2, 1, 3: seq 1 (PGN A) arrives after seq 2 (PGN B),
    // and seq 3 omits its unchanged source B.
    send(0, n2k(129025));
    send(2, n2k(129026));
    send(1, n2k(129025));
    expect(registry.snapshot().sources[0].identity.pgn).toBe(129026);
    send(3, undefined);

    const [record] = registry.snapshot().sources;
    expect(record.identity.pgn).toBe(129026);
    expect(record.raw.source).toEqual(n2k(129026));
  });

  test("a source on an update without a timestamp replaces the remembered one", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    const n2k = (pgn) => ({ label: "N2K", type: "NMEA2000", src: "3", pgn });
    const send = (timestamp, source) =>
      registry.upsertFromDelta(
        {
          context: "vessels.self",
          updates: [
            {
              ...(timestamp ? { timestamp } : {}),
              $source: "n2k.3",
              ...(source ? { source } : {}),
              values: [{ path: "navigation.speedOverGround", value: 1 }]
            }
          ]
        },
        "client-a"
      );

    send("2026-04-27T00:00:00.000Z", n2k(129025));
    send(undefined, n2k(129026));
    // A timestamped source replaces one remembered without a timestamp,
    // whatever the receiver's clock reads; the sender assumes the same.
    send("2020-01-01T00:00:00.000Z", n2k(129029));
    send(undefined, undefined);

    expect(registry.snapshot().sources[0].raw.source).toEqual(n2k(129029));
  });

  test("uses source update timestamp precedence when merging identity upgrades", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            timestamp: "2026-04-27T00:00:00.000Z",
            $source: "legacy.1",
            source: { label: "legacy:legacy.1", type: "legacy" },
            values: [{ path: "navigation.speedOverGround", value: 1 }]
          }
        ]
      },
      "client-a"
    );

    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            timestamp: "2026-04-27T00:00:01.000Z",
            $source: "legacy.1",
            source: { label: "Upgraded Source", type: "NMEA2000" },
            values: [{ path: "navigation.speedOverGround", value: 2 }]
          }
        ]
      },
      "client-a"
    );

    const snap = registry.snapshot();
    const source = snap.sources.find((s) => s.raw.$source === "legacy.1");
    expect(source.identity.label).toBe("Upgraded Source");
    expect(source.identity.type).toBe("NMEA2000");
  });

  test("accepts identity when label is missing but other identity fields are present", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            source: { src: "n2k", instance: "5", pgn: 127250 },
            values: [{ path: "navigation.headingTrue", value: 1.1 }]
          }
        ]
      },
      "client-a"
    );

    const snap = registry.snapshot();
    expect(snap.size).toBe(1);
    expect(snap.sources[0].identity.src).toBe("n2k");
    expect(snap.sources[0].identity.instance).toBe("5");
  });

  test("does not create a source record when update has no source metadata even with client id", () => {
    const registry = createSourceRegistry({ debug: jest.fn() });
    registry.upsertFromDelta(
      {
        context: "vessels.self",
        updates: [
          {
            values: [{ path: "navigation.speedOverGround", value: 4.2 }]
          }
        ]
      },
      "client-a"
    );

    const snap = registry.snapshot();
    const metrics = registry.getMetrics();
    expect(snap.size).toBe(0);
    expect(metrics.missingIdentity).toBe(1);
  });
});

describe("source snapshot merge", () => {
  test("merges snapshot sources without replacing existing source tree entries", () => {
    const root = {
      sources: {
        local: {
          label: "local",
          nested: { keep: true }
        }
      }
    };
    const app = { debug: jest.fn(), signalk: { retrieve: jest.fn(() => root) } };

    const added = mergeSourceSnapshot(app, {
      local: { nested: { added: true } },
      remote: { label: "remote", type: "NMEA0183" }
    });

    expect(added).toBe(1);
    expect(root.sources).toEqual({
      local: {
        label: "local",
        nested: { keep: true, added: true }
      },
      remote: { label: "remote", type: "NMEA0183" }
    });
  });

  test("rejects malformed source snapshots without mutating source tree", () => {
    const root = {
      sources: {
        local: { label: "local", type: "test" }
      }
    };
    const app = { debug: jest.fn(), signalk: { retrieve: jest.fn(() => root) } };

    const added = mergeSourceSnapshot(app, ["not", "a", "source", "tree"]);

    expect(added).toBe(0);
    expect(root.sources).toEqual({
      local: { label: "local", type: "test" }
    });
  });

  test("warns once when retrieve() stops returning a live tree reference", () => {
    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      // A fresh copy per call means the merge mutation is silently lost —
      // exactly the future-server breakage the diagnostic exists to surface.
      signalk: { retrieve: jest.fn(() => ({ sources: {} })) }
    };

    mergeSourceSnapshot(app, { remote: { label: "remote" } });
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("live tree"));

    // One-shot: a second merge does not repeat the diagnostic.
    mergeSourceSnapshot(app, { remote2: { label: "remote2" } });
    expect(app.error).toHaveBeenCalledTimes(1);
  });
});

describe("provider cap against the live tree", () => {
  const { SOURCE_SNAPSHOT_MAX_PROVIDERS } = require("../../lib/constants");

  function makeApp(root) {
    return { debug: jest.fn(), signalk: { retrieve: jest.fn(() => root) } };
  }

  test("rotating provider names cannot grow /sources past the cap", () => {
    // Regression: the cap only limited providers per merge call, so each
    // snapshot could add up to the cap in NEW keys and rotating names grew
    // the live tree without bound.
    const root = { sources: {} };
    const app = makeApp(root);
    for (let batch = 0; batch < 3; batch++) {
      const snapshot = {};
      for (let i = 0; i < SOURCE_SNAPSHOT_MAX_PROVIDERS; i++) {
        snapshot[`prov${batch}x${i}`] = { label: `p${batch}-${i}` };
      }
      mergeSourceSnapshot(app, snapshot);
    }
    expect(Object.keys(root.sources).length).toBe(SOURCE_SNAPSHOT_MAX_PROVIDERS);
  });

  test("merging into an existing provider stays allowed at the cap", () => {
    const root = { sources: {} };
    const app = makeApp(root);
    const full = {};
    for (let i = 0; i < SOURCE_SNAPSHOT_MAX_PROVIDERS; i++) {
      full[`prov${i}`] = { label: `p${i}` };
    }
    mergeSourceSnapshot(app, full);
    mergeSourceSnapshot(app, { prov0: { label: "p0", updated: true } });
    expect(root.sources.prov0).toEqual({ label: "p0", updated: true });
    expect(Object.keys(root.sources).length).toBe(SOURCE_SNAPSHOT_MAX_PROVIDERS);
  });
});

describe("nested keys against the live tree", () => {
  const { SOURCE_SNAPSHOT_MAX_OBJECT_KEYS } = require("../../lib/constants");

  function makeApp(root) {
    return { debug: jest.fn(), signalk: { retrieve: jest.fn(() => root) } };
  }

  test("Object.prototype member names are never merged", () => {
    const root = { sources: { n2k: { label: "n2k" } } };
    const app = makeApp(root);
    for (const key of ["hasOwnProperty", "toString", "valueOf", "toJSON", "isPrototypeOf"]) {
      mergeSourceSnapshot(app, { [key]: { label: "x" } });
      mergeSourceSnapshot(app, { n2k: { [key]: "x" } });
      mergeSourceSnapshot(app, { ais: { nested: { [key]: 1 } } });
    }
    expect(Object.keys(root.sources)).toEqual(["n2k"]);
    expect(root.sources.n2k).toEqual({ label: "n2k" });
    expect(Object.keys(root.sources.n2k)).toEqual(["label"]);
    expect(JSON.parse(JSON.stringify(root.sources))).toEqual({ n2k: { label: "n2k" } });
  });

  test("rotating sub-keys cannot grow a provider past the per-object cap", () => {
    // Regression: the cap applied only to providers, so each snapshot could
    // add new sub-keys under an existing provider without bound.
    const root = { sources: { n2k: {} } };
    const app = makeApp(root);
    for (let batch = 0; batch < 3; batch++) {
      const device = {};
      for (let i = 0; i < SOURCE_SNAPSHOT_MAX_OBJECT_KEYS; i++) {
        device[`dev${batch}x${i}`] = { n2k: { pgns: {} } };
      }
      mergeSourceSnapshot(app, { n2k: device });
    }
    expect(Object.keys(root.sources.n2k).length).toBe(SOURCE_SNAPSHOT_MAX_OBJECT_KEYS);
    expect(app.debug).toHaveBeenCalledWith(expect.stringContaining("per-object cap"));

    // Existing sub-keys still update at the cap.
    mergeSourceSnapshot(app, { n2k: { dev0x0: { n2k: { pgns: { 129025: "x" } } } } });
    expect(root.sources.n2k.dev0x0.n2k.pgns).toEqual({ 129025: "x" });
  });
});
