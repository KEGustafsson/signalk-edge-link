"use strict";

const { AlertManager } = require("../../src/domain/monitoring/alert-manager");

function makeManager(config = {}) {
  const app = { handleMessage: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const manager = new AlertManager(app, {
    enabled: true,
    instanceId: "boat",
    cooldown: 60000,
    thresholds: { rtt: { warning: 300, critical: 800 } },
    ...config
  });
  const states = () => app.handleMessage.mock.calls.map((call) => call[1].updates[0].values[0]);
  return { app, manager, states };
}

describe("AlertManager notification cooldown", () => {
  let now;
  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("a value hovering at the critical threshold notifies once per direction per cooldown", () => {
    const { manager, states } = makeManager();
    for (let i = 0; i < 10; i++) {
      manager.check("rtt", i % 2 === 0 ? 500 : 900);
      now += 1000;
    }
    expect(states().map((v) => v.value.state)).toEqual(["warn", "alert"]);
  });

  test("warning to critical skips the cooldown; critical to warning waits for it", () => {
    const { manager, states } = makeManager();
    manager.check("rtt", 500);
    now += 1000;
    manager.check("rtt", 900);
    now += 1000;
    manager.check("rtt", 500);
    expect(states().map((v) => v.value.state)).toEqual(["warn", "alert"]);

    now += 60000;
    manager.check("rtt", 500);
    expect(states().map((v) => v.value.state)).toEqual(["warn", "alert", "warn"]);
  });

  test("the cooldown ends when the clock is set back", () => {
    const { manager, states } = makeManager();
    manager.check("rtt", 500);
    manager.check("rtt", 100);
    now -= 3600_000;
    manager.check("rtt", 500);
    expect(states().map((v) => v.value.state)).toEqual(["warn", "normal", "warn"]);
  });

  test("after a clear, the same level waits but a higher level is sent at once", () => {
    const { manager, states } = makeManager();
    manager.check("rtt", 500);
    now += 1000;
    manager.check("rtt", 100);
    now += 1000;
    manager.check("rtt", 500);
    expect(states().map((v) => v.value.state)).toEqual(["warn", "normal"]);

    now += 1000;
    manager.check("rtt", 900);
    expect(states().map((v) => v.value.state)).toEqual(["warn", "normal", "alert"]);
  });
});

describe("AlertManager.reset", () => {
  test("clears every raised notification", () => {
    const { manager, states } = makeManager({
      thresholds: { rtt: { warning: 300, critical: 800 }, jitter: { warning: 50, critical: 90 } }
    });
    manager.check("rtt", 900);
    manager.check("jitter", 60);

    manager.reset();

    const cleared = states().slice(2);
    expect(cleared.map((v) => [v.path, v.value.state])).toEqual([
      ["notifications.signalk-edge-link.boat.rtt", "normal"],
      ["notifications.signalk-edge-link.boat.jitter", "normal"]
    ]);
    expect(manager.getState().activeAlerts).toEqual({});
  });

  test("sends nothing when notifications are disabled", () => {
    const { app, manager } = makeManager({ enabled: false });
    manager.check("rtt", 900);
    manager.reset();
    expect(app.handleMessage).not.toHaveBeenCalled();
  });

  test("a second reset does not repeat the clear", () => {
    const { manager, states } = makeManager();
    manager.check("rtt", 900);
    manager.reset();
    manager.reset();
    expect(states().map((v) => v.value.state)).toEqual(["alert", "normal"]);
  });
});
