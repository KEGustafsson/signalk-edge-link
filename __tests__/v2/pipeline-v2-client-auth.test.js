const createMetrics = require("../../lib/metrics");
const { createPipelineV2Client } = require("../../lib/pipeline-v2-client");
const { PacketBuilder } = require("../../lib/packet");

function makeApp() {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn()
  };
}

function makeState(overrides = {}) {
  return {
    instanceId: "client-auth-test",
    // The PacketBuilders here have the same, as a server has it from the HELLO.
    connectionEpoch: 0,
    deltaTimerTime: 100,
    options: {
      protocolVersion: 3,
      secretKey: "12345678901234567890123456789012",
      reliability: {}
    },
    socketUdp: {
      send: jest.fn((_message, _port, _host, cb) => cb(null))
    },
    ...overrides
  };
}

describe("pipeline-v2-client authenticated control packets", () => {
  test("accepts signed ACK packets and clears the retransmit queue", async () => {
    const app = makeApp();
    const state = makeState();
    const metricsApi = createMetrics();
    const pipeline = createPipelineV2Client(app, state, metricsApi);

    const dataBuilder = new PacketBuilder({
      protocolVersion: 3,
      secretKey: state.options.secretKey,
      initialSequence: 12
    });
    const dataPacket = dataBuilder.buildDataPacket(Buffer.from("payload"));
    pipeline.getRetransmitQueue().add(12, dataPacket);

    const ackPacket = new PacketBuilder({
      protocolVersion: 3,
      secretKey: state.options.secretKey,
      initialSequence: 1
    }).buildACKPacket(12);

    await pipeline.handleControlPacket(ackPacket, { address: "127.0.0.1", port: 4446 });

    expect(pipeline.getRetransmitQueue().getSize()).toBe(0);
    expect(metricsApi.metrics.malformedPackets || 0).toBe(0);
  });

  test("rejects forged NAK packets without retransmitting data", async () => {
    const app = makeApp();
    const state = makeState();
    const metricsApi = createMetrics();
    const pipeline = createPipelineV2Client(app, state, metricsApi);

    const dataBuilder = new PacketBuilder({
      protocolVersion: 3,
      secretKey: state.options.secretKey,
      initialSequence: 21
    });
    const dataPacket = dataBuilder.buildDataPacket(Buffer.from("payload"));
    pipeline.getRetransmitQueue().add(21, dataPacket);

    const forgedNak = new PacketBuilder({
      protocolVersion: 3,
      secretKey: "6162636465666768696a6b6c6d6e6f707172737475767778797a313233343536",
      initialSequence: 1
    }).buildNAKPacket([21]);

    await pipeline.handleControlPacket(forgedNak, { address: "127.0.0.1", port: 4446 });

    expect(state.socketUdp.send).not.toHaveBeenCalled();
    expect(pipeline.getRetransmitQueue().getSize()).toBe(1);
    expect(metricsApi.metrics.malformedPackets).toBe(1);
  });
  // Once the packet is queued the queue owns recovery. Rethrowing made the
  // batcher resend the deltas under a new sequence while this copy stayed
  // queued, so the server later delivered both.
  test("records a udp send failure but keeps the queued packet instead of rethrowing", async () => {
    const app = makeApp();
    const state = makeState({
      socketUdp: {
        send: jest.fn((_message, _port, _host, cb) =>
          cb(Object.assign(new Error("forced UDP send failure"), { code: "EIO" }))
        )
      }
    });
    const metricsApi = createMetrics();
    const pipeline = createPipelineV2Client(app, state, metricsApi);

    await expect(
      pipeline.sendDelta(
        [{ updates: [{ values: [{ path: "navigation.courseOverGroundTrue", value: 3.1 }] }] }],
        state.options.secretKey,
        "127.0.0.1",
        4446
      )
    ).resolves.toBeUndefined();

    expect(pipeline.getRetransmitQueue().getSize()).toBe(1);
    expect(metricsApi.metrics.udpSendErrors).toBe(1);
    expect(metricsApi.metrics.errorCounts.udpSend).toBe(1);
    expect(metricsApi.metrics.bandwidth.packetsOut).toBe(0);
    expect(metricsApi.metrics.bandwidth.bytesOut).toBe(0);
    expect(app.error).toHaveBeenCalledWith(
      expect.stringContaining("send failed, retrying before later DATA")
    );
    pipeline.stop();
  });
});
