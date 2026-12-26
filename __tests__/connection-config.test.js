/* eslint-disable no-undef */
const {
  validateConnectionConfig,
  sanitizeConnectionConfig,
  normalizeServerType
} = require("../src/connection-config");

/**
 * Minimal valid client config for building test cases.
 */
function makeValidClient(overrides = {}) {
  const merged = {
    serverType: "client",
    udpPort: 4567,
    udpAddress: "192.168.1.1",
    secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#",
    protocolVersion: 2,
    ...overrides
  };
  // v1 clients require testAddress/testPort; reliable v3 clients reject them.
  // Default to v2, but inject the v1 fields automatically if the test
  // explicitly downgrades to protocolVersion 1.
  if ((merged.protocolVersion ?? 1) < 2) {
    if (merged.testAddress === undefined) {
      merged.testAddress = "192.168.1.1";
    }
    if (merged.testPort === undefined) {
      merged.testPort = 80;
    }
  }
  return merged;
}

function makeValidServer(overrides = {}) {
  return {
    serverType: "server",
    udpPort: 4567,
    secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#",
    protocolVersion: 2,
    ...overrides
  };
}

describe("validateConnectionConfig", () => {
  describe("bonding primary != backup validation", () => {
    test("rejects bonding with identical primary and backup address:port", () => {
      const config = makeValidClient({
        bonding: {
          enabled: true,
          mode: "main-backup",
          primary: { address: "10.0.0.1", port: 5000 },
          backup: { address: "10.0.0.1", port: 5000 }
        }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/primary and backup links must use different/);
    });

    test("rejects bonding without a backup when udpPort is 65535", () => {
      const error = validateConnectionConfig(
        makeValidClient({ udpPort: 65535, bonding: { enabled: true, mode: "main-backup" } })
      );
      expect(error).toMatch(/bonding\.backup\.address and bonding\.backup\.port are required/);
    });

    test("rejects an incomplete backup when udpPort is 65535", () => {
      for (const backup of [{}, { address: "10.0.0.2" }, { port: 5000 }]) {
        const error = validateConnectionConfig(
          makeValidClient({
            udpPort: 65535,
            bonding: { enabled: true, mode: "main-backup", backup }
          })
        );
        expect(error).toMatch(/bonding\.backup\.address and bonding\.backup\.port are required/);
      }
    });

    test("ignores the udpPort 65535 backup rule on a Basic (v1) client", () => {
      const error = validateConnectionConfig(
        makeValidClient({
          protocolVersion: 1,
          udpPort: 65535,
          bonding: { enabled: true, mode: "main-backup", backup: {} }
        })
      );
      expect(error).toBeNull();
    });

    test("accepts bonding with an explicit backup when udpPort is 65535", () => {
      const error = validateConnectionConfig(
        makeValidClient({
          udpPort: 65535,
          bonding: {
            enabled: true,
            mode: "main-backup",
            backup: { address: "10.0.0.2", port: 5000 }
          }
        })
      );
      expect(error).toBeNull();
    });

    test("accepts bonding with different addresses", () => {
      const config = makeValidClient({
        bonding: {
          enabled: true,
          mode: "main-backup",
          primary: { address: "10.0.0.1", port: 5000 },
          backup: { address: "10.0.0.2", port: 5000 }
        }
      });
      const error = validateConnectionConfig(config);
      expect(error).toBeNull();
    });

    test("accepts bonding with different ports", () => {
      const config = makeValidClient({
        bonding: {
          enabled: true,
          mode: "main-backup",
          primary: { address: "10.0.0.1", port: 5000 },
          backup: { address: "10.0.0.1", port: 5001 }
        }
      });
      const error = validateConnectionConfig(config);
      expect(error).toBeNull();
    });

    test("rejects an enabled bonding link object missing address or port", () => {
      // A given link replaces the udpAddress/udpPort fallback whole, so a
      // missing port sent every batch to port undefined (ERR_SOCKET_BAD_PORT).
      for (const linkKey of ["primary", "backup"]) {
        for (const link of [
          {},
          { address: "10.0.0.2" },
          { port: 5000 },
          { address: " ", port: 5000 }
        ]) {
          const error = validateConnectionConfig(
            makeValidClient({ bonding: { enabled: true, mode: "main-backup", [linkKey]: link } })
          );
          expect(error).toBe(
            `bonding.${linkKey}.address and bonding.${linkKey}.port are required when bonding is enabled`
          );
        }
      }
    });

    test("accepts an incomplete link object while bonding is disabled or on v1", () => {
      expect(
        validateConnectionConfig(
          makeValidClient({ bonding: { enabled: false, primary: { port: 5000 } } })
        )
      ).toBeNull();
      expect(
        validateConnectionConfig(
          makeValidClient({
            protocolVersion: 1,
            bonding: { enabled: true, primary: { interface: "10.0.0.5" } }
          })
        )
      ).toBeNull();
    });

    test("accepts a complete link object without an interface", () => {
      expect(
        validateConnectionConfig(
          makeValidClient({
            bonding: { enabled: true, backup: { address: "10.0.0.2", port: 5001 } }
          })
        )
      ).toBeNull();
    });

    test("accepts bonding when only primary is specified", () => {
      const config = makeValidClient({
        bonding: {
          enabled: true,
          mode: "main-backup",
          primary: { address: "10.0.0.1", port: 5000 }
        }
      });
      const error = validateConnectionConfig(config);
      expect(error).toBeNull();
    });
  });

  describe("basic validation", () => {
    test("returns null for valid client config", () => {
      expect(validateConnectionConfig(makeValidClient())).toBeNull();
    });

    test("rejects non-object input", () => {
      expect(validateConnectionConfig(null)).not.toBeNull();
      expect(validateConnectionConfig("string")).not.toBeNull();
    });

    test("rejects invalid port", () => {
      const error = validateConnectionConfig(makeValidClient({ udpPort: 100 }));
      expect(error).toMatch(/udpPort/);
    });

    test("rejects invalid protocol version", () => {
      const error = validateConnectionConfig(makeValidClient({ protocolVersion: 4 }));
      expect(error).toMatch(/protocolVersion/);
    });

    test("accepts brotliQuality within 0..11", () => {
      for (const q of [0, 1, 6, 11]) {
        expect(validateConnectionConfig(makeValidClient({ brotliQuality: q }))).toBeNull();
      }
    });

    test("rejects brotliQuality outside 0..11 or non-integer", () => {
      for (const q of [-1, 12, 6.5, "high"]) {
        const error = validateConnectionConfig(makeValidClient({ brotliQuality: q }));
        expect(error).toMatch(/brotliQuality/);
      }
    });

    test("accepts valid pathPrecision objects", () => {
      expect(
        validateConnectionConfig(
          makeValidClient({
            pathPrecision: {
              "navigation.speedOverGround": 2,
              "navigation.position.latitude": 5,
              "environment.outside.pressure": 0
            }
          })
        )
      ).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ pathPrecision: {} }))).toBeNull();
    });

    test("rejects pathPrecision with non-integer or out-of-range values", () => {
      const cases = [
        { p: { foo: -1 }, match: /pathPrecision/ },
        { p: { foo: 16 }, match: /pathPrecision/ },
        { p: { foo: 1.5 }, match: /pathPrecision/ },
        { p: { foo: "two" }, match: /pathPrecision/ }
      ];
      for (const { p, match } of cases) {
        const error = validateConnectionConfig(makeValidClient({ pathPrecision: p }));
        expect(error).toMatch(match);
      }
    });

    test("rejects pathPrecision that is not an object", () => {
      for (const bad of ["string", 1, true, ["array"]]) {
        const error = validateConnectionConfig(makeValidClient({ pathPrecision: bad }));
        expect(error).toMatch(/pathPrecision/);
      }
    });

    test("accepts valid pathThrottle objects", () => {
      expect(
        validateConnectionConfig(
          makeValidClient({
            pathThrottle: {
              "propulsion.main.revolutions": { minIntervalMs: 500 },
              "electrical.batteries.house.voltage": { minIntervalMs: 5000, deadband: 0.05 },
              "navigation.state": { deadband: 0 }
            }
          })
        )
      ).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ pathThrottle: {} }))).toBeNull();
    });

    test("rejects pathThrottle with invalid rule values", () => {
      const cases = [
        { rule: { minIntervalMs: -1 }, match: /minIntervalMs/ },
        { rule: { minIntervalMs: 1.5 }, match: /minIntervalMs/ },
        { rule: { minIntervalMs: "fast" }, match: /minIntervalMs/ },
        { rule: { deadband: -0.1 }, match: /deadband/ },
        { rule: { deadband: "wide" }, match: /deadband/ }
      ];
      for (const { rule, match } of cases) {
        const error = validateConnectionConfig(makeValidClient({ pathThrottle: { p: rule } }));
        expect(error).toMatch(match);
      }
    });

    test("rejects pathThrottle that is not an object map", () => {
      for (const bad of ["string", 1, ["array"]]) {
        const error = validateConnectionConfig(makeValidClient({ pathThrottle: bad }));
        expect(error).toMatch(/pathThrottle/);
      }
    });

    test("validates connectionId after trimming whitespace", () => {
      const paddedId = ` ${"a".repeat(80)} `;
      expect(validateConnectionConfig(makeValidClient({ connectionId: paddedId }))).toBeNull();
    });

    test("rejects blank connectionId", () => {
      const error = validateConnectionConfig(makeValidClient({ connectionId: "   " }));
      expect(error).toMatch(/connectionId/);
    });
  });

  describe("timing bounds (shared-schema parity)", () => {
    test("helloMessageSender within range passes; out-of-range and non-finite fail", () => {
      expect(validateConnectionConfig(makeValidClient({ helloMessageSender: 60 }))).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ helloMessageSender: 10 }))).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ helloMessageSender: 3600 }))).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ helloMessageSender: 9 }))).toMatch(
        /helloMessageSender/
      );
      expect(validateConnectionConfig(makeValidClient({ helloMessageSender: 3601 }))).toMatch(
        /helloMessageSender/
      );
      // Non-integer / non-finite are rejected.
      expect(validateConnectionConfig(makeValidClient({ helloMessageSender: 60.5 }))).toMatch(
        /helloMessageSender/
      );
      expect(
        validateConnectionConfig(makeValidClient({ helloMessageSender: Number.POSITIVE_INFINITY }))
      ).toMatch(/helloMessageSender/);
    });

    test("heartbeatInterval within range passes; out-of-range fails", () => {
      expect(validateConnectionConfig(makeValidClient({ heartbeatInterval: 25000 }))).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ heartbeatInterval: 5000 }))).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ heartbeatInterval: 120000 }))).toBeNull();
      expect(validateConnectionConfig(makeValidClient({ heartbeatInterval: 4999 }))).toMatch(
        /heartbeatInterval/
      );
      expect(validateConnectionConfig(makeValidClient({ heartbeatInterval: 120001 }))).toMatch(
        /heartbeatInterval/
      );
      expect(validateConnectionConfig(makeValidClient({ heartbeatInterval: NaN }))).toMatch(
        /heartbeatInterval/
      );
    });

    test("pingIntervalTime (v1 only) within range passes; out-of-range fails", () => {
      expect(
        validateConnectionConfig(makeValidClient({ protocolVersion: 1, pingIntervalTime: 1 }))
      ).toBeNull();
      expect(
        validateConnectionConfig(makeValidClient({ protocolVersion: 1, pingIntervalTime: 0.1 }))
      ).toBeNull();
      expect(
        validateConnectionConfig(makeValidClient({ protocolVersion: 1, pingIntervalTime: 60 }))
      ).toBeNull();
      expect(
        validateConnectionConfig(makeValidClient({ protocolVersion: 1, pingIntervalTime: 0.05 }))
      ).toMatch(/pingIntervalTime/);
      expect(
        validateConnectionConfig(makeValidClient({ protocolVersion: 1, pingIntervalTime: 61 }))
      ).toMatch(/pingIntervalTime/);
    });
  });

  describe("server mode validation", () => {
    test("valid server config passes", () => {
      expect(validateConnectionConfig(makeValidServer())).toBeNull();
    });

    test("server config with congestionControl errors", () => {
      const config = makeValidServer({ congestionControl: { enabled: true } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/congestionControl.*not supported in server mode/);
    });

    test("server config with bonding errors", () => {
      const config = makeValidServer({ bonding: { enabled: true } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/bonding.*not supported in server mode/);
    });

    test("server config with alertThresholds errors", () => {
      const config = makeValidServer({ alertThresholds: { rtt: { warning: 100 } } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/alertThresholds.*not supported in server mode/);
    });
  });

  describe("reliability config validation", () => {
    test("server reliability with ackInterval out of range errors", () => {
      const config = makeValidServer({ reliability: { ackInterval: 5 } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/ackInterval/);
    });

    test("client reliability with retransmitQueueSize out of range errors", () => {
      const config = makeValidClient({ reliability: { retransmitQueueSize: 50 } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/retransmitQueueSize/);
    });

    test("client reliability with retransmitMinAge > retransmitMaxAge errors", () => {
      const config = makeValidClient({
        reliability: { retransmitMinAge: 20000, retransmitMaxAge: 5000 }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/retransmitMinAge must be <= retransmitMaxAge/);
    });

    test("forceDrainAfterAckIdle as non-boolean errors", () => {
      const config = makeValidClient({
        reliability: { forceDrainAfterAckIdle: "yes" }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/forceDrainAfterAckIdle must be a boolean/);
    });

    test("recoveryBurstEnabled as non-boolean errors", () => {
      const config = makeValidClient({
        reliability: { recoveryBurstEnabled: 1 }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/recoveryBurstEnabled must be a boolean/);
    });
  });

  describe("congestion control validation", () => {
    test("congestionControl as non-object errors", () => {
      const config = makeValidClient({ congestionControl: "fast" });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/congestionControl must be an object/);
    });

    test("targetRTT out of range errors", () => {
      const config = makeValidClient({ congestionControl: { targetRTT: 5000 } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/targetRTT/);
    });

    test("maxDeltaTimer out of range errors", () => {
      const config = makeValidClient({
        congestionControl: { maxDeltaTimer: 50000 }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/maxDeltaTimer/);
    });

    test("congestionControl.enabled as non-boolean errors", () => {
      const config = makeValidClient({ congestionControl: { enabled: "true" } });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/congestionControl\.enabled must be a boolean/);
    });
  });

  describe("alert thresholds validation", () => {
    test("unknown metric name errors", () => {
      const config = makeValidClient({
        alertThresholds: { bandwidth: { warning: 100 } }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/unknown metric 'bandwidth'/);
    });

    test("ratio metric warning > 1 errors", () => {
      const config = makeValidClient({
        alertThresholds: { packetLoss: { warning: 1.5 } }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/packetLoss\.warning must be between 0 and 1/);
    });

    test("absolute metric warning <= 0 errors", () => {
      const config = makeValidClient({
        alertThresholds: { rtt: { warning: 0 } }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/rtt\.warning must be > 0/);
    });

    test("warning > critical errors", () => {
      const config = makeValidClient({
        alertThresholds: { rtt: { warning: 500, critical: 100 } }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/warning must be <= critical/);
    });
  });

  describe("bonding failover thresholds", () => {
    test("failover as non-object errors", () => {
      const config = makeValidClient({
        bonding: { enabled: true, mode: "main-backup", failover: "auto" }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/bonding\.failover must be an object/);
    });

    test("rttThreshold out of range errors", () => {
      const config = makeValidClient({
        bonding: {
          enabled: true,
          mode: "main-backup",
          failover: { rttThreshold: 50 }
        }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/rttThreshold/);
    });

    test("lossThreshold out of range errors", () => {
      const config = makeValidClient({
        bonding: {
          enabled: true,
          mode: "main-backup",
          failover: { lossThreshold: 0.9 }
        }
      });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/lossThreshold/);
    });
  });

  describe("client mode requirements", () => {
    test("missing udpAddress errors", () => {
      const config = makeValidClient({ udpAddress: undefined });
      delete config.udpAddress;
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/udpAddress is required/);
    });

    test("missing testAddress errors for v1 clients", () => {
      const config = makeValidClient({ protocolVersion: 1, testAddress: undefined });
      delete config.testAddress;
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/testAddress is required/);
    });

    test("missing testAddress is allowed for reliable v3 clients", () => {
      const v2Config = makeValidClient({ protocolVersion: 2, testAddress: undefined });
      delete v2Config.testAddress;
      delete v2Config.testPort;
      expect(validateConnectionConfig(v2Config)).toBeNull();

      const v3Config = makeValidClient({ protocolVersion: 3, testAddress: undefined });
      delete v3Config.testAddress;
      delete v3Config.testPort;
      expect(validateConnectionConfig(v3Config)).toBeNull();
    });

    test("invalid testPort errors on v1 client", () => {
      const config = makeValidClient({ protocolVersion: 1, testPort: -1 });
      const error = validateConnectionConfig(config);
      expect(error).not.toBeNull();
      expect(error).toMatch(/testPort/);
    });

    test("reliable v3 client rejects testAddress/testPort/pingIntervalTime", () => {
      const cfg = makeValidClient({ protocolVersion: 2, testAddress: "10.0.0.1" });
      expect(validateConnectionConfig(cfg)).toMatch(/testAddress is only supported on v1/);
      const cfg2 = makeValidClient({ protocolVersion: 3, testPort: 80 });
      expect(validateConnectionConfig(cfg2)).toMatch(/testPort is only supported on v1/);
      const cfg3 = makeValidClient({ protocolVersion: 2, pingIntervalTime: 1 });
      expect(validateConnectionConfig(cfg3)).toMatch(/pingIntervalTime is only supported on v1/);
    });
  });
});

describe("sanitizeConnectionConfig", () => {
  test("null input returns empty object", () => {
    expect(sanitizeConnectionConfig(null)).toEqual({});
  });

  test("coerces stored protocolVersion 2 to 3 (v2 removed; config back-compat)", () => {
    const result = sanitizeConnectionConfig({
      serverType: "client",
      udpAddress: "192.168.1.1",
      udpPort: 4567,
      secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#",
      protocolVersion: 2
    });
    expect(result.protocolVersion).toBe(3);
  });

  test("leaves protocolVersion 1 and 3 unchanged", () => {
    const base = {
      serverType: "client",
      udpAddress: "192.168.1.1",
      udpPort: 4567,
      secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#"
    };
    expect(sanitizeConnectionConfig({ ...base, protocolVersion: 1 }).protocolVersion).toBe(1);
    expect(sanitizeConnectionConfig({ ...base, protocolVersion: 3 }).protocolVersion).toBe(3);
  });

  test("server mode removes client-only fields", () => {
    const config = {
      serverType: "server",
      udpPort: 4567,
      secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#",
      udpAddress: "192.168.1.1",
      testAddress: "192.168.1.1",
      testPort: 80,
      congestionControl: { enabled: true },
      bonding: { enabled: true },
      alertThresholds: { rtt: { warning: 100 } }
    };
    const result = sanitizeConnectionConfig(config);
    expect(result.udpAddress).toBeUndefined();
    expect(result.testAddress).toBeUndefined();
    expect(result.testPort).toBeUndefined();
    expect(result.congestionControl).toBeUndefined();
    expect(result.bonding).toBeUndefined();
    expect(result.alertThresholds).toBeUndefined();
    expect(result.serverType).toBe("server");
  });

  test("serverType: true normalizes to 'server'", () => {
    const config = {
      serverType: true,
      udpPort: 4567,
      secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#"
    };
    const result = sanitizeConnectionConfig(config);
    expect(result.serverType).toBe("server");
  });

  test("serverType: false normalizes to 'client'", () => {
    const config = {
      serverType: false,
      udpPort: 4567,
      secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#"
    };
    const result = sanitizeConnectionConfig(config);
    expect(result.serverType).toBe("client");
  });

  test("preserves valid keys in client mode", () => {
    const config = makeValidClient({
      useMsgpack: true,
      reliability: { retransmitQueueSize: 500 }
    });
    const result = sanitizeConnectionConfig(config);
    expect(result.serverType).toBe("client");
    expect(result.udpPort).toBe(4567);
    expect(result.udpAddress).toBe("192.168.1.1");
    expect(result.useMsgpack).toBe(true);
    expect(result.reliability).toEqual({ retransmitQueueSize: 500 });
  });

  test("preserves brotliQuality through sanitize", () => {
    const result = sanitizeConnectionConfig(makeValidClient({ brotliQuality: 11 }));
    expect(result.brotliQuality).toBe(11);
  });

  test("preserves pathPrecision through sanitize", () => {
    const result = sanitizeConnectionConfig(
      makeValidClient({
        pathPrecision: { "navigation.speedOverGround": 2 }
      })
    );
    expect(result.pathPrecision).toEqual({ "navigation.speedOverGround": 2 });
  });

  test("preserves pathThrottle through sanitize", () => {
    const result = sanitizeConnectionConfig(
      makeValidClient({
        pathThrottle: { "propulsion.main.revolutions": { minIntervalMs: 500 } }
      })
    );
    expect(result.pathThrottle).toEqual({
      "propulsion.main.revolutions": { minIntervalMs: 500 }
    });
  });

  test("drops per-connection managementApiToken when sanitizing connection config", () => {
    const result = sanitizeConnectionConfig(
      makeValidClient({ managementApiToken: "per-connection-secret" })
    );
    expect(result.managementApiToken).toBeUndefined();
  });

  test("trims connectionId in sanitized config", () => {
    const result = sanitizeConnectionConfig(makeValidClient({ connectionId: " stable-id " }));
    expect(result.connectionId).toBe("stable-id");
  });
});

// Also values that were refused then.
test.each([
  [{ authenticatedHeaders: true, epochBoundAuth: true }],
  [{ authenticatedHeaders: false, epochBoundAuth: true }],
  [{ authenticatedHeaders: "no", epochBoundAuth: 1, protocolVersion: 1 }]
])("options of versions before 5.0.0 are dropped: %j", (old) => {
  for (const connection of [makeValidClient(old), makeValidServer(old)]) {
    expect(validateConnectionConfig(connection)).toBeNull();
    const kept = Object.keys(sanitizeConnectionConfig(connection));
    expect(kept).toContain("secretKey");
    expect(kept.filter((key) => key in old && key !== "protocolVersion")).toEqual([]);
  }
});

describe("skipOwnData validation", () => {
  test("accepts skipOwnData on a client connection", () => {
    expect(validateConnectionConfig(makeValidClient({ skipOwnData: true }))).toBeNull();
    expect(validateConnectionConfig(makeValidClient({ skipOwnData: false }))).toBeNull();
  });

  test("rejects skipOwnData on a server connection", () => {
    const err = validateConnectionConfig(makeValidServer({ skipOwnData: true }));
    expect(err).toMatch(/skipOwnData is not supported in server mode/);
  });

  test("rejects non-boolean skipOwnData", () => {
    const err = validateConnectionConfig(makeValidClient({ skipOwnData: "yes" }));
    expect(err).toMatch(/skipOwnData must be a boolean/);
  });

  test("sanitizeConnectionConfig drops skipOwnData on server connections", () => {
    const sanitized = sanitizeConnectionConfig(makeValidServer({ skipOwnData: true }));
    expect(sanitized.skipOwnData).toBeUndefined();
  });

  test("sanitizeConnectionConfig preserves skipOwnData on client connections", () => {
    const sanitized = sanitizeConnectionConfig(makeValidClient({ skipOwnData: true }));
    expect(sanitized.skipOwnData).toBe(true);
  });
});

describe("requestFullStatusOnRestart sanitization", () => {
  test("sanitizeConnectionConfig preserves requestFullStatusOnRestart on server connections", () => {
    const sanitized = sanitizeConnectionConfig(
      makeValidServer({ requestFullStatusOnRestart: true })
    );
    expect(sanitized.requestFullStatusOnRestart).toBe(true);
  });
});

describe("normalizeServerType", () => {
  test("true returns 'server'", () => {
    expect(normalizeServerType(true)).toBe("server");
  });

  test("false returns 'client'", () => {
    expect(normalizeServerType(false)).toBe("client");
  });

  test("'server' passes through", () => {
    expect(normalizeServerType("server")).toBe("server");
  });
});

// Phase 6 — protocolVersion string aliases
describe("protocolVersion string aliases", () => {
  const base = {
    serverType: "client",
    udpPort: 4567,
    udpAddress: "192.168.1.1",
    secretKey: "aB3$dEf7gH9!jKlMnO1pQrStUvWxYz0#"
  };

  describe("validateConnectionConfig", () => {
    // "basic" resolves to v1 which requires testAddress/testPort on client mode
    const v1Extras = { testAddress: "192.168.1.1", testPort: 80 };

    test('"basic" is accepted', () => {
      expect(
        validateConnectionConfig({ ...base, ...v1Extras, protocolVersion: "basic" })
      ).toBeNull();
    });

    test('"advanced" is accepted', () => {
      expect(validateConnectionConfig({ ...base, protocolVersion: "advanced" })).toBeNull();
    });

    test("unknown string is rejected", () => {
      const err = validateConnectionConfig({ ...base, protocolVersion: "v3" });
      expect(err).toMatch(/protocolVersion must be/);
    });

    test('"basic" blocks useValueDedup (v1 feature)', () => {
      const err = validateConnectionConfig({
        ...base,
        ...v1Extras,
        protocolVersion: "basic",
        useValueDedup: true
      });
      expect(err).toMatch(/useValueDedup is only supported on reliable protocolVersion 3/);
    });

    test('"advanced" allows useValueDedup', () => {
      expect(
        validateConnectionConfig({ ...base, protocolVersion: "advanced", useValueDedup: true })
      ).toBeNull();
    });
  });

  describe("sanitizeConnectionConfig", () => {
    test('"basic" is coerced to 1', () => {
      const out = sanitizeConnectionConfig({ ...base, protocolVersion: "basic" });
      expect(out.protocolVersion).toBe(1);
    });

    test('"advanced" is coerced to 3', () => {
      const out = sanitizeConnectionConfig({ ...base, protocolVersion: "advanced" });
      expect(out.protocolVersion).toBe(3);
    });

    test("numeric 2 is still coerced to 3", () => {
      const out = sanitizeConnectionConfig({ ...base, protocolVersion: 2 });
      expect(out.protocolVersion).toBe(3);
    });

    test("numeric 1 is preserved", () => {
      const out = sanitizeConnectionConfig({ ...base, protocolVersion: 1 });
      expect(out.protocolVersion).toBe(1);
    });

    test("numeric 3 is preserved", () => {
      const out = sanitizeConnectionConfig({ ...base, protocolVersion: 3 });
      expect(out.protocolVersion).toBe(3);
    });
  });
});
