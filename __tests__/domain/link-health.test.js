"use strict";

const { assessLinkHealth } = require("../../lib/domain/health/link-health");
const { describeDuration } = require("../../lib/domain/health/common");
const { CONTACT_LOST_MS } = require("../../lib/shared/link-health");
const {
  DATA_STALE_MS,
  STARTUP_GRACE_MS,
  UNUSABLE_PACKETS_MIN
} = require("../../lib/domain/health/snapshot");

const MINUTE = 60_000;

const healthySender = {
  role: "sender",
  reliable: true,
  uptimeMs: 10 * MINUTE,
  port: 4446,
  address: "shore.example.com",
  fault: null,
  linkState: "connected",
  lastAckAgeMs: 200,
  peerAgeMs: null,
  packetsReceived: 0,
  dataAgeMs: 1000,
  packetLoss: 0,
  recentErrors: [],
  rejectedReplies: 0,
  unreadableReplies: 0,
  rateLimitedPackets: 0,
  droppedUpdates: 0
};
const healthyReceiver = {
  ...healthySender,
  role: "receiver",
  address: undefined,
  linkState: undefined,
  lastAckAgeMs: undefined,
  peerAgeMs: 1000,
  packetsReceived: 500
};

const sender = (over = {}) => assessLinkHealth({ ...healthySender, ...over });
const receiver = (over = {}) => assessLinkHealth({ ...healthyReceiver, ...over });
const codes = (health) => health.findings.map((f) => f.code);
const states = (health) => health.checks.map((c) => c.state).join(" ");
const errors = (count, category, message) =>
  Array.from({ length: count }, () => ({ category, message }));

describe("a working link", () => {
  test("a sender whose data is acknowledged is ok with nothing to report", () => {
    const health = sender();
    expect(health.level).toBe("ok");
    expect(health.headline).toBe("Sending data");
    expect(health.findings).toEqual([]);
    expect(states(health)).toBe("pass pass pass");
  });

  test("a receiver with fresh data is ok", () => {
    const health = receiver();
    expect(health.level).toBe("ok");
    expect(health.headline).toBe("Receiving data");
    expect(states(health)).toBe("pass pass pass");
  });

  test("a Basic sender works but says that it cannot confirm delivery", () => {
    const health = sender({ reliable: false, linkState: undefined });
    expect(health.level).toBe("ok");
    expect(health.headline).toBe("Sending data, delivery not confirmed");
    expect(states(health)).toBe("pass unknown pass");
    expect(codes(health)).toEqual(["unconfirmed"]);
  });

  test("lifetime counters are shown but do not change the level", () => {
    const health = sender({ droppedUpdates: 12000 });
    expect(health.level).toBe("ok");
    expect(health.findings[0]).toMatchObject({
      code: "updates-dropped",
      severity: "info",
      title: "12,000 updates were skipped since the start"
    });
  });
});

describe("a connection that does not run", () => {
  test("the fault stops every later check and is quoted", () => {
    const health = receiver({ fault: "Failed to start – port 4446 already in use" });
    expect(health.level).toBe("down");
    expect(states(health)).toBe("fail waiting waiting");
    expect(health.findings[0].detail).toBe("Failed to start – port 4446 already in use");
    expect(health.findings[0].steps[0]).toContain("already uses UDP port 4446");
  });
});

describe("a sender without an answer", () => {
  const unanswered = { linkState: "unanswered", lastAckAgeMs: undefined };

  test("is connecting during the start-up grace time, then down", () => {
    const starting = sender({ ...unanswered, uptimeMs: STARTUP_GRACE_MS - 1 });
    expect(starting.level).toBe("idle");
    expect(codes(starting)).toEqual(["connecting"]);

    const health = sender({ ...unanswered, uptimeMs: STARTUP_GRACE_MS });
    expect(health.level).toBe("down");
    expect(states(health)).toBe("pass fail waiting");
    expect(codes(health)).toEqual(["no-reply"]);
    expect(health.findings[0].detail).toContain("shore.example.com, UDP port 4446");
  });

  test("names replies from another address and replies it cannot verify", () => {
    expect(codes(sender({ ...unanswered, rejectedReplies: 4 }))).toEqual(["reply-address"]);
    expect(codes(sender({ ...unanswered, unreadableReplies: 4 }))).toEqual(["reply-unreadable"]);
  });

  test("the same counters say nothing once the link is connected", () => {
    expect(codes(sender({ rejectedReplies: 4, unreadableReplies: 4 }))).toEqual([]);
  });

  test("a server that answered before is reported as lost, with the time", () => {
    const health = sender({ linkState: "silent", lastAckAgeMs: 3 * MINUTE });
    expect(health.level).toBe("down");
    expect(codes(health)).toEqual(["contact-lost"]);
    expect(health.findings[0].detail).toBe("The last answer came 3 minutes ago.");
  });

  test("hides data findings, which mean nothing without contact", () => {
    expect(codes(sender({ ...unanswered, dataAgeMs: null, packetLoss: 1 }))).toEqual(["no-reply"]);
  });
});

