"use strict";

const { assessLinkHealth } = require("../../lib/domain/health/link-health");
const { describeDuration } = require("../../lib/domain/health/common");
const { CONTACT_LOST_MS } = require("../../lib/shared/link-health");
const { DATA_STALE_MS, STARTUP_GRACE_MS } = require("../../lib/domain/health/snapshot");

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
  dataAgeMs: 1000,
  packetLoss: 0,
  sendFailure: null,
  foreignReplies: false,
  unreadableReplies: false,
  oldReplies: false,
  droppedUpdates: 0
};
const healthyReceiver = {
  role: "receiver",
  reliable: true,
  uptimeMs: 10 * MINUTE,
  port: 4446,
  fault: null,
  dataAgeMs: 1000,
  heardAgeMs: 200,
  acceptedAgeMs: 200,
  refusals: [],
  peers: [{ name: "aurora", lastHeardMs: 200, packetLoss: 0 }],
  rateLimitedPackets: 0
};

const sender = (over = {}) => assessLinkHealth({ ...healthySender, ...over });
const receiver = (over = {}) => assessLinkHealth({ ...healthyReceiver, ...over });
const codes = (health) => health.findings.map((f) => f.code);
const states = (health) => health.checks.map((c) => c.state).join(" ");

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
      title: "12,000 updates were not sent since the start"
    });
  });
});

describe("a connection that does not run", () => {
  test("the fault stops every later check and is quoted", () => {
    const health = receiver({ fault: "Failed to start – port 4446 already in use" });
    expect(health.level).toBe("down");
    expect(states(health)).toBe("fail waiting waiting");
    expect(health.findings[0].detail).toBe("Failed to start – port 4446 already in use");
  });

  test.each([
    ["Failed to start – port 4446 already in use", /already uses UDP port 4446/],
    ["Failed to start – bind EADDRINUSE 0.0.0.0:4446", /already uses UDP port 4446/],
    ["Failed to start – permission denied for port 4446", /does not let Signal K use/],
    ["Failed to start – bind EACCES 0.0.0.0:4446", /does not let Signal K use/],
    ["Subscription error - data transmission paused", /what this connection is set to send/],
    ["Something else", /server log/]
  ])("%s", (fault, step) => {
    expect(receiver({ fault }).findings[0].steps[0]).toMatch(step);
  });
});

describe("a sender without an acknowledged delivery", () => {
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

  test("is connecting while the first data waits for its answer", () => {
    expect(codes(sender({ linkState: "connecting" }))).toEqual(["connecting"]);
  });

  test("a server that answers but never acknowledges data", () => {
    const health = sender({ linkState: "unacknowledged" });
    expect(states(health)).toBe("pass pass fail");
    expect(codes(health)).toEqual(["data-unacknowledged"]);
  });

  test.each(["unanswered", "unacknowledged", "silent"])(
    "replies it cannot use explain a link that is %s",
    (linkState) => {
      expect(codes(sender({ linkState, foreignReplies: true }))).toEqual(["reply-address"]);
      expect(codes(sender({ linkState, unreadableReplies: true }))).toEqual(["reply-unreadable"]);
      expect(codes(sender({ linkState, oldReplies: true }))).toEqual(["version-mismatch"]);
    }
  );

  test("the same replies say nothing once the link is connected", () => {
    const replies = { foreignReplies: true, unreadableReplies: true, oldReplies: true };
    expect(codes(sender(replies))).toEqual([]);
  });

  test("a server that acknowledged data before is reported as lost, with the time", () => {
    const health = sender({ linkState: "silent", lastAckAgeMs: 3 * MINUTE });
    expect(health.level).toBe("down");
    expect(codes(health)).toEqual(["contact-lost"]);
    expect(health.findings[0].detail).toBe("The last answer came 3 minutes ago.");
  });

  test("hides data findings, which mean nothing without contact", () => {
    expect(codes(sender({ ...unanswered, dataAgeMs: null, packetLoss: 1 }))).toEqual(["no-reply"]);
  });
});

