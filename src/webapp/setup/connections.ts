import type { ConnectionConfig } from "../../foundation/types/config";
import { readErrorMessage } from "../hooks/useApi";
import { API_BASE } from "../utils";

export type Connection = Partial<ConnectionConfig>;
type Request = (url: string, init?: RequestInit) => Promise<Response>;

/** What Signal K stores for the plugin. */
interface PluginOptions {
  enabled?: boolean;
  configuration?: Record<string, unknown> & { connections?: Connection[] };
}

/** Older versions stored a boolean. */
export const isServer = ({ serverType }: { serverType?: unknown }): boolean =>
  serverType === "server" || serverType === true;

export const DEFAULT_PORT = 4446;

/** The first port from the default on that no connection here receives on. */
export function freePort(connections: Connection[]): number {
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

/** With the keys. The API of the plugin never gives them. This route of Signal K does. */
async function readOptions(): Promise<PluginOptions> {
  const res = await fetch(`${API_BASE}/config`, { cache: "no-store" });
  if (res.ok) return res.json();
  throw new Error("Signal K gives no settings. Log in as administrator and load this page again.");
}

/** With their keys, for somebody who may save: this needs the login first, and then the token. */
export async function readConnections(request: Request): Promise<Connection[]> {
  const { configuration = {} } = await readOptions();
  await ask(request, "/plugin-config");
  if (configuration.connections || configuration.serverType === undefined) {
    return configuration.connections ?? [];
  }
  throw new Error("The settings are from an old version. Save them once on the settings page.");
}

/** Stores one end of a connection, or changes the one with its key, and turns the plugin on. */
export async function saveConnection(request: Request, connection: Connection): Promise<void> {
  // First: this has the revision, so the server refuses the save when somebody else saves after it.
  const { configuration } = await ask(request, "/plugin-config");
  const { connections = [] } = configuration;
  const stored = await readConnections(request);
  const at = stored.findIndex((c) => c.secretKey === connection.secretKey);
  if (at >= 0 && isServer(stored[at]) !== isServer(connection)) {
    throw new Error("This code is from this server. Use it on the other one.");
  }
  // One that is there keeps its other settings and its key, which somebody may change just now.
  const { udpAddress, udpPort, stretchAsciiKey, protocolVersion } = connection;
  if (!connections[at]) connections.push(connection);
  else Object.assign(connections[at], { udpAddress, udpPort, stretchAsciiKey, protocolVersion });
  await ask(request, "/plugin-config", { ...configuration, connections });
  const options = await readOptions();
  if (!options.enabled) await ask(fetch, "/config", { ...options, enabled: true });
}
