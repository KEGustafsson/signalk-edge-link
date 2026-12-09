"use strict";

/**
 * Review item I5: a hostname passed to socket.send makes dgram run dns.lookup
 * on the libuv pool for every datagram. udpSendAsync resolves once, reuses the
 * address, and falls back to the hostname while no address is known.
 */

const dns = require("dns");
const {
  udpSendAsync,
  sendAddressFor,
  HOST_LOOKUP_INTERVAL_MS
} = require("../../lib/transport/udp-socket-manager");

function okSocket() {
  return { send: jest.fn((_m, _p, _h, cb) => cb(null)) };
}

describe("udpSendAsync hostname resolution", () => {
  afterEach(() => jest.restoreAllMocks());

  test("resolves a hostname once and sends to the cached IPv4 address", async () => {
    const lookup = jest.spyOn(dns, "lookup").mockImplementation((_host, _opts, cb) => {
      cb(null, [
        { address: "2001:db8::7", family: 6 },
        { address: "192.0.2.7", family: 4 }
      ]);
    });
    const socket = okSocket();

    await udpSendAsync(socket, Buffer.from("a"), "Peer-Once.example", 4446);
    await udpSendAsync(socket, Buffer.from("b"), "peer-once.example", 4446);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(socket.send.mock.calls.map((c) => c[2])).toEqual(["192.0.2.7", "192.0.2.7"]);
  });

  test("falls back to the hostname when resolution fails", async () => {
    jest.spyOn(dns, "lookup").mockImplementation((_host, _opts, cb) => {
      cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []);
    });
    const socket = okSocket();

    await udpSendAsync(socket, Buffer.from("a"), "unresolvable.example", 4446);

    expect(socket.send.mock.calls[0][2]).toBe("unresolvable.example");
  });

  test("re-resolves after the refresh interval and follows an address change", () => {
    let current = "192.0.2.10";
    const lookup = jest.spyOn(dns, "lookup").mockImplementation((_host, _opts, cb) => {
      cb(null, [{ address: current, family: 4 }]);
    });
    const start = performance.now();
    const now = jest.spyOn(performance, "now").mockReturnValue(start);
    expect(sendAddressFor("moving-peer.example")).toBe("192.0.2.10");
    current = "198.51.100.5";
    expect(sendAddressFor("moving-peer.example")).toBe("192.0.2.10");
    now.mockReturnValue(start + HOST_LOOKUP_INTERVAL_MS + 1);
    expect(sendAddressFor("moving-peer.example")).toBe("198.51.100.5");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  test("a wall clock stepped back does not hold off the refresh", () => {
    // Regression: the interval was measured on Date.now(), so a backward step
    // after a lookup suppressed refreshes for the size of the step and sends
    // stayed on a stale address.
    let current = "192.0.2.20";
    const lookup = jest.spyOn(dns, "lookup").mockImplementation((_host, _opts, cb) => {
      cb(null, [{ address: current, family: 4 }]);
    });
    const start = performance.now();
    const now = jest.spyOn(performance, "now").mockReturnValue(start);
    const wall = Date.now();
    const dateNow = jest.spyOn(Date, "now").mockReturnValue(wall);
    expect(sendAddressFor("stepped-clock.example")).toBe("192.0.2.20");

    current = "198.51.100.20";
    dateNow.mockReturnValue(wall - 3_600_000);
    now.mockReturnValue(start + HOST_LOOKUP_INTERVAL_MS + 1);
    expect(sendAddressFor("stepped-clock.example")).toBe("198.51.100.20");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  test("literal addresses skip DNS", async () => {
    const lookup = jest.spyOn(dns, "lookup");
    const socket = okSocket();
    await udpSendAsync(socket, Buffer.from("a"), "203.0.113.4", 4446);
    expect(lookup).not.toHaveBeenCalled();
    expect(socket.send.mock.calls[0][2]).toBe("203.0.113.4");
  });
});
