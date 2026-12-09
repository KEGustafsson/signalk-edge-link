#!/usr/bin/env node
"use strict";

import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { migrateConfig } from "../scripts/migrate-config";

/** Abort a management request that gets no response. */
const REQUEST_TIMEOUT_MS = 30000;

function printHelp(): void {
  console.log(`Signal K Edge Link CLI

Usage:
  edge-link-cli migrate-config <input.json> [output.json]
  edge-link-cli instances list [--baseUrl=<url>] [--token=<token>] [--state=<value>] [--limit=<n>] [--page=<n>] [--format=json|table]
  edge-link-cli instances show <id> [--baseUrl=<url>] [--token=<token>] [--format=json|table]
  edge-link-cli instances create --config <path.json> [--baseUrl=<url>] [--token=<token>]
  edge-link-cli instances update <id> --patch '{"key":"value"}' [--baseUrl=<url>] [--token=<token>]
  edge-link-cli instances delete <id> [--baseUrl=<url>] [--token=<token>]
  edge-link-cli bonding status [--baseUrl=<url>] [--token=<token>] [--format=json|table]
  edge-link-cli bonding update --patch '{"rttThreshold":300}' [--baseUrl=<url>] [--token=<token>]
  edge-link-cli status [--baseUrl=<url>] [--token=<token>] [--format=json|table]

Commands:
  migrate-config     Convert legacy flat plugin config to connections[] format
  instances list     Print instance summaries from GET /instances
  instances show     Print one instance from GET /instances/:id
  instances create   Create a new instance via POST /instances
  instances update   Update an instance via PUT /instances/:id
  instances delete   Delete an instance via DELETE /instances/:id
  bonding status     Print bonding summary from GET /bonding
  bonding update     Update bonding settings via POST /bonding
  status             Print aggregated status from GET /status; exits 2 when any
                     instance is unhealthy

Token:
  Prefer the SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN environment variable: a token
  given as --token=<token> is visible to other local users in the process list
  and is kept in shell history.
  --token-file <path>  Read the token from a file (surrounding whitespace removed)
  --token -            Read the token from standard input
`);
}

/** Flags that take a value, so `--flag value` also consumes the next argument. */
const VALUE_FLAGS = new Set([
  "--baseUrl",
  "--token",
  "--token-file",
  "--format",
  "--state",
  "--limit",
  "--page",
  "--config",
  "--patch"
]);

/**
 * The first argument after the subcommand that is neither a flag nor a flag's
 * value. Reading args[1] blindly sent `instances show --token=SECRET id` as
 * GET /instances/--token%3DSECRET, putting the token in the URL.
 */
function getPositionalArg(args: string[]): string | null {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && VALUE_FLAGS.has(arg) && args[i + 1] !== undefined) {
        if (!args[i + 1].startsWith("--")) {
          i++;
        }
      }
      continue;
    }
    return arg;
  }
  return null;
}

function getArgValue(args: string[], flag: string, fallback: string | null = null): string | null {
  const matched = args.find((arg) => arg.startsWith(`${flag}=`));
  if (matched) {
    return matched.slice(flag.length + 1);
  }
  const index = args.indexOf(flag);
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith("--")) {
    return args[index + 1];
  }
  return fallback;
}

function parseJsonArg(raw: string | null, label: string): any {
  if (!raw) {
    throw new Error(`${label} is required`);
  }
  try {
    return JSON.parse(raw);
  } catch (_err) {
    throw new Error(`${label} must be valid JSON`);
  }
}

function normalizeToken(value: any): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower === "undefined" || lower === "null") {
    return null;
  }

  return trimmed;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface TokenSources {
  readStdin?: () => Promise<string>;
  readFile?: (filePath: string) => Promise<string>;
}

/**
 * Whether `flag` is given (bare or as `flag=value`), and its operand: null when
 * a bare flag is last or followed by another option.
 */
function getOption(args: string[], flag: string): { present: boolean; value: string | null } {
  const matched = args.find((arg) => arg.startsWith(`${flag}=`));
  if (matched !== undefined) {
    return { present: true, value: matched.slice(flag.length + 1) };
  }
  const index = args.indexOf(flag);
  if (index < 0) {
    return { present: false, value: null };
  }
  const next = args[index + 1];
  return { present: true, value: next !== undefined && !next.startsWith("--") ? next : null };
}