describe("a sender that cannot send", () => {
  const failure = (error) => ({ sendFailure: { sinceMs: 500, error } });

  test.each([
    ["getaddrinfo ENOTFOUND shore.example.com (ENOTFOUND)", /cannot be found/],
    ["send ENETUNREACH 10.0.0.1:4446 (ENETUNREACH)", /no network connection/],
    ["send EMSGSIZE (EMSGSIZE)", /cannot send/]
  ])("%s", (error, title) => {
    const health = sender({ linkState: "unanswered", lastAckAgeMs: undefined, ...failure(error) });
    expect(states(health)).toBe("pass fail waiting");
    expect(codes(health)).toEqual(["cannot-send"]);
    expect(health.headline).toMatch(title);
  });

  test("an error does not matter once data gets through again", () => {
    expect(codes(sender({ lastAckAgeMs: 100, ...failure("ENETUNREACH") }))).toEqual([]);
    // Connected until the ACK wait runs out, but nothing has left since.
    expect(codes(sender({ lastAckAgeMs: 900, ...failure("ENETUNREACH") }))).toEqual([
      "cannot-send"
    ]);
    const basic = { reliable: false, linkState: undefined, ...failure("ENETUNREACH") };
    expect(codes(sender({ ...basic, dataAgeMs: 100 }))).toEqual(["unconfirmed"]);
    expect(codes(sender({ ...basic, dataAgeMs: 900 }))).toEqual(["cannot-send"]);
    expect(codes(sender({ ...basic, dataAgeMs: null }))).toEqual(["cannot-send"]);
  });
});

