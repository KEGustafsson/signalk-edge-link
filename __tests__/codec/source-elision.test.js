"use strict";

const {
  createSourceElisionState,
  elideRepeatedSources,
  resetSourceElision,
  sourceElisionStateFor,
  assignCarrierSequence,
  resendSourcesCarriedBy,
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

/** A delta whose update is timestamped `second` seconds into 2026. */
function at(source, second) {
  const d = delta(source);
  d.updates[0].timestamp = `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  return d;
}

function delta(source = N2K_SOURCE, $source = "n2k-gateway.3", context = "vessels.self") {
  const update = {
    $source,
    source,
    timestamp: "2026-01-01T00:00:00.000Z",
    values: [{ path: "navigation.speedOverGround", value: 3.2 }]
  };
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
    expect(elideRepeatedSources(at(changed, 1), state, 10).updates[0].source).toEqual(changed);
    expect(elideRepeatedSources(at(changed, 2), state, 20).updates[0].source).toBeUndefined();

    const later = 20 + SOURCE_RESEND_INTERVAL_MS;
    expect(elideRepeatedSources(at(changed, 3), state, later).updates[0].source).toEqual(changed);
    expect(
      elideRepeatedSources(at(changed, 4), state, later + 1).updates[0].source
    ).toBeUndefined();

    resetSourceElision(owner);
    expect(elideRepeatedSources(at(changed, 5), state, later + 2).updates[0].source).toEqual(
      changed
    );
  });

  test("keeps sending a source the receiver rejects as older until it can retain it", () => {
    const state = createSourceElisionState();
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };

    expect(elideRepeatedSources(at(a, 10), state, 0).updates[0].source).toEqual(a);
    // B is older than the retained A, so the receiver keeps A.
    expect(elideRepeatedSources(at(b, 5), state, 1).updates[0].source).toEqual(b);
    expect(elideRepeatedSources(at(b, 11), state, 2).updates[0].source).toEqual(b);
    // The receiver now retains B.
    expect(elideRepeatedSources(at(b, 12), state, 3).updates[0].source).toBeUndefined();
    expect(elideRepeatedSources(at(a, 13), state, 4).updates[0].source).toEqual(a);
  });

  test("after a reset, an older source is not taken as the retained one", () => {
    const owner = {};
    const state = sourceElisionStateFor(owner);
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };

    expect(elideRepeatedSources(at(b, 20), state, 0).updates[0].source).toEqual(b);
    resetSourceElision(owner);
    // The receiver may still retain B at 20, so it rejects A at 10 and A at 30
    // must carry its source.
    expect(elideRepeatedSources(at(a, 10), state, 1).updates[0].source).toEqual(a);
    expect(elideRepeatedSources(at(a, 30), state, 2).updates[0].source).toEqual(a);
    expect(elideRepeatedSources(at(a, 31), state, 3).updates[0].source).toBeUndefined();
  });

  test("a source on an update without a timestamp becomes the retained one", () => {
    const state = createSourceElisionState();
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };
    const untimed = (source) => {
      const d = delta(source);
      delete d.updates[0].timestamp;
      return d;
    };

    expect(elideRepeatedSources(untimed(b), state, 0).updates[0].source).toEqual(b);
    expect(elideRepeatedSources(untimed(b), state, 1).updates[0].source).toBeUndefined();
    // A timestamped source replaces it, but a delayed untimed B would replace
    // A again, so A is always sent from now on.
    expect(elideRepeatedSources(at(a, 3), state, 2).updates[0].source).toEqual(a);
    expect(elideRepeatedSources(at(a, 4), state, 3).updates[0].source).toEqual(a);
    expect(elideRepeatedSources(untimed(b), state, 4).updates[0].source).toEqual(b);
    expect(elideRepeatedSources(untimed(b), state, 5).updates[0].source).toEqual(b);
  });

  test("after a change at an equal timestamp, sends the source until a later one carries it", () => {
    const state = createSourceElisionState();
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };

    expect(elideRepeatedSources(at(a, 10), state, 0).updates[0].source).toEqual(a);
    expect(elideRepeatedSources(at(b, 10), state, 1).updates[0].source).toEqual(b);
    // The receiver retains A or B depending on which packet it took first.
    expect(elideRepeatedSources(at(b, 10), state, 2).updates[0].source).toEqual(b);
    expect(elideRepeatedSources(at(b, 11), state, 3).updates[0].source).toEqual(b);
    // B at 11 is retained whatever the order.
    expect(elideRepeatedSources(at(b, 12), state, 4).updates[0].source).toBeUndefined();
  });

  test("a reordered equal-timestamp change does not leave the receiver on the old source", () => {
    const { createSourceRegistry } = require("../../lib/source-replication");
    const state = createSourceElisionState();
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };
    const sent = [at(a, 10), at(b, 10), at(b, 10)].map((d, i) => elideRepeatedSources(d, state, i));

    // The reliable receiver accepts packets out of order while filling a gap.
    const registry = createSourceRegistry({ debug: jest.fn() });
    for (const i of [1, 0, 2]) {
      registry.upsertFromDelta(sent[i], "client-a");
    }

    const record = registry.snapshot().sources.find((r) => r.raw.$source === "n2k-gateway.3");
    expect(record.raw.source).toEqual(b);
  });

  test("with delivery tracking, a source is omitted only once its packet is acknowledged", () => {
    const state = createSourceElisionState();
    const delivered = new Set();
    state.isDelivered = (seq) => delivered.has(seq);
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };
    const send = (d, seq) => {
      const carried = [];
      const out = elideRepeatedSources(d, state, seq, carried);
      assignCarrierSequence(carried, seq);
      return out.updates[0].source;
    };

    expect(send(at(a, 10), 10)).toEqual(a);
    expect(send(at(b, 10), 11)).toEqual(b);
    expect(send(at(b, 11), 12)).toEqual(b);
    // Packet 12 is not acknowledged yet: if packet 13 reached the receiver
    // first, it would restore A, so B is still sent.
    expect(send(at(b, 12), 13)).toEqual(b);
    delivered.add(12);
    expect(send(at(b, 13), 14)).toBeUndefined();
  });

  test("a NAK for the packet that carried a source makes the next update carry it", () => {
    const owner = {};
    const state = sourceElisionStateFor(owner);
    const delivered = new Set();
    state.isDelivered = (seq) => delivered.has(seq);
    const a = { ...N2K_SOURCE, pgn: 129025 };
    const b = { ...N2K_SOURCE, pgn: 129026 };
    const send = (d, seq) => {
      const carried = [];
      const out = elideRepeatedSources(d, state, seq, carried);
      assignCarrierSequence(carried, seq);
      return out.updates[0].source;
    };

    expect(send(at(a, 10), 10)).toEqual(a);
    expect(send(at(b, 11), 11)).toEqual(b);
    // Packet 11 is lost; the receiver NAKs it, then abandons the gap and
    // acknowledges packet 12 cumulatively, so 11 leaves the queue undelivered.
    resendSourcesCarriedBy(owner, [11]);
    delivered.add(11);
    delivered.add(12);
    expect(send(at(b, 13), 13)).toEqual(b);
    expect(send(at(b, 14), 14)).toEqual(b);
    delivered.add(13);
    expect(send(at(b, 15), 15)).toBeUndefined();
  });

  test("a source too long to be remembered is always sent", () => {
    const state = createSourceElisionState();
    const long = { ...N2K_SOURCE, description: "x".repeat(SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH) };
    expect(elideRepeatedSources(delta(long), state, 0).updates[0].source).toEqual(long);
    expect(elideRepeatedSources(delta(long), state, 1).updates[0].source).toEqual(long);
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

  test("an update without source still dispatches under its $source", () => {
    const app = { handleMessage: jest.fn() };
    const withoutSource = delta();
    delete withoutSource.updates[0].source;
    expect(withoutSource.updates[0]).not.toHaveProperty("source");
    handleMessageBySource(app, withoutSource);
    expect(app.handleMessage.mock.calls[0][1].updates[0].$source).toBe("n2k-gateway.3");
  });

  test("omitting the repeated source shrinks the encoded delta", () => {
    const state = createSourceElisionState();
    const withSource = deltaBuffer(elideRepeatedSources(delta(), state, 0), true).length;
    const without = deltaBuffer(elideRepeatedSources(delta(), state, 1), true).length;
    expect(without).toBeLessThan(withSource - 50);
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
      // The receiver acknowledges each packet before the next send.
      return async (d) => {
        await pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);
        ackAll(pipe);
      };
    }
  };

  /** Acknowledge every outstanding DATA packet. */
  function ackAll(pipe) {
    const queue = pipe.getRetransmitQueue();
    const seqs = queue.getOldestSequences(1000, 0);
    if (seqs.length > 0) {
      queue.acknowledge(Math.max(...seqs));
    }
  }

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
      expect(sentUpdate(1)).not.toHaveProperty("source");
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

    ackAll(pipe);
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(2)).not.toHaveProperty("source");
  });

  test("v2: a source is omitted only once the packet that carried it is acknowledged", async () => {
    const pipe = createPipeline(2, "client", makeApp(), makeState(), createMetrics());
    const send = (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);

    await send(withPath("navigation.speedOverGround"));
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(0).source).toEqual(N2K_SOURCE);
    expect(sentUpdate(1).source).toEqual(N2K_SOURCE);

    ackAll(pipe);
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(2)).not.toHaveProperty("source");
  });

  test("v2: a NAKed packet's source is sent again even if the gap is acknowledged past", async () => {
    const pipe = createPipeline(2, "client", makeApp(), makeState(), createMetrics());
    const send = (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);
    const { PacketBuilder, PacketParser } = require("../../lib/packet");
    const nak = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET }).buildNAKPacket([0]);

    await send(withPath("navigation.speedOverGround")); // seq 0 carries the source
    await pipe.receiveNAK(new PacketParser({ secretKey: SECRET }).parseHeader(nak), "127.0.0.1", 1);
    // The receiver abandons the gap and acknowledges past seq 0.
    ackAll(pipe);
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(1).source).toEqual(N2K_SOURCE);
  });

  test("v2: a full-status request after a lost NAK makes the next update carry the source", async () => {
    // Every NAK for the carrying packet is lost: the receiver abandons the gap
    // and acknowledges past it, so the source is omitted until the receiver's
    // FULL_STATUS_REQUEST for the abandoned gap arrives.
    const pipe = createPipeline(2, "client", makeApp(), makeState(), createMetrics());
    const send = (d) => pipe.sendDelta([d], SECRET, "127.0.0.1", 12345);
    const { PacketBuilder } = require("../../lib/packet");
    const request = new PacketBuilder({
      protocolVersion: 3,
      secretKey: SECRET
    }).buildFullStatusRequestPacket({ secretKey: SECRET });

    await send(withPath("navigation.speedOverGround")); // seq 0 carries the source
    ackAll(pipe);
    await send(withPath("navigation.speedOverGround"));
    expect(sentUpdate(1)).not.toHaveProperty("source");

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
