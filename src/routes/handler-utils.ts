"use strict";

/**
 * Shared route-handler plumbing.
 *
 * @module routes/handler-utils
 */

import { loadConfigFileSafe } from "../foundation/config-io";
import type { RouteHandler, RouteRequest, RouteResponse } from "./types";

/**
 * Read a runtime config file for a GET route: `{}` when it does not exist yet,
 * a thrown error when it cannot be read or is not JSON, so a corrupt file is
 * reported instead of being served as an empty config.
 */
export async function readRuntimeConfigFile(filePath: string): Promise<unknown> {
  const result = await loadConfigFileSafe(filePath);
  if (result.status === "ok") {
    return result.data ?? {};
  }
  if (result.status === "not_found") {
    return {};
  }
  throw new Error(`${result.status}: ${result.message}`);
}

/**
 * Apply a just-saved runtime file to the running connection instead of waiting
 * for the file watcher, which can lag after an atomic rename. Returns false
 * when the connection did not confirm the file was applied (load failed,
 * subscription waiting for a retry, connection not running); the file stays
 * saved either way.
 */
export async function applySavedRuntimeFile(
  bundle: { reloadRuntimeFile?: (filename: string) => Promise<boolean> },
  filename: string
): Promise<boolean> {
  if (typeof bundle.reloadRuntimeFile !== "function") {
    return false;
  }
  try {
    return await bundle.reloadRuntimeFile(filename);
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
