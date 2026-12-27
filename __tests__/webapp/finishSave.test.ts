import { finishSave } from "../../src/webapp/utils/finishSave";

const configuration = { connections: [{ name: "Boats", secretKey: "a key" }] };
let fetchMock: jest.Mock;

beforeEach(() => {
  fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock;
});

test("the first save is one write, with the settings and the switch together", async () => {
  await expect(finishSave({ firstSave: true }, configuration)).resolves.toBe(
    "Configuration saved. The plugin starts now."
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("/plugins/signalk-edge-link/config");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ enabled: true, configuration });
});

test("a first save that Signal K refuses is an error, because nothing is stored", async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 401 });
  await expect(finishSave({ firstSave: true }, configuration)).rejects.toThrow(
    "Signal K did not save the configuration (HTTP 401)."
  );
});

test.each([
  ["switched off", { restarting: false, message: "from the server" }, /switched off.*“Enabled”/],
  ["running", { restarting: true, message: "from the server" }, /^from the server$/],
  ["running, without a message", {}, /restarting/]
])("writes nothing more when the plugin is %s", async (_name, answer, message) => {
  await expect(finishSave(answer, configuration)).resolves.toMatch(message);
  expect(fetchMock).not.toHaveBeenCalled();
});
