import { finishSave } from "../../src/webapp/utils/finishSave";

const sent = { connections: [{ name: " Boats ", secretKey: "a key" }], unknown: 1 };
const checked = {
  connections: [{ connectionId: "a", name: "Boats", secretKey: "[redacted]" }],
  schemaVersion: 1
};
let fetchMock: jest.Mock;

beforeEach(() => {
  fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock;
});

const written = () => JSON.parse(fetchMock.mock.calls[0][1].body);

test("the first save is one write: the checked settings, the keys that were sent, and the switch", async () => {
  await expect(finishSave({ firstSave: checked }, sent)).resolves.toBe(
    "Configuration saved. The plugin starts now."
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]).toEqual([
    "/plugins/signalk-edge-link/config",
    expect.objectContaining({ method: "POST" })
  ]);
  expect(written()).toEqual({
    enabled: true,
    configuration: {
      connections: [{ connectionId: "a", name: "Boats", secretKey: "a key" }],
      schemaVersion: 1
    }
  });
});

test("a connection in the older layout, at the top level, keeps its key and the token", async () => {
  const older = { name: "Boats", secretKey: "a key", managementApiToken: "a token" };
  await finishSave({ firstSave: { ...checked, managementApiToken: "[redacted]" } }, older);
  expect(written().configuration).toEqual({
    connections: [{ connectionId: "a", name: "Boats", secretKey: "a key" }],
    managementApiToken: "a token",
    schemaVersion: 1
  });
});

test("a first save that Signal K refuses is an error, because nothing is stored", async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 401 });
  await expect(finishSave({ firstSave: checked }, sent)).rejects.toThrow(
    "Signal K did not save the configuration (HTTP 401)."
  );
});

test.each([
  ["switched off", { restarting: false, message: "from the server" }, /switched off.*“Enabled”/],
  ["running", { restarting: true, message: "from the server" }, /^from the server$/],
  ["running, without a message", {}, /restarting/]
])("writes nothing more when the plugin is %s", async (_name, answer, message) => {
  await expect(finishSave(answer, sent)).resolves.toMatch(message);
  expect(fetchMock).not.toHaveBeenCalled();
});