describe("a sender in contact", () => {
  test("no data at all needs attention after the grace time", () => {
    expect(codes(sender({ dataAgeMs: null, uptimeMs: STARTUP_GRACE_MS - 1 }))).toEqual([
      "collecting"
    ]);
    const health = sender({ dataAgeMs: null });
    expect(health.level).toBe("attention");
    expect(states(health)).toBe("pass pass waiting");
    expect(codes(health)).toEqual(["nothing-to-send"]);
  });

  test("old data is idle, not a fault", () => {
    expect(sender({ dataAgeMs: DATA_STALE_MS - 1 }).level).toBe("ok");
    const health = sender({ dataAgeMs: DATA_STALE_MS });
    expect(health.level).toBe("idle");
    expect(health.findings[0].detail).toContain("2 minutes ago");
  });

  test("the most severe finding gives the headline", () => {
    const health = sender({ linkState: "partial", dataAgeMs: DATA_STALE_MS, packetLoss: 0.25 });
    expect(health.level).toBe("attention");
    expect(codes(health)).toEqual(["one-link", "packet-loss", "data-stale"]);
    expect(health.headline).toBe("Running on one link only");
    expect(states(health)).toBe("pass pass waiting");
    expect(health.findings[1].title).toContain("25%");
  });

  test.each([
    ["declined", ["fleet-off"]],
    ["not-offered", ["fleet-unanswered"]],
    ["active", []],
    [undefined, []]
  ])("fleet state %s", (fleetState, expected) => {
    expect(codes(sender({ fleetState }))).toEqual(expected);
  });
});

describe("a receiver without contact", () => {
  const silent = { peerAgeMs: null, dataAgeMs: null };

  test("that never heard anything waits, and says how to be reached", () => {
    const health = receiver({ ...silent, packetsReceived: 0 });
    expect(health.level).toBe("idle");
    expect(states(health)).toBe("pass waiting waiting");
    expect(codes(health)).toEqual(["never-heard"]);
  });

  test("that heard a sender before reports how long ago", () => {
    const health = receiver({ peerAgeMs: CONTACT_LOST_MS, dataAgeMs: CONTACT_LOST_MS });
    expect(health.level).toBe("attention");
    expect(states(health)).toBe("pass fail waiting");
    expect(codes(health)).toEqual(["contact-lost"]);
    expect(health.findings[0].detail).toBe("It was last heard 2 minutes ago.");
  });

  test("an idle sender that still sends heartbeats is in contact", () => {
    const health = receiver({ peerAgeMs: CONTACT_LOST_MS - 1, dataAgeMs: 60 * MINUTE });
    expect(health.level).toBe("idle");
    expect(states(health)).toBe("pass pass waiting");
    expect(codes(health)).toEqual(["data-stale"]);
  });

  test.each([
    ["encryption", "v2 authentication failed", "wrong-key"],
    [
      "encryption",
      "v2 epoch-bound authentication mismatch (peer configuration)",
      "security-mismatch"
    ],
    ["general", "v2 packet error: Invalid magic bytes", "foreign-traffic"]
  ])("repeated %s errors (%s) explain the silence", (category, message, code) => {
    const health = receiver({
      ...silent,
      packetsReceived: 0,
      recentErrors: errors(UNUSABLE_PACKETS_MIN, category, message)
    });
    expect(health.level).toBe("down");
    expect(states(health)).toBe("pass fail waiting");
    expect(codes(health)).toEqual([code]);
  });

  test("a single stray packet does not", () => {
    const health = receiver({
      ...silent,
      packetsReceived: 0,
      recentErrors: errors(UNUSABLE_PACKETS_MIN - 1, "encryption", "v2 authentication failed")
    });
    expect(codes(health)).toEqual(["never-heard"]);
  });

  test("another sender's wrong key is only noted while data flows", () => {
    const health = receiver({
      recentErrors: errors(5, "encryption", "v2 authentication failed")
    });
    expect(health.level).toBe("ok");
    expect(health.findings).toEqual([
      expect.objectContaining({ code: "wrong-key", severity: "info" })
    ]);
  });
});

test("every finding explains itself", () => {
  const all = [
    receiver({ fault: "x" }),
    sender({ linkState: "unanswered" }),
    sender({ linkState: "silent" }),
    sender({ dataAgeMs: null, packetLoss: 0.5, fleetState: "declined", droppedUpdates: 1 }),
    receiver({ rateLimitedPackets: 3 })
  ].flatMap((health) => health.findings);
  for (const finding of all) {
    expect(finding.title).not.toBe("");
    expect(finding.detail).not.toMatch(/undefined|NaN/);
    if (finding.severity === "down") {
      expect(finding.steps.length).toBeGreaterThan(0);
    }
  }
});

test.each([
  [0, "a moment"],
  [1000, "1 second"],
  [59_999, "59 seconds"],
  [60_000, "1 minute"],
  [2 * 3_600_000, "2 hours"],
  [3 * 86_400_000 + 5, "3 days"]
])("describeDuration(%i)", (ms, text) => {
  expect(describeDuration(ms)).toBe(text);
});
