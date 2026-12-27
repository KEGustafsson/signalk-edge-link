import { startAfterFirstSave } from "../../src/webapp/utils/startPlugin";

const configuration = { connections: [{ name: "Boats", secretKey: "a key" }] };
const answer = (status: number, body: unknown = {}) => ({
  ok: status < 400,
  status,
  json: () => Promise.resolve(body)
});
const notRunning = {
  started: false,
  message: expect.stringMatching(/not running.*load its settings page again.*“Enabled”/)
};
let fetchMock: jest.Mock;

beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock;
});

/** The options that were written back, or null when nothing was. */
const written = () => {
  const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  return post ? JSON.parse(post[1].body) : null;
};

describe("a save while the plugin is not running", () => {
  test("starts a new install, with the settings that were saved", async () => {
    fetchMock
      .mockResolvedValueOnce(answer(200, { configuration }))
      .mockResolvedValueOnce(answer(200));
    const result = await startAfterFirstSave();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/plugins/signalk-edge-link/config",
      "/plugins/signalk-edge-link/config"
    ]);
    expect(written()).toEqual({ configuration, enabled: true });
    expect(result).toEqual({
      started: true,
      message: "Configuration saved. The plugin starts now."
    });
  });

  test("leaves a plugin off that was switched off, and has Signal K read the settings again", async () => {
    fetchMock
      .mockResolvedValueOnce(answer(200, { enabled: false, enableDebug: true, configuration }))
      .mockResolvedValueOnce(answer(200));
    const result = await startAfterFirstSave();
    expect(written()).toEqual({ enabled: false, enableDebug: true, configuration });
    expect(result).toEqual(notRunning);
  });

  test("writes nothing when Signal K does not give the options", async () => {
    fetchMock.mockResolvedValueOnce(answer(500, { error: "not the options" }));
    const result = await startAfterFirstSave();
    expect(written()).toBeNull();
    expect(result).toEqual(notRunning);
  });

  test.each([
    ["refuses them", () => Promise.resolve(answer(401))],
    ["cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))]
  ])("does not claim a start when Signal K %s", async (_name, reply) => {
    fetchMock.mockResolvedValueOnce(answer(200, { configuration })).mockImplementationOnce(reply);
    const result = await startAfterFirstSave();
    expect(result).toEqual(notRunning);
  });
});
