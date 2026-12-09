"use strict";

/**
 * Tests for array schema backward compatibility and the plugin coordinator.
 *
 * Verifies:
 * - slugify produces correct identifiers
 * - Legacy flat config is wrapped into connections[0] correctly
 * - Array config with multiple connections parses correctly
 * - Duplicate server port detection works
 * - Instance ID collision disambiguation works
 */

jest.mock(
  "ping-monitor",
  () =>
    jest.fn().mockImplementation(() => ({
      on: jest.fn(),
      stop: jest.fn()
    })),
  { virtual: true }
);

const { slugify } = require("../lib/app/connection");

// ── slugify ───────────────────────────────────────────────────────────────

describe("slugify (re-tested from schema perspective)", () => {
  const cases = [
    ["Shore Server", "shore-server"],
    ["sat-client", "sat-client"],
    ["My Connection #1", "my-connection-1"],
    ["  Spaces  ", "spaces"],
    ["LTE/4G Link", "lte-4g-link"],
    ["server", "server"],
    ["CLIENT", "client"]
  ];

  test.each(cases)("slugify(%s) === %s", (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });
});

// ── Instance ID collision disambiguation ──────────────────────────────────

describe("generateInstanceId collision disambiguation", () => {
  // Replicate the logic from index.js so we can unit-test it without
  // importing the full plugin.
  function generateInstanceId(name, usedIds) {
    const base = slugify(name || "connection");
    if (!usedIds.has(base)) {
      return base;
    }
    let n = 1;
    while (usedIds.has(`${base}-${n}`)) {
      n++;
    }
    return `${base}-${n}`;
  }

  test("first use of a name returns the plain slug", () => {
    const used = new Set();
    expect(generateInstanceId("shore-server", used)).toBe("shore-server");
  });

  test("second use of the same name gets -1 suffix", () => {
    const used = new Set(["shore-server"]);
    expect(generateInstanceId("shore-server", used)).toBe("shore-server-1");
  });

  test("third use increments to -2", () => {
    const used = new Set(["shore-server", "shore-server-1"]);
    expect(generateInstanceId("shore-server", used)).toBe("shore-server-2");
  });

  test("undefined name falls back to 'connection'", () => {
    const used = new Set();
    expect(generateInstanceId(undefined, used)).toBe("connection");
  });
});

// ── Legacy flat config wrapping ───────────────────────────────────────────

describe("legacy flat config detection", () => {
  function parseConnectionList(options) {
    if (Array.isArray(options.connections) && options.connections.length > 0) {
      return options.connections;
    } else if (options.serverType) {
      return [{ ...options, name: options.name || "default" }];
    }
    return null;
  }

  test("flat config with serverType=server is wrapped in array", () => {
    const opts = {
      serverType: "server",
      udpPort: 4446,
      secretKey: "a".repeat(32)
    };
    const list = parseConnectionList(opts);
    expect(list).toHaveLength(1);
    expect(list[0].serverType).toBe("server");
    expect(list[0].name).toBe("default");
  });

  test("flat config with serverType=client is wrapped in array", () => {
    const opts = {
      serverType: "client",
      udpPort: 4446,
      secretKey: "a".repeat(32),
      udpAddress: "192.168.1.1"
    };
    const list = parseConnectionList(opts);
    expect(list).toHaveLength(1);
    expect(list[0].udpAddress).toBe("192.168.1.1");
  });

  test("connections array is returned as-is", () => {
    const opts = {
      connections: [
        { name: "server1", serverType: "server", udpPort: 4446, secretKey: "a".repeat(32) },
        { name: "client1", serverType: "client", udpPort: 4447, secretKey: "b".repeat(32) }
      ]
    };
    const list = parseConnectionList(opts);
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe("server1");
    expect(list[1].name).toBe("client1");
  });

  test("options without serverType or connections returns null", () => {
    const list = parseConnectionList({});
    expect(list).toBeNull();
  });
});

// ── Duplicate port detection ──────────────────────────────────────────────

describe("duplicate server port detection", () => {
  function findDuplicatePorts(connectionList) {
    const serverPorts = connectionList
      .filter((c) => c.serverType === "server" || c.serverType === true)
      .map((c) => c.udpPort);
    return serverPorts.filter((p, i) => serverPorts.indexOf(p) !== i);
  }

  test("no duplicates when ports are unique", () => {
    const conns = [
      { serverType: "server", udpPort: 4446 },
      { serverType: "server", udpPort: 4447 }
    ];
    expect(findDuplicatePorts(conns)).toHaveLength(0);
  });

  test("detects duplicate server ports", () => {
    const conns = [
      { serverType: "server", udpPort: 4446 },
      { serverType: "server", udpPort: 4446 }
    ];
    expect(findDuplicatePorts(conns)).toContain(4446);
  });

  test("clients on same port as server are not flagged", () => {
    const conns = [
      { serverType: "server", udpPort: 4446 },
      { serverType: "client", udpPort: 4446 }
    ];
    expect(findDuplicatePorts(conns)).toHaveLength(0);
  });

  test("serverType=true is treated as server for port check", () => {
    const conns = [
      { serverType: true, udpPort: 4446 },
      { serverType: true, udpPort: 4446 }
    ];
    expect(findDuplicatePorts(conns)).toContain(4446);
  });
});