/**
 * Token from --token-file, --token (`-` reads stdin), then the environment
 * variable. Either option without a value, both options together, and a token
 * file or stdin that yields nothing are errors rather than a silent
 * fall-through to the environment or an unauthenticated request. The
 * environment variable is used only when neither option is given.
 */
async function getManagementTokenArg(
  args: string[],
  sources: TokenSources = {}
): Promise<string | null> {
  const tokenFileOpt = getOption(args, "--token-file");
  const tokenOpt = getOption(args, "--token");
  if (tokenFileOpt.present && tokenOpt.present) {
    throw new Error("Use only one of --token and --token-file");
  }
  const tokenFile = tokenFileOpt.value?.trim() ? tokenFileOpt.value : null;
  if (tokenFileOpt.present && tokenFile === null) {
    throw new Error("--token-file requires a path");
  }
  const rawToken = tokenOpt.value;
  if (tokenOpt.present && rawToken !== "-" && normalizeToken(rawToken) === null) {
    throw new Error("--token requires a token (or - to read it from standard input)");
  }

  if (tokenFile !== null) {
    const read = sources.readFile || ((p: string) => fs.readFile(p, "utf8"));
    const token = normalizeToken(await read(path.resolve(process.cwd(), tokenFile)));
    if (!token) {
      throw new Error("--token-file is empty");
    }
    return token;
  }

  if (rawToken === "-") {
    const token = normalizeToken(await (sources.readStdin || readAllStdin)());
    if (!token) {
      throw new Error("--token - read no token from standard input");
    }
    return token;
  }

  const argToken = normalizeToken(rawToken);
  if (argToken) {
    return argToken;
  }

  return normalizeToken(process.env.SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN);
}

function parseFormat(args: string[]): string {
  const format = getArgValue(args, "--format", "json");
  if (format !== "json" && format !== "table") {
    throw new Error("--format must be 'json' or 'table'");
  }
  return format;
}

