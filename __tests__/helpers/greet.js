"use strict";

const { crc16, PacketFlags } = require("../../lib/packet");

/**
 * Let a client say HELLO: before that, a server takes none of its packets. `builder` is the
 * PacketBuilder that builds them.
 */
function greet(server, builder, rinfo, info) {
  return server.receivePacket(builder.buildHelloPacket(info), builder._secretKey, rinfo);
}

/** A packet like the ones of a version before 5.0.0: it does not say that it is bound. */
function asOldVersion(packet) {
  const old = Buffer.from(packet);
  old[4] &= ~PacketFlags.EPOCH_BOUND_AUTH;
  old.writeUInt16BE(crc16(old.subarray(0, 13)), 13);
  return old;
}

module.exports = { asOldVersion, greet };
