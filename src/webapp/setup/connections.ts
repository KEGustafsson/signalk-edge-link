import type { ConnectionConfig } from "../../foundation/types/config";
import { readErrorMessage } from "../hooks/useApi";
import { API_BASE } from "../utils";

export type Connection = Partial<ConnectionConfig>;
export type Settings = Record<string, unknown> & { connections?: Connection[] };
type Request = (url: string, init?: RequestInit) => Promise<Response>;

/** What Signal K stores for the plugin. */
interface PluginOptions {
  enabled?: boolean;
  configuration?: Settings;
}

/** Older versions stored a boolean. */
export const isServer = ({ serverType }: { serverType?: unknown }): boolean =>
  serverType === "server" || serverType === true;

export const DEFAULT_PORT = 4446;

/** The first port from the default on that no connection here receives on. */
export function freePort(connections: Connection[] = []): number {
  let port = DEFAULT_PORT;
  while (connections.some((c) => isServer(c) && Number(c.udpPort) === port)) port++;
  return port;
}

/** Basic mode and a second link need settings that a code does not have. */
export const hasCode = ({ protocolVersion, bonding }: Connection): boolean =>
  Number(protocolVersion) >= 2 && !bonding?.enabled;

export const newKey = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

/** GET, or POST with a body. */
async function ask(request: Request, path: string, body?: object) {
  const headers = { "Content-Type": "application/json" };
  const init = body && { method: "POST", headers, body: JSON.stringify(body) };
  const res = await request(API_BASE + path, init);
  if (!res.ok) throw new Error(await readErrorMessage(res, `HTTP ${res.status}`));
  return res.json();
}

/** Two routes of Signal K, for administrators only. Of all routes, just `/config` gives the keys. */
async function askSignalK(path: "/" | "/config"): Promise<PluginOptions> {
  const res = await fetch(API_BASE + path, { cache: "no-store" });
  if (res.ok) return res.json();
  throw new Error("Signal K gives no settings. Log in as administrator and load this page again.");
}

/** For somebody who may save: this needs the login first, then the token. Keys only on request. */
export async function readSettings(request: Request, withKeys = false): Promise<Settings> {
  await askSignalK("/");
  const { configuration } = await ask(request, "/plugin-config");
  const settings = withKeys ? ((await askSignalK("/config")).configuration ?? {}) : configuration;
  if (settings.connections || settings.serverType === undefined) return settings;
  throw new Error("The settings are too old. Enter the key again on the settings page and save.");
}

/** Adds one end of a connection, and turns the plugin on if it was off before. */
export async function addConnection(request: Request, connection: Connection): Promise<void> {
  // First: this has the revision, so the server refuses the save when somebody else saves after it.
  const settings = await readSettings(request);
  const { enabled, configuration } = await askSignalK("/config");
  if (configuration?.connections?.some((c) => c.secretKey === connection.secretKey)) {
    throw new Error("This server has this connection already. Use its code on the other server.");
  }
  const connections = [...(settings.connections ?? []), connection];
  await ask(request, "/plugin-config", { ...settings, connections });
  if (!enabled) await ask(fetch, "/config", { ...(await askSignalK("/config")), enabled: true });
}