function toText(value: any): string {
  if (value === null || value === undefined) {
    return "-";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

interface TableColumn {
  header: string;
  value: (row: any) => any;
}

function printTable(rows: any[], columns: TableColumn[]): void {
  if (!Array.isArray(rows) || rows.length === 0) {
    console.log("(no rows)");
    return;
  }

  const widths = columns.map((col) => col.header.length);
  const cells = rows.map((row) =>
    columns.map((col, i) => {
      const text = toText(col.value(row));
      widths[i] = Math.max(widths[i], text.length);
      return text;
    })
  );

  const headerLine = columns.map((col, i) => col.header.padEnd(widths[i])).join("  ");
  const dividerLine = widths.map((w) => "-".repeat(w)).join("  ");

  console.log(headerLine);
  console.log(dividerLine);
  for (const row of cells) {
    console.log(row.map((cell, i) => cell.padEnd(widths[i])).join("  "));
  }
}

function printInstances(data: any, format: string): void {
  const rows = Array.isArray(data)
    ? data
    : Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.instances)
        ? data.instances
        : [];

  if (format === "table") {
    printTable(rows, [
      { header: "id", value: (r) => r.id },
      { header: "name", value: (r) => r.name },
      { header: "state", value: (r) => r.state || r.status },
      { header: "protocol", value: (r) => r.protocolVersion },
      { header: "link", value: (r) => r.currentLink },
      { header: "deltasSent", value: (r) => r.metrics && r.metrics.deltasSent }
    ]);
    if (data && data.pagination && typeof data.pagination === "object") {
      const { page, totalPages, total } = data.pagination;
      console.log(`page ${page || 1}/${totalPages || 0} (total ${total || 0})`);
    }
    return;
  }

  console.log(JSON.stringify(data, null, 2));
}

function printBonding(data: any, format: string): void {
  if (format === "table" && data && Array.isArray(data.instances)) {
    printTable(data.instances, [
      { header: "id", value: (r) => r.id },
      { header: "enabled", value: (r) => r.enabled },
      { header: "activeLink", value: (r) => r.state && r.state.activeLink },
      { header: "switches", value: (r) => r.state && r.state.switchCount }
    ]);
    return;
  }

  console.log(JSON.stringify(data, null, 2));
}

function parsePositiveInt(value: any, label: string): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  // parseInt would silently accept "12abc" as 12; require the whole argument to
  // be digits so a typo is reported rather than quietly reinterpreted.
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${label} must be a positive integer`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return n;
}

function buildInstancesListEndpoint(args: string[]): string {
  const params = new URLSearchParams();

  const state = getArgValue(args, "--state", null);
  if (typeof state === "string" && state.trim()) {
    params.set("state", state.trim());
  }

  const limit = parsePositiveInt(getArgValue(args, "--limit", null), "--limit");
  if (limit !== null) {
    params.set("limit", String(limit));
  }

  const page = parsePositiveInt(getArgValue(args, "--page", null), "--page");
  if (page !== null) {
    params.set("page", String(page));
  }

  const query = params.toString();
  return query ? `/instances?${query}` : "/instances";
}

function printStatus(data: any, format: string): void {
  if (format === "table" && data && Array.isArray(data.instances)) {
    printTable(data.instances, [
      { header: "id", value: (r) => r.id },
      { header: "name", value: (r) => r.name },
      { header: "healthy", value: (r) => r.healthy },
      { header: "status", value: (r) => r.status },
      { header: "lastError", value: (r) => r.lastError }
    ]);
    return;
  }

  console.log(JSON.stringify(data, null, 2));
}

type RequestJsonFn = (
  baseUrl: string,
  endpoint: string,
  options?: { method?: string; body?: any; token?: string | null }
) => Promise<any>;

function createRequestJson(): RequestJsonFn {
  let plaintextTokenWarned = false;
  return function requestJson(
    baseUrl: string,
    endpoint: string,
    options: { method?: string; body?: any; token?: string | null } = {}
  ): Promise<any> {
    const { method = "GET", body, token } = options;
    // Endpoints are absolute paths; `new URL(endpoint, baseUrl)` would drop the
    // base URL's /plugins/signalk-edge-link prefix, so append instead.
    const url = new URL(baseUrl.replace(/\/+$/, "") + endpoint);
    const transport = url.protocol === "https:" ? https : http;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {};
      if (payload) {
        headers["content-type"] = "application/json";
        headers["content-length"] = payload.length;
      }
      if (token) {
        headers["x-edge-link-token"] = token;
        headers.authorization = `Bearer ${token}`;
        // Warn (once) when sending the token in cleartext to a non-local host.
        const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
        if (url.protocol === "http:" && !isLocal && !plaintextTokenWarned) {
          plaintextTokenWarned = true;
          process.stderr.write(
            `Warning: sending management token in cleartext over http:// to ${url.hostname}. ` +
              "Use https:// or an SSH tunnel for remote hosts.\n"
          );
        }
      }

      const req = transport.request(
        url,
        {
          method,
          headers: Object.keys(headers).length > 0 ? headers : undefined
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode! < 200 || res.statusCode! >= 300) {
              reject(new Error(`Request failed (${res.statusCode}): ${rawBody || endpoint}`));
              return;
            }
            if (!rawBody) {
              resolve({});
              return;
            }
            try {
              resolve(JSON.parse(rawBody));
            } catch (_err) {
              reject(new Error(`Invalid JSON response from ${endpoint}`));
            }
          });
        }
      );

      // Without a timeout the CLI blocks forever against a host that accepts
      // the connection but never answers (a hung server, a silently dropping
      // firewall), with no output and no way out but Ctrl-C.
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        req.destroy(
          new Error(`Request to ${url.host}${url.pathname} timed out after ${REQUEST_TIMEOUT_MS}ms`)
        );
      });

      req.on("error", reject);
      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  };
}

async function runMigrateConfig(args: string[]): Promise<void> {
  const inputPath = args[0];
  const outputPath = args[1] || inputPath;

  if (!inputPath) {
    throw new Error("migrate-config requires <input.json>");
  }

  const absoluteIn = path.resolve(process.cwd(), inputPath);
  const absoluteOut = path.resolve(process.cwd(), outputPath);

  const raw = await fs.readFile(absoluteIn, "utf8");
  const migrated = migrateConfig(JSON.parse(raw));

  await fs.writeFile(absoluteOut, `${JSON.stringify(migrated, null, 2)}\n`, "utf8");
  const count = Array.isArray(migrated.connections) ? migrated.connections.length : 0;
  console.log(
    `Migrated config written to ${absoluteOut} (${count} connection${count === 1 ? "" : "s"})`
  );
}

