"use strict";

const msgpack = require("@msgpack/msgpack");
const {
  canonicalSourceJson,
  createSourceElisionState,
  createSourceRefCache,
  elideRepeatedSources,
  elideRepeatedSourcesInPayload,
  hasUnresolvedSource,
  isSourceRef,
  resetSourceElision,
  restoreElidedSources,
  sourceDigest,
  sourceElisionStateFor,
  SOURCE_RESEND_INTERVAL_MS
} = require("../../src/codec/source-elision");
const { SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH } = require("../../src/foundation/constants");
const compression = require("../../lib/codec/compression");
const { deltaBuffer } = require("../../lib/pipeline-utils");
const { handleMessageBySource } = require("../../lib/source-dispatch");
const createV1Pipeline = require("../../lib/pipeline");
const { createPipeline } = require("../../lib/pipeline-factory");
const createMetrics = require("../../lib/metrics");

const N2K_SOURCE = {
  label: "n2k-gateway",
  type: "NMEA2000",
  pgn: 129026,
  src: "3",
  deviceInstance: 0
};
const A = { ...N2K_SOURCE, pgn: 129025 };
const B = { ...N2K_SOURCE, pgn: 129026 };

function delta(source = N2K_SOURCE, $source = "n2k-gateway.3", context = "vessels.self") {
  const update = {
    $source,
    source,
    timestamp: "2026-01-01T00:00:00.000Z",
    values: [{ path: "navigation.speedOverGround", value: 3.2 }]
  };
  return { context, updates: [update] };
}

/** The reference a sender puts in place of `source`. */
const refOf = (source) => `#${sourceDigest(canonicalSourceJson(source))}`;

/** The source a sender puts on the wire for `source` at `nowMs`. */
const sent = (state, source, nowMs) =>
  elideRepeatedSources(delta(source), state, nowMs).updates[0].source;

afterEach(() => jest.restoreAllMocks());

