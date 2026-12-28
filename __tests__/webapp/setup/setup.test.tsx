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
  if (path !== "/plugin-config") {
    if (!isAdministrator) return answer(401, {});
    if (path === "/") return answer(200, { enabled: options.enabled });
    if (body) options = body;
    return answer(200, options);
  }
  const stored = options.configuration?.connections ?? [];
  const hide = (key: string, value: unknown) => (key === "secretKey" ? "[redacted]" : value);
  const revision = JSON.stringify(options.configuration ?? {}, hide);
  if (!body) return answer(200, { configuration: { ...JSON.parse(revision), revision } });
  if (body.revision !== revision) return answer(409, { error: "Somebody has changed them." });
  // It puts the stored keys back.
  body.connections.forEach((c: any, at: number) => {
    if (c.secretKey === "[redacted]") c.secretKey = stored[at].secretKey;
  });
  options = { ...options, configuration: { connections: body.connections } };
  return answer(200, { success: true });
}

beforeEach(() => {
  options = {};
  isAdministrator = true;
  global.fetch = jest.fn(async (...request) => await server(...request)) as never;
});

const connections = () => options.configuration?.connections;
const posts = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);
const readsKeys = () =>
  (global.fetch as jest.Mock).mock.calls.some(([url]) => url.endsWith("edge-link/config"));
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
  expect(screen.getByText(/^This also turns the plugin on/)).toBeVisible();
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
  expect(screen.getByRole("heading", { name: "Saved. The plugin starts now." })).toBeVisible();
  expect(connections()).toEqual([{ ...code, protocolVersion: 3, skipOwnData: true }]);
});

test("a new boat sends, and the code sets up the server", async () => {
  open("send");
  // With what a copy often brings along.
  await enter("Address of the server that receives", " shore.example.com ");
  expect(screen.getByText(/It gets all data of this server/)).toBeVisible();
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
  const sends = { ...old, connectionId: "d", serverType: "client", udpAddress: "b.example.com" };
  const stored = [old, basic, twoLinks, sends];
  options = { enabled: true, configuration: { connections: stored } };
  const { unmount } = open("again");
  expect(await screen.findAllByRole("button")).toHaveLength(2);
  expect(
    screen.getByRole("button", { name: /“Shore”, b.example.com UDP port 4446/ })
  ).toBeVisible();
  await press("“Shore”, UDP port 4446");
  expect(await shownCode()).toMatchObject({ serverType: "client", secretKey: KEY });
  unmount();

  open("receive");
  expect(await screen.findByLabelText("UDP port")).toHaveValue(4448);
  await press(/^Save and show/);
  await shownCode();
  expect(connections()).toEqual([...stored, expect.objectContaining({ udpPort: 4448 })]);
  // It was on already.
  expect(posts()).toHaveLength(1);
});

test.each([
  ["the answer to the save is lost", "/plugin-config", "Failed to fetch"],
  ["Signal K does not turn the plugin on", "/config", "HTTP 500"]
])("a second try adds no second connection when %s", async (_name, path, message) => {
  let isFirst = true;
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    if (!isFirst || !init?.method || !url.endsWith(`edge-link${path}`)) {
      return await server(url, init);
    }
    isFirst = false;
    if (path === "/config") return answer(500, {});
    server(url, init);
    throw new TypeError("Failed to fetch");
  }) as never;
  open("receive");
  await press(/^Save and show/);
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  const { length } = posts();
  await press(/^Save and show/);
  expect(await screen.findByText(/^This server has this connection already/)).toBeVisible();
  expect(posts()).toHaveLength(length);
  expect(connections()).toHaveLength(1);
});

test.each(["server", "client"])(
  "a code for a %s adds nothing when its connection is here already",
  async (serverType) => {
    options = { configuration: { connections: [{ ...SHORE, connectionId: "a" }] } };
    const code = { ...SHORE, serverType, udpAddress: "shore.example.com" };
    open("code");
    await enter("Pairing code", encodePairingCode(code as never));
    await press("Connect");
    expect(await screen.findByText(/^This server has this connection already/)).toBeVisible();
    expect(posts()).toEqual([]);
  }
);

test("a plugin that somebody turns off just after the save stays off", async () => {
  options = { enabled: true };
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const res = await server(url, init);
    if (init?.method && url.endsWith("/plugin-config")) options.enabled = false;
    return res;
  }) as never;
  open("receive");
  await press(/^Save and show/);
  await shownCode();
  expect(connections()).toHaveLength(1);
  expect(options.enabled).toBe(false);
});

test.each([
  ["no answer to everybody", 429, /^HTTP 429/],
  ["no token", 401, /^Management token required/]
])("nothing can be entered when the server has %s", async (_name, status, message) => {
  global.fetch = jest.fn((url: string) =>
    Promise.resolve(/\/plugin-config$/.test(url) ? answer(status, {}) : server(url))
  ) as never;
  open("receive");
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

test.each([
  ["before", 2, /\/plugin-config$/, /^This server has this connection already/],
  ["after", 1, /\/config$/, "Somebody has changed them."]
])(
  "another page saves the same connection just %s this one looks what is stored",
  async (_, read, path, result) => {
    const theirs = { connections: [{ ...SHORE, serverType: "client" }] };
    let reads = 0;
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      const res = server(url, init);
      // The first one is when the page opens.
      if (path.test(url) && ++reads === read) options.configuration = theirs;
      return Promise.resolve(res);
    }) as never;
    open("code");
    await enter("Pairing code", CODE);
    await enter("Address of the server that receives", "shore.example.com");
    await press("Connect");
    expect(await screen.findByText(result)).toBeVisible();
    expect(options).toEqual({ configuration: theirs });
  }
);

test.each([
  [
    "only an administrator can use the setup",
    () => (isAdministrator = false),
    /^Signal K gives no settings/
  ],
  [
    "settings of an old version are not replaced",
    () => (options = { configuration: SHORE }),
    /^The settings are too old/
  ]
])("%s", async (_name, prepare, message) => {
  prepare();
  const { unmount } = open("again");
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  unmount();
  open("receive");
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

// Every object has a "constructor".
test.each(["constructor", "xyz"])("the address #/setup/%s shows the choices", async (step) => {
  open(step);
  expect(await screen.findAllByRole("link", { name: /data/ })).toHaveLength(2);
});

test.each([
  ["choose", "A connection has two ends"],
  ["send", "It gets all data of this server"],
  ["receive", "This also turns the plugin on"],
  ["code", "Pairing code"]
])("the page %s reads no keys", async (step, text) => {
  options = { configuration: { connections: [SHORE] } };
  open(step);
  expect(await screen.findByText(text, { exact: false })).toBeVisible();
  expect(readsKeys()).toBe(false);
});

test("settings of an old version that come back while the form is open are not replaced", async () => {
  open("receive");
  await screen.findByLabelText("UDP port");
  options = { configuration: SHORE };
  await press(/^Save and show/);
  expect(await screen.findByText(/^The settings are too old/)).toBeVisible();
  expect(options).toEqual({ configuration: SHORE });
});

test("a code that is not complete says so", async () => {
  open("code");
  await enter("Pairing code", CODE.slice(0, 60));
  expect(screen.getByText(/^The code is not complete/)).toBeVisible();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});
