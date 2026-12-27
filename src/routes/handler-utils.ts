"use strict";

/**
 * Shared route-handler plumbing.
 *
 * @module routes/handler-utils
 */

import { createHash } from "crypto";
import { loadConfigFileSafe, type ConfigFileResult } from "../foundation/config-io";
import type {
  InstanceBundle,
  RouteContext,
  RouteHandler,
  RouteRequest,
  RouteResponse
} from "./types";

/**
 * Read a runtime config file for a GET route: `{}` when it does not exist yet,
 * a thrown error when it cannot be read or is not JSON, so a corrupt file is
 * reported instead of being served as an empty config.
 */
export async function readRuntimeConfigFile(filePath: string): Promise<unknown> {
  return contentOf(await loadConfigFileSafe(filePath));
}

function contentOf(result: ConfigFileResult): unknown {
  if (result.status === "ok") {
    return result.data ?? {};
  }
  if (result.status === "not_found") {
    return {};
  }
  throw new Error(`${result.status}: ${result.message}`);
}

/**
 * Hands the configuration to signalk-server's restart handler. That stores it, stops the plugin,
 * which drops the live options, and returns. Returns whether the plugin restarts.
 *
 * @throws when the handler fails, or could not store the configuration. It only logs that: the
 * live options are the same then, and the stored ones are not the new ones.
 */
export async function storeAndRestart(
  { app, pluginRef }: RouteContext,
  configuration: Record<string, unknown>
): Promise<boolean> {
  const before = pluginRef._currentOptions;
  // Await so a promise-returning restart handler (tests, future server versions) surfaces failures.
  await pluginRef._restartPlugin!(configuration);
  if (!before || pluginRef._currentOptions !== before) return true;
  const stored = app.readPluginOptions?.();
  if (stored && JSON.stringify(stored.configuration) !== JSON.stringify(configuration)) {
    throw new Error("signalk-server could not store the configuration; its own error is above");
  }
  return false;
}

/**
 * The version of a runtime file, as an HTTP entity tag. It covers the path: the
 * file of another connection can hold the same.
 */
export function fileTag(filePath: string, content: unknown): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([filePath, content]))
    .digest("base64url");
  return `"${hash.slice(0, 22)}"`;
}

/**
 * The last write of each file, so that a write checks what the one before it
 * stored, and does not replace it before the connection has loaded it.
 */
const pendingWrites = new Map<string, Promise<unknown>>();

type WriteProblem = "failed" | "changed" | "gone";

interface RuntimeFile {
  name: string;
  path: string;
  bundle: InstanceBundle;
  /** Get the connection that has its place now. */
  lookUp: () => InstanceBundle | null;
}

/** The version that a runtime file holds, or null if it is no JSON. */
async function storedTag(filePath: string): Promise<string | null> {
  const result = await loadConfigFileSafe(filePath);
  return result.status === "parse_error" ? null : fileTag(filePath, contentOf(result));
}

/**
 * Store a runtime file for a POST route and apply it to the running connection.
 *
 * With an `If-Match` header the file must still hold the version the caller
 * read, unless it is broken. Without it the caller replaces whatever is there.
 */
export async function writeRuntimeConfigFile(
  { saveConfigFile }: RouteContext,
  { name, path: filePath, bundle, lookUp }: RuntimeFile,
  req: RouteRequest
): Promise<{ applied: boolean } | { problem: WriteProblem }> {
  const write = async (): Promise<{ applied: boolean } | { problem: WriteProblem }> => {
    const expected = req.headers?.["if-match"];
    if (typeof expected === "string") {
      const current = await storedTag(filePath);
      // A compressing proxy marks the tag as weak.
      if (current !== null && expected.replace(/^W\//, "") !== current) {
        return { problem: "changed" };
      }
    }
    // While this waited for the write before it, the connection can have been restarted,
    // also with other settings. Then it has another state. The bundle is new each time.
    if (lookUp()?.state !== bundle.state) return { problem: "gone" };
    if (!(await saveConfigFile(filePath, req.body))) return { problem: "failed" };
    return { applied: await applySavedRuntimeFile(bundle, name, req.body) };
  };
  const previous = pendingWrites.get(filePath) ?? Promise.resolve();
  const current = previous.then(write, write);
  pendingWrites.set(filePath, current);
  try {
    return await current;
  } finally {
    if (pendingWrites.get(filePath) === current) pendingWrites.delete(filePath);
  }
}

/** Answer a runtime file write that did not happen. */
export function sendWriteProblem(res: RouteResponse, problem: WriteProblem): void {
  if (problem === "changed") {
    res.status(412).json({
      error:
        "This file was changed after you opened it. Reload the page to see what it holds now, then make your change again."
    });
    return;
  }
  if (problem === "gone") {
    res.status(409).json({
      error:
        "The connection was stopped or restarted before this could be saved. Reload the page, then make your change again."
    });
    return;
  }
  res.status(500).json({ error: "Failed to save configuration file" });
}

/**
 * Apply a just-saved runtime file to the running connection instead of waiting
 * for the file watcher, which can lag after an atomic rename. Returns false
 * when the connection did not confirm that it uses this content (load failed,
 * subscription waiting for a retry, connection not running, or it has read what
 * somebody else wrote meanwhile); the file stays saved either way.
 */
async function applySavedRuntimeFile(
  bundle: InstanceBundle,
  filename: string,
  content: unknown
): Promise<boolean> {
  if (typeof bundle.reloadRuntimeFile !== "function") {
    return false;
  }
  try {
    return await bundle.reloadRuntimeFile(filename, content);
  } catch {
    return false;
  }
}

/**
 * Wrap a (possibly async) handler so a sync throw or a rejected promise
 * becomes a 500 JSON response instead of an unhandled rejection or a hung
 * request — Express 4 catches neither on its own.
 *
 * The response body is a fixed generic message: a lower-layer error can carry
 * filesystem paths or internal state that must not reach API clients. Pass
 * `app` to keep the detail in the server log.
 */
export function wrap(
  handler: (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>,
  app?: { error?: (msg: string) => void }
): RouteHandler {
  const respond500 = (res: RouteResponse, err: unknown): void => {
    app?.error?.(`Route handler failed: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal server error" });
    }
  };
  return (req, res) => {
    // Run synchronously — a sync handler must have written its response by the
    // time this returns — and use the promise only to catch async rejections.
    try {
      const result = handler(req, res) as { then?: unknown; catch?: unknown } | undefined;
      if (result && typeof result.catch === "function") {
        (result as Promise<unknown>).catch((err: unknown) => respond500(res, err));
      }
    } catch (err: unknown) {
      respond500(res, err);
    }
  };
}