describe("elideRepeatedSources", () => {
  test("sends a source object once per (context, $source), then a reference to it", () => {
    const state = createSourceElisionState();
    const first = delta();
    expect(elideRepeatedSources(first, state, 1000)).toBe(first);

    const second = elideRepeatedSources(delta(), state, 2000);
    expect(second.updates[0].source).toBe(refOf(N2K_SOURCE));
    expect(isSourceRef(second.updates[0].source)).toBe(true);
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
    expect(sent(state, A, 0)).toEqual(A);

    expect(sent(state, B, 10)).toEqual(B);
    expect(sent(state, B, 20)).toBe(refOf(B));
    // Changing back sends the object again: the reference names content, not
    // the latest change.
    expect(sent(state, A, 30)).toEqual(A);
    expect(sent(state, A, 40)).toBe(refOf(A));

    const later = 40 + SOURCE_RESEND_INTERVAL_MS;
    expect(sent(state, A, later)).toEqual(A);
    expect(sent(state, A, later + 1)).toBe(refOf(A));

    resetSourceElision(owner);
    expect(sent(state, A, later + 2)).toEqual(A);
  });

  test.each([
    ["a delta", elideRepeatedSources],
    ["a payload", elideRepeatedSourcesInPayload]
  ])("the resend interval does not depend on the clock: %s", (_what, elide) => {
    const state = sourceElisionStateFor({});
    const elapsed = jest.spyOn(performance, "now");
    const clock = jest.spyOn(Date, "now");
    const sentAt = (ms, time) => {
      elapsed.mockReturnValue(ms);
      clock.mockReturnValue(time);
      return elide(delta(A), state).updates[0].source;
    };
    expect(sentAt(1000, 7_200_000)).toEqual(A);
    expect(sentAt(999 + SOURCE_RESEND_INTERVAL_MS, 3_600_000)).toBe(refOf(A));
    expect(sentAt(1000 + SOURCE_RESEND_INTERVAL_MS, 3_600_000)).toEqual(A);
  });

  test("a reference names the source's content, whatever its key order", () => {
    const reordered = {
      deviceInstance: 0,
      src: "3",
      pgn: 129026,
      type: "NMEA2000",
      label: "n2k-gateway"
    };
    expect(refOf(reordered)).toBe(refOf(N2K_SOURCE));
    expect(refOf(A)).not.toBe(refOf(B));
    expect(refOf({ ...N2K_SOURCE, extra: undefined })).toBe(refOf(N2K_SOURCE));
  });

  test("a source that is not an object is dropped, so a string on the wire is a reference", () => {
    const state = createSourceElisionState();
    for (const bogus of [refOf(N2K_SOURCE), "gps", 7, ["a"], null]) {
      const out = elideRepeatedSources(delta(bogus), state, 0);
      expect(out.updates[0]).not.toHaveProperty("source");
    }
  });

  test("a source that cannot be referenced is always sent as an object", () => {
    const state = createSourceElisionState();
    const long = { ...N2K_SOURCE, description: "x".repeat(SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH) };
    const loneSurrogate = { ...N2K_SOURCE, label: `gw${String.fromCharCode(0xd800)}` };
    for (const source of [long, loneSurrogate]) {
      expect(sent(state, source, 0)).toEqual(source);
      expect(sent(state, source, 1)).toEqual(source);
    }
    expect(state.sent.size).toBe(0);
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

  test("an update with a reference still dispatches under its $source", () => {
    const app = { handleMessage: jest.fn() };
    const referenced = delta(refOf(N2K_SOURCE));
    handleMessageBySource(app, referenced);
    const dispatched = app.handleMessage.mock.calls[0][1].updates[0];
    expect(dispatched.$source).toBe("n2k-gateway.3");
    expect(dispatched).not.toHaveProperty("source");
  });

  test("a reference shrinks the encoded delta", () => {
    const state = createSourceElisionState();
    const withSource = deltaBuffer(elideRepeatedSources(delta(), state, 0), true).length;
    const referenced = deltaBuffer(elideRepeatedSources(delta(), state, 1), true).length;
    expect(referenced).toBeLessThanOrEqual(withSource - 50);
  });
});

describe("restoreElidedSources", () => {
  /** Run deltas through a sender and return what it put on the wire. */
  function sendAll(sources) {
    const state = createSourceElisionState();
    return sources.map((source, i) => elideRepeatedSources(delta(source), state, i));
  }

  const restore = (cache, d, client = "client-a") => restoreElidedSources(d, cache, client);

  test("a reference resolves to exactly the source it names, in any arrival order", () => {
    // A, A (ref), B, B (ref), A, A (ref)
    const wire = sendAll([A, A, B, B, A, A]);
    expect(isSourceRef(wire[1].updates[0].source)).toBe(true);
    expect(isSourceRef(wire[3].updates[0].source)).toBe(true);

    const cache = createSourceRefCache();
    // Reordered as a reliable receiver may accept them while filling a gap.
    for (const i of [2, 0, 5, 3, 1, 4]) {
      const { delta: out, unresolvedCount } = restore(cache, wire[i]);
      expect(unresolvedCount).toBe(0);
      expect(out.updates[0].source).toEqual([A, A, B, B, A, A][i]);
    }
  });

  test("a source JSON would change is always sent in full", () => {
    const withNaN = { ...B, pgn: NaN };
    const withHole = { ...B, path: ["a", undefined] };
    for (const source of [withNaN, { ...B, pgn: Infinity }, withHole]) {
      expect(canonicalSourceJson(source)).toBeNull();
      const wire = sendAll([source, source]);
      expect(wire[1].updates[0].source).toBe(source);
    }
    // A finite source is still referenced.
    expect(isSourceRef(sendAll([B, B])[1].updates[0].source)).toBe(true);
  });

  test("an own __proto__ key is part of the digest and survives the round trip", () => {
    const withProto = JSON.parse('{"label":"n2k-gateway","type":"NMEA2000","__proto__":{"x":1}}');
    const plain = JSON.parse('{"label":"n2k-gateway","type":"NMEA2000"}');
    expect(refOf(withProto)).not.toBe(refOf(plain));

    const wire = sendAll([withProto, withProto]);
    const cache = createSourceRefCache();
    restore(cache, wire[0]);
    const restored = restore(cache, wire[1]).delta.updates[0].source;
    expect(Object.prototype.hasOwnProperty.call(restored, "__proto__")).toBe(true);
    expect(restored.__proto__).toEqual({ x: 1 });
  });

  test("a reference to a source that never arrived is reported, never resolved to another", () => {
    const wire = sendAll([A, B, B]);
    const cache = createSourceRefCache();
    restore(cache, wire[0]);
    // The packet carrying B is lost, whatever happens to its NAKs or its ACK.
    const { delta: out, unresolvedCount } = restore(cache, wire[2]);
    expect(out.updates[0]).not.toHaveProperty("source");
    expect(out.updates[0].$source).toBe("n2k-gateway.3");
    expect(out.updates[0].values).toHaveLength(1);
    expect(unresolvedCount).toBe(1);
    expect(hasUnresolvedSource(out.updates[0])).toBe(true);
    // The marker is a symbol: no encoder carries it.
    expect(JSON.stringify(out)).toBe(JSON.stringify(wire[2]).replace(/,?"source":"#[^"]+"/, ""));

    // Once B arrives, the same reference resolves.
    restore(cache, delta(B));
    expect(restore(cache, wire[2]).delta.updates[0].source).toEqual(B);
  });

  test("only the update with the unknown reference is marked, not others with its $source", () => {
    // One delta: a reference to A, whose object was lost, then B itself.
    const batch = {
      context: "vessels.self",
      updates: [delta(refOf(A)).updates[0], delta(B).updates[0]]
    };
    const { delta: out, unresolvedCount } = restore(createSourceRefCache(), batch);
    expect(unresolvedCount).toBe(1);
    expect(out.updates.map(hasUnresolvedSource)).toEqual([true, false]);
    expect(out.updates[1].source).toEqual(B);
  });

  test("a reference resolves only to a source from the same client", () => {
    const wire = sendAll([A, A]);
    const cache = createSourceRefCache();
    restore(cache, wire[0], "client-a");
    expect(restore(cache, wire[1], "client-b").unresolvedCount).toBe(1);
    expect(restore(cache, wire[1], "client-a").delta.updates[0].source).toEqual(A);
  });

  test.each([
    ["JSON", (d) => JSON.parse(JSON.stringify(d))],
    ["MessagePack", (d) => msgpack.decode(compression.encodeMsgpack(d))]
  ])("a reference resolves after the source crossed the wire as %s", (_name, wire) => {
    const odd = {
      type: "NMEA2000",
      label: "gw",
      note: undefined,
      pgn: 129026,
      nested: { b: 1, a: 2 }
    };
    const state = createSourceElisionState();
    const first = elideRepeatedSources(delta(odd), state, 0);
    const second = elideRepeatedSources(delta(odd), state, 1);
    const cache = createSourceRefCache();
    restore(cache, wire(first));
    const { delta: out, unresolvedCount } = restore(cache, wire(second));
    expect(unresolvedCount).toBe(0);
    expect(out.updates[0].source).toEqual(JSON.parse(JSON.stringify(odd)));
  });

  test("a string source that is not a reference is left alone", () => {
    const cache = createSourceRefCache();
    const d = delta("gps");
    const { delta: out, unresolvedCount } = restore(cache, d);
    expect(out).toBe(d);
    expect(unresolvedCount).toBe(0);
  });

  test("each hit returns a fresh copy of the stored source", () => {
    const wire = sendAll([A, A, A]);
    const cache = createSourceRefCache();
    restore(cache, wire[0]);
    const first = restore(cache, wire[1]).delta.updates[0].source;
    first.label = "mutated";
    expect(restore(cache, wire[2]).delta.updates[0].source).toEqual(A);
  });

  test("the cache is bounded in entries and length, and a hit keeps an entry", () => {
    const cache = createSourceRefCache(2, 10_000);
    const sources = [0, 1, 2].map((i) => ({ ...N2K_SOURCE, deviceInstance: i }));
    restore(cache, delta(sources[0]));
    restore(cache, delta(sources[1]));
    // A hit makes sources[0] the most recently used.
    restore(cache, delta(refOf(sources[0])));
    restore(cache, delta(sources[2]));
    expect(restore(cache, delta(refOf(sources[0]))).unresolvedCount).toBe(0);
    expect(restore(cache, delta(refOf(sources[1]))).unresolvedCount).toBe(1);

    const tiny = createSourceRefCache(100, 150);
    restore(tiny, delta(sources[0]));
    restore(tiny, delta(sources[1]));
    expect(tiny.totalLength).toBeLessThanOrEqual(150);
    expect(tiny.entries.size).toBe(1);
  });
});

describe("source elision in the send pipelines", () => {
  const SECRET = "12345678901234567890123456789012";

  function makeState() {
    return {
      options: {
        secretKey: SECRET,
        udpAddress: "127.0.0.1",
        udpPort: 12345,
        protocolVersion: 2,
        useMsgpack: false,
        usePathDictionary: false,
        initialSequence: 0,
        reliability: {},
        congestionControl: {},
        pathFilter: { deny: ["navigation.courseOverGroundTrue"] }
      },
      // The PacketBuilders here have the same, as a server has it from the HELLO.
      connectionEpoch: 0,
      deltaTimerTime: 1000,
      instanceId: null,
      avgBytesPerDelta: 200,
      maxDeltasPerBatch: 5,
      lastPacketTime: 0,
      readyToSend: true,
      deltas: [],
      socketUdp: { send: jest.fn((buf, port, addr, cb) => cb && cb(null)) }
    };
  }

  function makeApp() {
    return {
      debug: jest.fn(),
      error: jest.fn(),
      handleMessage: jest.fn(),
      setPluginStatus: jest.fn(),
      setProviderStatus: jest.fn()
    };
  }

  const pipelines = {
    v1: (state) => {
      const pipe = createV1Pipeline(makeApp(), state, createMetrics());
      return (d) => pipe.packCrypt([d], SECRET, "127.0.0.1", 12345);
    },
    v2: (state) => {
      const pipe = createPipeline(2, "client", makeApp(), state, createMetrics());
      return (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);
    }
  };

  function withPath(path) {
    const d = delta();
    d.updates[0].values = [{ path, value: 1 }];
    return d;
  }

  let serialize;
  beforeEach(() => {
    serialize = jest.spyOn(compression, "deltaBuffer");
  });
  afterEach(() => {
    serialize.mockRestore();
  });

  /** The update of the n-th serialized payload. */
  const sentUpdate = (n) => serialize.mock.calls[n][0][0].updates[0];

  test.each(Object.keys(pipelines))(
    "%s: an update the path filter drops does not mark its source as sent",
    async (version) => {
      const send = pipelines[version](makeState());

      await send(withPath("navigation.courseOverGroundTrue"));
      expect(serialize).not.toHaveBeenCalled();

      await send(withPath("navigation.speedOverGround"));
      expect(sentUpdate(0).source).toEqual(N2K_SOURCE);

      await send(withPath("navigation.speedOverGround"));
      expect(sentUpdate(1).source).toBe(refOf(N2K_SOURCE));
      expect(sentUpdate(1).$source).toBe("n2k-gateway.3");
    }
  );

  test.each(Object.keys(pipelines))(
    "%s: a failed send makes the next update carry its source again",
    async (version) => {
      const send = pipelines[version](makeState());

      await send(withPath("navigation.speedOverGround"));
      expect(sentUpdate(0).source).toEqual(N2K_SOURCE);

      const compress = jest
        .spyOn(compression, "compressPayload")
        .mockRejectedValueOnce(new Error("compress failed"));
      await send(withPath("navigation.speedOverGround")).catch(() => {});
      compress.mockRestore();

      await send(withPath("navigation.speedOverGround"));
      expect(sentUpdate(2).source).toEqual(N2K_SOURCE);
    }
  );

  test("v2: a packet dropped from the retransmit queue unacknowledged resends its source", async () => {
    const pipe = createPipeline(2, "client", makeApp(), makeState(), createMetrics());
    const send = (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);

    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(0).source).toEqual(N2K_SOURCE);

    // The packet that carried the source expires without an ACK.
    expect(pipe.getRetransmitQueue().expireOld(-1)).toBe(1);

    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(1).source).toEqual(N2K_SOURCE);
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(2).source).toBe(refOf(N2K_SOURCE));
  });

  test("v2: a FULL_STATUS_REQUEST makes the next update carry the source object", async () => {
    // The receiver sends one when a reference it received is unknown.
    const pipe = createPipeline(2, "client", makeApp(), makeState(), createMetrics());
    const send = (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);
    const { PacketBuilder } = require("../../lib/packet");
    const request = new PacketBuilder({
      protocolVersion: 3,
      secretKey: SECRET,
      initialSequence: 1
    }).buildFullStatusRequestPacket({ secretKey: SECRET });

    await send(withPath("navigation.speedOverGround"));
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(1).source).toBe(refOf(N2K_SOURCE));

    await pipe.handleControlPacket(request, { address: "127.0.0.1", port: 12345 });
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(2).source).toEqual(N2K_SOURCE);
  });

  test("v2: a force-drained retransmit queue resends its sources", async () => {
    const state = makeState();
    state.options.reliability = { forceDrainAfterAckIdle: true, forceDrainAfterMs: 0 };
    const pipe = createPipeline(2, "client", makeApp(), state, createMetrics());
    const send = (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);

    // With no ACK at all, every send drains the queue unacknowledged.
    await send(withPath("navigation.speedOverGround"));
    expect(pipe.getRetransmitQueue().getSize()).toBe(0);
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(1).source).toEqual(N2K_SOURCE);
  });
});