async function runInstancesCommand(
  args: string[],
  requestJson: RequestJsonFn,
  tokenSources: TokenSources
): Promise<void> {
  const sub = args[0];
  const baseUrl = getArgValue(
    args,
    "--baseUrl",
    "http://localhost:3000/plugins/signalk-edge-link"
  )!;
  const token = await getManagementTokenArg(args, tokenSources);

  if (sub === "list") {
    const format = parseFormat(args);
    const endpoint = buildInstancesListEndpoint(args);
    const data = await requestJson(baseUrl, endpoint, { token });
    printInstances(data, format);
    return;
  }

  if (sub === "show") {
    const id = getPositionalArg(args);
    if (!id) {
      throw new Error("instances show requires <id>");
    }
    const format = parseFormat(args);
    const data = await requestJson(baseUrl, `/instances/${encodeURIComponent(id)}`, { token });
    if (format === "table") {
      printInstances([data], format);
    } else {
      // `instances show` documents "Print one instance"; wrapping in an array
      // for the JSON output made it print a one-element list instead.
      console.log(JSON.stringify(data, null, 2));
    }
    return;
  }

  if (sub === "create") {
    const configPath = getArgValue(args, "--config");
    if (!configPath) {
      throw new Error("instances create requires --config <path.json>");
    }
    const payload = JSON.parse(await fs.readFile(path.resolve(process.cwd(), configPath), "utf8"));
    const data = await requestJson(baseUrl, "/instances", { method: "POST", body: payload, token });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === "update") {
    const id = getPositionalArg(args);
    if (!id) {
      throw new Error("instances update requires <id>");
    }
    const patch = parseJsonArg(getArgValue(args, "--patch"), "--patch");
    const data = await requestJson(baseUrl, `/instances/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: patch,
      token
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === "delete") {
    const id = getPositionalArg(args);
    if (!id) {
      throw new Error("instances delete requires <id>");
    }
    const data = await requestJson(baseUrl, `/instances/${encodeURIComponent(id)}`, {
      method: "DELETE",
      token
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  throw new Error("instances command expects list/show/create/update/delete");
}

async function runBondingCommand(
  args: string[],
  requestJson: RequestJsonFn,
  tokenSources: TokenSources
): Promise<void> {
  const sub = args[0];
  const baseUrl = getArgValue(
    args,
    "--baseUrl",
    "http://localhost:3000/plugins/signalk-edge-link"
  )!;
  const token = await getManagementTokenArg(args, tokenSources);

  if (sub === "status") {
    const format = parseFormat(args);
    const data = await requestJson(baseUrl, "/bonding", { token });
    printBonding(data, format);
    return;
  }

  if (sub === "update") {
    const patch = parseJsonArg(getArgValue(args, "--patch"), "--patch");
    const data = await requestJson(baseUrl, "/bonding", { method: "POST", body: patch, token });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  throw new Error("bonding command expects 'status' or 'update'");
}

/** Exit code for `status` when at least one instance is unhealthy. */
const EXIT_UNHEALTHY = 2;

async function runStatusCommand(
  args: string[],
  requestJson: RequestJsonFn,
  tokenSources: TokenSources
): Promise<number> {
  const baseUrl = getArgValue(
    args,
    "--baseUrl",
    "http://localhost:3000/plugins/signalk-edge-link"
  )!;
  const format = parseFormat(args);
  const token = await getManagementTokenArg(args, tokenSources);
  const data = await requestJson(baseUrl, "/status", { token });
  printStatus(data, format);
  const healthy = data && data.healthyInstances;
  const total = data && data.totalInstances;
  return typeof healthy === "number" && typeof total === "number" && healthy < total
    ? EXIT_UNHEALTHY
    : 0;
}

async function main(
  argv: string[] = process.argv.slice(2),
  deps: { requestJson?: RequestJsonFn } & TokenSources = {}
): Promise<number> {
  const [command, ...args] = argv;
  const requestJson = deps.requestJson || createRequestJson();
  const tokenSources: TokenSources = { readStdin: deps.readStdin, readFile: deps.readFile };

  if (!command || command === "-h" || command === "--help" || command === "help") {
    printHelp();
    return 0;
  }

  if (command === "migrate-config") {
    await runMigrateConfig(args);
    return 0;
  }

  if (command === "instances") {
    await runInstancesCommand(args, requestJson, tokenSources);
    return 0;
  }

  if (command === "bonding") {
    await runBondingCommand(args, requestJson, tokenSources);
    return 0;
  }

  if (command === "status") {
    return runStatusCommand(args, requestJson, tokenSources);
  }

  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  );
}

export { main, createRequestJson, printTable, parseFormat, getManagementTokenArg };
