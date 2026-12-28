/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { decodePairingCode, encodePairingCode } from "../../../src/webapp/setup/pairingCode";
import { SetupPage } from "../../../src/webapp/setup/SetupPage";
import { TextDecoder, TextEncoder } from "util";

// Browsers have them, jsdom does not.
Object.assign(global, { TextDecoder, TextEncoder });

const KEY = "k".repeat(43) + "=";
const SHORE = { name: "Shore", serverType: "server", udpPort: 4446, secretKey: KEY };
const CODE = encodePairingCode({ ...SHORE, serverType: "client" } as never);

/** What Signal K has stored for the plugin. */
let options: { enabled?: boolean; configuration?: Record<string, any> };
let isAdministrator: boolean;
/** Called before the plugin answers to a save. */
let onSave: () => void;

const answer = (status: number, body: unknown): any => {
  const text = JSON.stringify(body);
  return {
    ok: status < 300,
    status,
    json: () => Promise.resolve(JSON.parse(text)),
    clone: () => answer(status, body)
  };
};

/** The routes of a Signal K server with the plugin. */
function server(url: string, init?: RequestInit) {
  const [, path] = /^\/plugins\/signalk-edge-link(\/.*)$/.exec(url) ?? [];
  const body = init?.body && JSON.parse(String(init.body));
  if (path === "/config") {
    if (!isAdministrator) return answer(401, {});
    if (body) options = body;
    return answer(200, options);
  }
  const stored = options.configuration?.connections ?? [];
  const connections = stored.map((c: object) => ({ ...c, secretKey: "[redacted]" }));
  const revision = JSON.stringify(connections);
  if (!body) return answer(200, { configuration: { connections, revision } });
  if (body.revision !== revision) return answer(409, { error: "Somebody has changed them." });
  // It puts the stored keys back.
  body.connections.forEach((c: any, at: number) => {
    if (c.secretKey === "[redacted]") c.secretKey = stored[at].secretKey;
  });
  options = { ...options, configuration: { connections: body.connections } };
  onSave();
  return answer(200, { success: true });
}

beforeEach(() => {
  options = {};
  isAdministrator = true;
  onSave = () => undefined;
  global.fetch = jest.fn(async (...request) => await server(...request)) as never;
});

const connections = () => options.configuration?.connections;
const open = (step: string) => render(<SetupPage step={step} />);
const enter = async (label: string, value: string) =>
  fireEvent.change(await screen.findByLabelText(label), { target: { value } });
const press = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const shownCode = async () =>
  decodePairingCode((await screen.findByLabelText<HTMLTextAreaElement>("Pairing code")).value);

test("a new server receives, and the code sets up the boat", async () => {
  const { unmount } = open("receive");
  await enter("Name of this connection", "Boats");
  await press(/^Save and show/);
  // Once is enough.
  expect(screen.getByRole("button", { name: /^Save and show/ })).toBeDisabled();
  const copy = await screen.findByRole("button", { name: "Copy code" });
  await act(async () => {
    fireEvent.click(copy);
    await Promise.resolve();
  });
  // This browser cannot copy.
  expect(screen.getByText("Select the code and copy it.")).toBeVisible();
  await enter("Address of this server, as the boat reaches it", " shore.example.com ");
  // That was the code without the address.
  expect(screen.queryByText("Select the code and copy it.")).not.toBeInTheDocument();
  const [stored] = connections();
  expect(stored).toMatchObject({ name: "Boats", serverType: "server", udpPort: 4446 });
  expect(stored.protocolVersion).toBe(3);
  expect(atob(stored.secretKey)).toHaveLength(32);
  // The plugin is off after the install.
  expect(options.enabled).toBe(true);

  const code = await shownCode();
  expect(code).toMatchObject({ serverType: "client", secretKey: stored.secretKey });
  unmount();
  options = {};
  open("code");
  await enter("Pairing code", CODE);
  await enter("Pairing code", encodePairingCode(code!));
  expect(screen.getByText("This server will send.")).toBeVisible();
  await press("Connect");
  expect(await screen.findByRole("link", { name: "Show the connections" })).toBeVisible();
  expect(connections()).toEqual([{ ...code, protocolVersion: 3, skipOwnData: true }]);
});

test("a new boat sends, and the code sets up the server", async () => {
  open("send");
  await enter("Address of the server that receives", "shore.example.com");
  await press(/^Save and show/);
  const code = await shownCode();
  expect(connections()[0]).toMatchObject({ serverType: "client", udpAddress: "shore.example.com" });
  expect(code).toMatchObject({ serverType: "server", udpAddress: undefined, udpPort: 4446 });
});