describe("a sender in contact", () => {
  test("no data is idle, with steps once the start is over", () => {
    expect(sender({ dataAgeMs: null, uptimeMs: STARTUP_GRACE_MS - 1 }).findings[0].steps).toEqual(
      []
    );
    const health = sender({ dataAgeMs: null });
    expect(health.level).toBe("idle");
    expect(states(health)).toBe("pass pass waiting");
    expect(codes(health)).toEqual(["nothing-to-send"]);
    expect(health.findings[0].steps).not.toEqual([]);
  });

  test("old data is idle, not a fault", () => {
    expect(sender({ dataAgeMs: DATA_STALE_MS - 1 }).level).toBe("ok");
    const health = sender({ dataAgeMs: DATA_STALE_MS });
    expect(health.level).toBe("idle");
    expect(health.findings[0].detail).toContain("2 minutes ago");
  });

  test("bonding names the link that is down, and why it cannot start", () => {
    const backupDown = sender({ bonding: { active: "primary", down: ["backup"], error: null } });
    expect(backupDown.level).toBe("attention");
    expect(backupDown.headline).toBe("The backup link is down");
    const afterFailover = sender({
      bonding: { active: "backup", down: ["primary"], error: null }
    });
    expect(afterFailover.headline).toBe("The primary link is down");
    const broken = sender({
      linkState: "partial",
      bonding: { active: "primary", down: [], error: "bind EADDRNOTAVAIL 10.9.9.9" }
    });
    expect(codes(broken)).toEqual(["one-link"]);
    expect(broken.findings[0].detail).toContain("bind EADDRNOTAVAIL 10.9.9.9");
    expect(codes(sender({ bonding: { active: "primary", down: [], error: null } }))).toEqual([]);
  });

  test("the most severe finding gives the headline", () => {
    const health = sender({
      bonding: { active: "primary", down: ["backup"], error: null },
      dataAgeMs: DATA_STALE_MS,
      packetLoss: 0.25
    });
    expect(health.level).toBe("attention");
    expect(codes(health)).toEqual(["one-link", "packet-loss", "data-stale"]);
    expect(health.headline).toBe("The backup link is down");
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

  test("a server that declines fleet sharing can have two reasons", () => {
    expect(sender({ fleetState: "declined" }).findings[0].steps).toEqual([
      expect.stringContaining("On the other Signal K server, turn on fleet sharing"),
      expect.stringContaining("same MMSI or UUID")
    ]);
  });
});

describe("a receiver", () => {
  const silent = { heardAgeMs: null, acceptedAgeMs: null, dataAgeMs: null, peers: [] };

  test("that never heard anything waits, and says how to be reached", () => {
    const health = receiver(silent);
    expect(health.level).toBe("idle");
    expect(states(health)).toBe("pass waiting waiting");
    expect(codes(health)).toEqual(["never-heard"]);
  });

  test("that heard a sender before reports when, not when its data was last new", () => {
    const health = receiver({ heardAgeMs: CONTACT_LOST_MS, dataAgeMs: 8 * 60 * MINUTE });
    expect(health.level).toBe("attention");
    expect(states(health)).toBe("pass fail waiting");
    expect(codes(health)).toEqual(["contact-lost"]);
    expect(health.findings[0].detail).toBe("It was last heard 2 minutes ago.");
  });

  test("an idle sender in contact is no fault", () => {
    const health = receiver({ heardAgeMs: CONTACT_LOST_MS - 1, dataAgeMs: 60 * MINUTE });
    expect(health.level).toBe("idle");
    expect(states(health)).toBe("pass pass waiting");
    expect(codes(health)).toEqual(["data-stale"]);
  });

  test.each([
    ["version", "version-mismatch"],
    ["mode", "mode-mismatch"]
  ])("a refused %s fails the contact, unless another sender is there", (reason, code) => {
    const unheard = receiver({ ...silent, refusals: [reason] });
    expect(states(unheard)).toBe("pass fail waiting");
    expect(codes(unheard)).toEqual([code]);

    const heard = receiver({ ...silent, heardAgeMs: 500, refusals: [reason] });
    expect(heard.level).toBe("idle");
    expect(states(heard)).toBe("pass pass waiting");
    expect(codes(heard)).toEqual(["data-stale", code]);
  });

  // Anyone can send such packets, so they never make a link read "Not working".
  test("a key that differs needs attention while no sender is in contact", () => {
    const never = receiver({ ...silent, refusals: ["key"] });
    expect(never.level).toBe("attention");
    expect(states(never)).toBe("pass fail waiting");
    expect(codes(never)).toEqual(["wrong-key"]);

    const lost = receiver({ heardAgeMs: CONTACT_LOST_MS, acceptedAgeMs: null, refusals: ["key"] });
    expect(lost.level).toBe("attention");
    expect(states(lost)).toBe("pass fail waiting");
    expect(codes(lost)).toEqual(["wrong-key", "contact-lost"]);

    // The sender in contact has this side's key.
    const idle = receiver({ ...silent, heardAgeMs: 500, refusals: ["key"] });
    expect(idle.level).toBe("idle");
    expect(states(idle)).toBe("pass pass waiting");
    expect(codes(idle)).toEqual(["data-stale", "wrong-key"]);
  });

  test("packets nobody can attribute never change the verdict", () => {
    const waiting = receiver({ ...silent, refusals: ["format"] });
    expect(waiting.level).toBe("idle");
    expect(states(waiting)).toBe("pass waiting waiting");
    expect(codes(waiting)).toEqual(["never-heard", "foreign-traffic"]);

    const lost = receiver({ heardAgeMs: CONTACT_LOST_MS, refusals: ["format"] });
    expect(lost.level).toBe("attention");
    expect(codes(lost)).toEqual(["contact-lost", "foreign-traffic"]);

    expect(receiver({ refusals: ["format"] }).level).toBe("ok");
  });

  test("a mode that differs is named from this side", () => {
    const detail = (reliable) =>
      receiver({ ...silent, reliable, refusals: ["mode"] }).findings[0].detail;
    expect(detail(true)).toBe(
      "This side uses Advanced mode, and the sending side uses Basic mode."
    );
    expect(detail(false)).toBe(
      "This side uses Basic mode, and the sending side uses Advanced mode."
    );
  });

  test("the most telling refusal is reported", () => {
    const health = receiver({ ...silent, refusals: ["version", "key"] });
    expect(health.findings[0].detail).toMatch(/before 5\.0\.0/);
  });

  test("another sender's refused packets are only noted while data is accepted", () => {
    const health = receiver({ refusals: ["key"], dataAgeMs: null });
    expect(health.level).toBe("idle");
    expect(health.findings[1]).toMatchObject({
      code: "wrong-key",
      severity: "info",
      title: "Some packets are refused: data arrives, but it cannot be unlocked"
    });
  });

  test("the sender with the weakest link is named when there are several", () => {
    const aurora = { name: "aurora", lastHeardMs: 100, packetLoss: 0.4 };
    const borealis = { name: "borealis", lastHeardMs: 100, packetLoss: 0.2 };
    expect(receiver({ peers: [borealis, aurora] }).headline).toBe(
      "Weak connection from aurora: 40% of packets get lost"
    );
    expect(receiver({ peers: [aurora] }).headline).toBe("Weak connection: 40% of packets get lost");
    // Its last figures say nothing about now.
    const gone = { ...aurora, lastHeardMs: CONTACT_LOST_MS };
    expect(codes(receiver({ peers: [gone, { ...borealis, packetLoss: 0 }] }))).toEqual([
      "peers-quiet"
    ]);
  });

  test("a sender that went quiet is noted while others are in contact", () => {
    const health = receiver({
      peers: [
        { name: "aurora", lastHeardMs: 100 },
        { name: "borealis", lastHeardMs: 3 * 60 * MINUTE },
        { name: null, lastHeardMs: 3 * 60 * MINUTE }
      ]
    });
    expect(health.level).toBe("ok");
    expect(health.findings[0]).toMatchObject({
      code: "peers-quiet",
      title: "borealis has gone quiet",
      detail: "Last heard borealis: 3 hours ago. Other senders are in contact."
    });
  });
});

test("every finding explains itself", () => {
  const all = [
    receiver({ fault: "x" }),
    sender({ linkState: "unanswered", port: undefined, address: undefined }),
    sender({ linkState: "unacknowledged" }),
    sender({ linkState: "silent", lastAckAgeMs: undefined }),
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
