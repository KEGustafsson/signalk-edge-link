"use strict";

/**
 * The link diagnosis on real sockets.
 *
 * Each case is a pair of complete connections with one thing wrong, judged by
 * what GET /connections reports for both ends. The rules have unit tests; these
 * show that the pipelines feed them what really happens. An earlier version of
 * the rules passed its unit tests and still called a link that refused every
 * packet "waiting", because the refusals reached it in a form no test had.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createConnection } = require("../../lib/app/connection");
const { buildLinkHealth } = require("../../lib/routes/link-health");

const KEY = "Fl33tSm0keK3y-7hQ2mZ7vR4pW8nL1cY";
const OTHER_KEY = "Xl33tSm0keK3y-7hQ2mZ7vR4pW8nL1cY";

jest.setTimeout(60000);

const dirs = [];
const running = [];

function makeApp(hasData) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-link-health-"));
  dirs.push(dir);
  const listeners = new Set();
  const self = "vessels.urn:mrn:imo:mmsi:230000001";
  const app = {
    debug() {},
    error() {},
    getDataDirPath: () => dir,
    getSelfPath: (key) => (key === "mmsi" ? "230000001" : undefined),
    selfId: self.replace("vessels.", ""),
    handleMessage() {},
    reportOutputMessages() {},
    setPluginStatus() {},
    setProviderStatus() {},
    signalk: { retrieve: () => ({}), self },
    subscriptionmanager: {
      subscribe(_command, unsubscribes, _onError, onDelta) {
        listeners.add(onDelta);
        unsubscribes.push(() => listeners.delete(onDelta));
      }
    }
  };
  let value = 0;
  const timer =
    hasData &&
    setInterval(() => {
      for (const onDelta of listeners) {
        onDelta({
          context: "vessels.self",
          updates: [
            {
              $source: "gps",
              timestamp: new Date().toISOString(),
              values: [{ path: "navigation.speedOverGround", value: value++ }]
            }
          ]
        });
      }
    }, 200);
  return { app, stop: () => clearInterval(timer) };
}

async function start(name, options, hasData = true) {
  const { app, stop } = makeApp(hasData);
  const connection = createConnection(app, { name, ...options }, name, "edge-link", () => {});
  running.push(() => {
    stop();
    connection.stop();
  });
  await connection.start();
  return connection;
}

/** The connection's diagnosis, as if it had been up for longer than the start-up grace time. */
function diagnose(connection) {
  const metricsApi = connection.getMetricsApi();
  const { metrics } = metricsApi;
  const { startedAt } = metrics;
  metrics.startedAt -= 60000;
  const health = buildLinkHealth(
    { id: "c", name: "c", state: connection.getState(), metricsApi },
    { packetLoss: metrics.packetLoss }
  );
  metrics.startedAt = startedAt;
  return {
    level: health.level,
    checks: health.checks.map((check) => check.state).join(" "),
    codes: health.findings.map((finding) => finding.code)
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Until the other end has acknowledged data. */
async function acknowledged(connection, timeoutMs = 10000) {
  const { metrics } = connection.getMetricsApi();
  const deadline = Date.now() + timeoutMs;
  while (!metrics.rttSamples) {
    if (Date.now() > deadline) {
      throw new Error(`no data was acknowledged within ${timeoutMs} ms`);
    }
    await sleep(50);
  }
}

async function eventually(connection, expected, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = diagnose(connection);
    if (last.level === expected.level && last.codes[0] === expected.codes[0]) {
      break;
    }
    await sleep(200);
  } while (Date.now() < deadline);
  expect(last).toEqual(expected);
}

afterAll(async () => {
  running.forEach((stop) => stop());
  await sleep(200);
  dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

const server = (udpPort, over = {}) => ({
  serverType: "server",
  udpPort,
  secretKey: KEY,
  protocolVersion: 3,
  ...over
});
const client = (udpPort, over = {}) => ({
  serverType: "client",
  udpAddress: "127.0.0.1",
  udpPort,
  secretKey: KEY,
  protocolVersion: 3,
  ...over
});
const basic = { protocolVersion: 1 };
const basicClient = { ...basic, testAddress: "127.0.0.1", testPort: 1, helloMessageSender: 10 };

const OK = { level: "ok", checks: "pass pass pass", codes: [] };
const down = (code, checks) => ({ level: "down", checks, codes: [code] });

// Concurrent: most of these wait out the client's ten seconds of ACK silence.
describe("both ends name the fault", () => {
  const cases = [
    ["nothing wrong", {}, {}, OK, OK],
    [
      "the client sends without epoch binding",
      { epochBoundAuth: true },
      {},
      down("security-mismatch", "pass pass fail"),
      down("data-unacknowledged", "pass pass fail")
    ],
    [
      "the client binds to the epoch, the server does not",
      {},
      { epochBoundAuth: true },
      OK,
      down("reply-unreadable", "pass fail waiting")
    ],
    [
      "only the client authenticates headers",
      { authenticatedHeaders: false },
      {},
      down("security-mismatch", "pass pass fail"),
      down("data-unacknowledged", "pass pass fail")
    ],
    [
      "only the server authenticates headers",
      {},
      { authenticatedHeaders: false },
      down("security-mismatch", "pass pass fail"),
      down("data-unacknowledged", "pass pass fail")
    ],
    [
      "different keys",
      { secretKey: OTHER_KEY },
      {},
      { level: "attention", checks: "pass fail waiting", codes: ["wrong-key"] },
      down("no-reply", "pass fail waiting")
    ],
    [
      "a Basic client and an Advanced server",
      {},
      basicClient,
      down("mode-mismatch", "pass fail waiting"),
      { level: "ok", checks: "pass unknown pass", codes: ["unconfirmed"] }
    ],
    [
      "an Advanced client and a Basic server",
      basic,
      {},
      down("mode-mismatch", "pass fail waiting"),
      down("no-reply", "pass fail waiting")
    ]
  ];

  test("in every combination", async () => {
    await Promise.all(
      cases.map(async ([, serverOver, clientOver, serverHealth, clientHealth], i) => {
        const receiving = await start(`server-${i}`, server(25300 + i, serverOver));
        const sending = await start(`client-${i}`, client(25300 + i, clientOver));
        await Promise.all([eventually(receiving, serverHealth), eventually(sending, clientHealth)]);
      })
    );
  });
});

test("a server that stops is reported, also when the queue is drained by force", async () => {
  const reliability = { forceDrainAfterAckIdle: true, forceDrainAfterMs: 2000 };
  const receiving = await start("server", server(25320));
  const plain = await start("client-a", client(25320));
  const drained = await start("client-b", client(25320, { reliability }));
  await Promise.all([eventually(plain, OK), eventually(drained, OK)]);
  // A server that stops between the handshake and its first acknowledgement
  // looks like one that refuses the data.
  await Promise.all([acknowledged(plain), acknowledged(drained)]);

  receiving.stop();
  const lost = down("contact-lost", "pass fail waiting");
  await Promise.all([eventually(plain, lost), eventually(drained, lost)]);
});

test("a server address that does not exist is named, in both modes", async () => {
  const nowhere = { udpAddress: "shore.invalid" };
  const cannotSend = down("cannot-send", "pass fail waiting");
  const advanced = await start("advanced", client(25321, nowhere));
  const old = await start("basic", client(25321, { ...basicClient, ...nowhere }));
  await Promise.all([eventually(advanced, cannotSend), eventually(old, cannotSend)]);
});

test("a vessel with its instruments off stays in contact in Basic mode", async () => {
  const receiving = await start("server", server(25322, basic));
  await start("client", client(25322, basicClient), false);
  await eventually(receiving, {
    level: "idle",
    checks: "pass pass waiting",
    codes: ["data-stale"]
  });
});

test("a bonded client names the link that is down", async () => {
  await start("server", server(25323));
  const link = (port) => ({ address: "127.0.0.1", port });
  const bonded = await start(
    "client",
    client(25323, {
      bonding: { enabled: true, mode: "main-backup", primary: link(25323), backup: link(25399) }
    })
  );
  await eventually(bonded, { level: "attention", checks: "pass pass pass", codes: ["one-link"] });
});