test("the connections that exist stay, and give their port and their code", async () => {
  // Older versions stored a boolean.
  const old = { ...SHORE, serverType: true, connectionId: "a", protocolVersion: 3 };
  const basic = { ...old, connectionId: "b", name: "Basic", udpPort: 4447, protocolVersion: 1 };
  const twoLinks = { ...old, connectionId: "c", name: "Two", bonding: { enabled: true } };
  options = { enabled: true, configuration: { connections: [old, basic, twoLinks] } };
  const { unmount } = open("choose");
  await press(/^Pairing code of/);
  expect(await shownCode()).toMatchObject({ serverType: "client", secretKey: KEY });
  unmount();

  open("receive");
  expect(await screen.findByLabelText("UDP port")).toHaveValue(4448);
  await press(/^Save and show/);
  await shownCode();
  expect(connections()).toEqual([old, basic, twoLinks, expect.objectContaining({ udpPort: 4448 })]);
  // It was on already.
  const posts = (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);
  expect(posts).toHaveLength(1);
});

test("a second try after a lost answer finishes the same connection", async () => {
  onSave = () => {
    onSave = () => undefined;
    throw new TypeError("Failed to fetch");
  };
  open("receive");
  await press(/^Save and show/);
  expect(await screen.findByRole("alert")).toHaveTextContent("Failed to fetch");
  expect(options.enabled).not.toBe(true);
  await enter("UDP port", "5000");
  await press(/^Save and show/);
  const { secretKey } = (await shownCode())!;
  expect(connections()).toEqual([expect.objectContaining({ udpPort: 5000, secretKey })]);
  expect(options.enabled).toBe(true);
});

test("a code that is used again changes only what both ends must agree on", async () => {
  const other = { ...SHORE, connectionId: "a", secretKey: KEY.toUpperCase() };
  const own = { name: "My own name", connectionId: "b", bonding: {} };
  const old = { ...own, serverType: "client", udpAddress: "old.example.com", secretKey: KEY };
  options = { enabled: true, configuration: { connections: [other, old] } };
  const shared = { udpAddress: "new.example.com", udpPort: 5000, stretchAsciiKey: true };
  const code = { ...SHORE, serverType: "client", ...shared };
  const { unmount } = open("code");
  await enter("Pairing code", encodePairingCode(code as never));
  await press("Connect");
  await screen.findByText(/^Saved/);
  expect(connections()).toEqual([other, { ...code, protocolVersion: 3, ...own }]);
  unmount();

  // It is of no use at its own end.
  open("code");
  await enter("Pairing code", encodePairingCode(SHORE as never));
  await press("Connect");
  expect(await screen.findByRole("alert")).toHaveTextContent("This code is from this server.");
  expect(connections()).toHaveLength(2);
});

test("a key that somebody changes at the same moment stays", async () => {
  const old = { ...SHORE, serverType: "client", connectionId: "a" };
  options = { enabled: true, configuration: { connections: [old] } };
  let looks = 0;
  global.fetch = jest.fn((url: string, init?: RequestInit) => {
    const res = server(url, init);
    if (/\/config$/.test(url) && ++looks === 2) connections()[0].secretKey = "new";
    return Promise.resolve(res);
  }) as never;
  open("code");
  await enter("Pairing code", CODE);
  await enter("Address of the server that receives", "shore.example.com");
  await press("Connect");
  await screen.findByText(/^Saved/);
  expect(connections()).toEqual([expect.objectContaining({ secretKey: "new" })]);
});

test.each([
  ["no answer to everybody", 429, /^HTTP 429/],
  ["no token", 401, /^Management token required/]
])("nothing can be entered when the server has %s", async (_name, status, message) => {
  global.fetch = jest.fn((url: string) =>
    Promise.resolve(/\/config$/.test(url) ? server(url) : answer(status, {}))
  ) as never;
  open("receive");
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

test.each([
  ["before", /\/plugin-config$/],
  ["after", /\/config$/]
])(
  "another page saves the same connection just %s this one looks what is stored",
  async (_, path) => {
    const theirs = { connections: [{ ...SHORE, serverType: "client" }] };
    let reads = 0;
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      const res = server(url, init);
      // The first one is when the page opens.
      if (path.test(url) && ++reads === 2) options.configuration = theirs;
      return Promise.resolve(res);
    }) as never;
    open("code");
    await enter("Pairing code", CODE);
    await enter("Address of the server that receives", "shore.example.com");
    await press("Connect");
    expect(await screen.findByRole("alert")).toHaveTextContent("Somebody has changed them.");
    expect(options.configuration).toBe(theirs);
  }
);

test.each([
  [
    "nobody but an administrator gets the keys",
    () => (isAdministrator = false),
    /^Signal K gives no settings/
  ],
  [
    "settings of an old version are not replaced",
    () => (options = { configuration: SHORE }),
    /^The settings are from an old version/
  ]
])("%s", async (_name, prepare, message) => {
  prepare();
  open("receive");
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

test("a code that is not complete says so", async () => {
  open("code");
  await enter("Pairing code", CODE.slice(0, 60));
  expect(screen.getByText(/^The code is not complete/)).toBeVisible();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});
