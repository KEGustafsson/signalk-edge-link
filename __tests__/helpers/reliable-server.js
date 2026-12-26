"use strict";

/**
 * The receiving side of the reliable server, without a network: a test builds the packets of a
 * client, and decides when and from where they arrive.
 */

const { brotliCompressSync } = require("node:zlib");
const createMetrics = require("../../lib/metrics");
const { encryptBinary } = require("../../lib/crypto");
const { encodeSenderIdentity } = require("../../lib/codec/sender-identity");
const { PacketBuilder, PacketParser, PacketType } = require("../../lib/packet");
const { createServerContext } = require("../../lib/transport/pipeline/reliable-server/context");
const { receivePacket } = require("../../lib/transport/pipeline/reliable-server/receive");
const { removeSession } = require("../../lib/transport/pipeline/reliable-server/sessions");

const SECRET = "12345678901234567890123456789012";
/** Where a client is, unless the test says something else. */
const HERE = { address: "10.0.0.5", port: 6000 };

const placeOf = ({ address, port }) => `${address}:${port}`;

const servers = [];

/** `appExtras`: what else the server's Signal K can do, such as `getSelfPath`. */
function startServer(options = {}, appExtras = {}) {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn(), ...appExtras };
  /** What the server has sent: the packet, and where to. */
  const sent = [];
  const state = {
    instanceId: null,
    options: { secretKey: SECRET, protocolVersion: 3, reliability: {}, ...options },
    socketUdp: {
      send: (packet, port, address, done) => {
        sent.push({ packet, to: placeOf({ address, port }) });
        done?.(null);
      }
    }
  };
  const ctx = createServerContext({ app, state, metricsApi: createMetrics() });
  const parser = new PacketParser({ secretKey: SECRET });
  /** The packets of a type for a client, each with where to: only that client can read them. */
  const answers = (type, epoch) =>
    sent.flatMap(({ packet, to }) => {
      try {
        return packet[3] === type ? [{ to, ...parser.parseHeader(packet, { epoch }) }] : [];
      } catch {
        return [];
      }
    });
  const removeSessions = () => {
    [...ctx.clientSessions.keys()].forEach((key) => removeSession(ctx, key));
  };
  servers.push({ removeSessions });
  return {
    app,
    ctx,
    metrics: ctx.metrics,
    sent,
    receive: (packet, from = HERE) => receivePacket(ctx, packet, SECRET, from),
    /** As when nothing has come for five minutes. */
    endSessions: removeSessions,
    /** The values that Signal K has got, in order. */
    values: () =>
      app.handleMessage.mock.calls
        .flatMap(([, { updates }]) => updates)
        .flatMap(({ values }) => values.map(({ value }) => value)),
    answers,
    /** The sequences that it has acknowledged to a client, or has asked for. */
    acked: (epoch) => answers(PacketType.ACK, epoch).map(({ payload }) => payload.readUInt32BE(0)),
    missed: (epoch) =>
      answers(PacketType.NAK, epoch).map(({ payload }) => parser.parseNAKPayload(payload))
  };
}

/** Call it after each test: the servers of that test have timers. */
function stopServers() {
  servers.splice(0).forEach(({ removeSessions }) => removeSessions());
}

const encode = (content) =>
  encryptBinary(brotliCompressSync(Buffer.from(JSON.stringify(content))), SECRET);
const ENCODED = { compressed: true, encrypted: true };

/** One start of a client, which its epoch names. `vessel` is [context, name]. */
function startClient(connectionEpoch, { name = "c", sequence = 500, vessel } = {}) {
  const builder = new PacketBuilder({
    secretKey: SECRET,
    connectionEpoch,
    initialSequence: sequence
  });
  const who = {
    clientId: name,
    instanceId: name,
    ...(vessel && { vessel: encodeSenderIdentity(...vessel, SECRET) })
  };
  return {
    epoch: connectionEpoch,
    builder,
    hello: (info) => builder.buildHelloPacket({ ...who, ...info }),
    heartbeat: () => builder.buildHeartbeatPacket(),
    /** The next DATA, with one value. `sequence` skips or goes back to one. */
    data: (value, { sequence: seq, path = "navigation.speedOverGround", ...delta } = {}) => {
      const { context = "vessels.self", ...update } = delta;
      if (seq !== undefined) {
        builder.setSequence(seq);
      }
      const updates = [{ ...update, values: [{ path, value }] }];
      return builder.buildDataPacket(encode([{ context, updates }]), ENCODED);
    },
    metadata: (seq, entries) =>
      builder.buildMetadataPacket(
        encode({ v: 1, kind: "snapshot", seq, idx: 0, total: 1, entries }),
        ENCODED
      )
  };
}

module.exports = { HERE, SECRET, startClient, startServer, stopServers };