/**
 * A reliability setting must be offered only on the side that reads it.
 *
 * `maxNakRounds` is receiver-side: the server's sequence tracker consumes it,
 * and `validateConnectionConfig` accepts it only in server mode. It was
 * nonetheless listed in the client reliability schema, so the UI offered it on
 * a client connection where it would save successfully and change nothing —
 * the operator's only feedback being that the link behaved exactly as before.
 */
describe("reliability settings are offered on the side that reads them", () => {
  const {
    clientReliabilityProperty,
    serverReliabilityProperty,
    buildWebappConnectionSchema
  } = require("../lib/shared/connection-schema");

  test("maxNakRounds is a server reliability setting", () => {
    expect(Object.keys(serverReliabilityProperty.properties)).toContain("maxNakRounds");
  });

  test("maxNakRounds is not offered on client connections", () => {
    expect(Object.keys(clientReliabilityProperty.properties)).not.toContain("maxNakRounds");
  });

  test("the webapp client-mode schema does not expose it either", () => {
    // The property tables above feed the generated form; assert the form the
    // operator actually sees, not only the fragment it is built from.
    const clientReliability = buildWebappConnectionSchema(true, 3)?.properties?.reliability;
    expect(clientReliability?.properties).toBeDefined();
    expect(Object.keys(clientReliability.properties)).not.toContain("maxNakRounds");

    // And still present where it is read, so the move did not simply hide it.
    const serverReliability = buildWebappConnectionSchema(false, 3)?.properties?.reliability;
    expect(Object.keys(serverReliability.properties)).toContain("maxNakRounds");
  });
});

// validateConnectionConfig requires integer ports and a complete bonding link,
// so the form must reject 4446.5 and an incomplete link before the save does.
describe("port fields and bonding links match the validator", () => {
  const { buildWebappConnectionSchema } = require("../lib/shared/connection-schema");

  test("udpPort, testPort and bonding link ports are integers", () => {
    const v1 = buildWebappConnectionSchema(true, 1).properties;
    const v3 = buildWebappConnectionSchema(true, 3).properties;
    expect(v3.udpPort.type).toBe("integer");
    expect(v1.testPort.type).toBe("integer");
    expect(v3.bonding.properties.primary.properties.port.type).toBe("integer");
    expect(v3.bonding.properties.backup.properties.port.type).toBe("integer");
  });

  test("bonding links need address and port only when bonding is enabled", () => {
    // The validator the configuration panel uses.
    const validator = require("@rjsf/validator-ajv8").default;
    const bonding = buildWebappConnectionSchema(true, 3).properties.bonding;
    const validate = (data) => validator.isValid(bonding, data, bonding);
    const incomplete = { primary: { port: 5000 }, backup: { address: "10.0.0.2" } };

    expect(validate({ enabled: false, ...incomplete })).toBe(true);
    expect(validate(incomplete)).toBe(true);
    expect(validate({ enabled: true, ...incomplete })).toBe(false);
    const blank = { primary: { address: " ", port: 5000 }, backup: { address: "\t", port: 5001 } };
    expect(validate(blank)).toBe(true);
    expect(validate({ enabled: true, ...blank })).toBe(false);
    expect(
      validate({
        enabled: true,
        primary: { address: "10.0.0.1", port: 5000 },
        backup: { address: "10.0.0.2", port: 5001 }
      })
    ).toBe(true);
  });

  test("the plugin schema requires complete bonding links only on reliable connections", () => {
    const validator = require("@rjsf/validator-ajv8").default;
    const { buildConnectionItemSchema } = require("../lib/shared/connection-schema");
    const { validateConnectionConfig } = require("../lib/connection-config");
    const item = buildConnectionItemSchema();
    const connection = (protocolVersion) => ({
      name: "boat",
      serverType: "client",
      udpPort: 4446,
      udpAddress: "10.0.0.9",
      secretKey: "0123456789abcdef0123456789abcdef",
      protocolVersion,
      ...(protocolVersion === 1 ? { testAddress: "127.0.0.1", testPort: 80 } : {}),
      bonding: { enabled: true, primary: { interface: "10.0.0.5" } }
    });

    // v1 ignores bonding, so both the validator and the schema accept it.
    expect(validateConnectionConfig(connection(1))).toBeNull();
    expect(validator.isValid(item, connection(1), item)).toBe(true);
    expect(validateConnectionConfig(connection(3))).not.toBeNull();
    expect(validator.isValid(item, connection(3), item)).toBe(false);

    const blank = (protocolVersion) => ({
      ...connection(protocolVersion),
      bonding: {
        enabled: true,
        primary: { address: " ", port: 5000 },
        backup: { address: "10.0.0.2", port: 5001 }
      }
    });
    expect(validateConnectionConfig(blank(1))).toBeNull();
    expect(validator.isValid(item, blank(1), item)).toBe(true);
    expect(validateConnectionConfig(blank(3))).not.toBeNull();
    expect(validator.isValid(item, blank(3), item)).toBe(false);
  });
});
