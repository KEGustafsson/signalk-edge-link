# Signal K Edge Link — Management Tools

> Management API authentication and CLI operations.

---

## Authentication

Management endpoints require a token when one is configured. Sources, highest precedence first:

1. Environment variable `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN`
2. Plugin setting `managementApiToken`

The environment variable must be set for the Signal K server process before it starts; exporting it in your own shell only gives the `curl` examples below the value. Once the server has a token, a request without one returns HTTP 401.

```bash
export SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN="your-long-random-token"

# X-Edge-Link-Token header (recommended)
curl -H "X-Edge-Link-Token: $SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN" http://localhost:3000/plugins/signalk-edge-link/status

curl -H "Authorization: Bearer $SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN" http://localhost:3000/plugins/signalk-edge-link/status
```

`X-Management-Token` is accepted as a legacy header. Tokens are compared with a timing-safe SHA-256 digest comparison.

With no token configured, requests are allowed as open access. Setting `requireManagementApiToken: true` (or `SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN=true`) makes endpoints fail closed with HTTP 403 until a token is configured; an unrecognised value for either is treated as `true`. If the auth configuration cannot be read, requests are denied.

Once a token is configured, every route requires it, including the read-only ones that dashboards and scrapers poll (`/metrics`, `/network-metrics`, `/prometheus`, `/status`, `/monitoring/*`). Update anything that polls the plugin, Prometheus scrape configs included; see [metrics.md](metrics.md#prometheus-scrape-configuration).

### HTTP error codes

| Code | Meaning                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 401  | Invalid or missing token                                                                                                                 |
| 403  | Token required but not configured (`requireManagementApiToken: true`)                                                                    |
| 429  | Rate limit exceeded (120 req/min/IP), or 10 wrong tokens from one source within 60 s ([budget](#failed-token-budget-and-denial-logging)) |
| 503  | Plugin not started                                                                                                                       |

Full list: [api-reference.md](api-reference.md#conventions).

### Failed-token budget and denial logging

How these protect the management API is in [security.md](security.md#management-api-security). The limits:

- A source that presents 10 wrong tokens within 60 s gets `429 Too many failed authentication attempts, please try again later` on every management request for the rest of that 60 s window, a correct token included. Any spelling of an IPv4-mapped address (`::ffff:192.0.2.7`, `0:0:0:0:0:ffff:c000:207`) counts as its IPv4 address. The same address resolution as the general 120 requests/min limit applies, including the `trust proxy` handling. These refusals count in the auth telemetry as reason `auth_rate_limited`.
- Failed-auth counts are kept for at most 10,000 sources. While all 10,000 counts are within their window, every other source shares one budget of 10 wrong tokens per 60 s, and once that is spent each of them gets the same `429` until it resets. While that shared budget is within its window, those sources keep counting against it even if other counts expire.
- A denied request is logged as `[management-api] denied request from <address> action=<action> reason=<reason>`, at most once per minute per source; the next line for that source adds how many denials it left out. Log spacing is kept for at most 10,000 sources and a source's record is never dropped within its minute; a record dropped after it, to make room, first logs `[management-api] <n> more denied from <source> since the last report` if it left denials out.
- While all 10,000 log records are within their minute, every other source shares one line per minute, which adds how many denials from untracked sources it left out. While that shared line is within its minute, those sources stay on it even if other records expire.

---

## Web UI Token Injection

The web UI's `apiFetch` checks token sources in this order:

1. `window.__EDGE_LINK_AUTH__.token` — server-side injection (preferred)
2. URL query parameter `?edgeLinkToken=<token>` — **disabled by default.** Tokens in URLs leak via browser history, proxy logs and `Referer` headers, so this source is ignored unless `includeTokenInQuery: true` is set. Dev/debug only.
3. `localStorage.getItem("signalkEdgeLinkManagementToken")`: written by the token form the configuration panel and dashboard show after a 401/403, and by saving a new **Management API Token** in the panel. See [web-ui.md](web-ui.md#management-token-in-the-browser).

```javascript
window.__EDGE_LINK_AUTH__ = {
  token: "your-token",
  headerMode: "both" // "both" | "authorization" | "x-edge-link-token"
};
```

`headerMode` picks the headers sent: `both` (default), `authorization` (Bearer only) or `x-edge-link-token`. `queryParam` and `localStorageKey` override the query parameter and storage key names.

---

## CLI Tool

`edge-link-cli` (run as `npm run cli --`) wraps the instance, bonding and status endpoints. Common options:

| Option                 | Default                                                     |
| ---------------------- | ----------------------------------------------------------- |
| `--baseUrl=<url>`      | `http://localhost:3000/plugins/signalk-edge-link`           |
| `--token=<token>`      | `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN`                        |
| `--token-file <path>`  | Read the token from a file; whitespace around it is removed |
| `--token -`            | Read the token from standard input                          |
| `--format=json\|table` | `json` (list/show/status commands)                          |

Prefer the `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` environment variable or `--token-file`: a token passed as `--token=<token>` is visible to other local users in the process list and stays in shell history. `--token` and `--token-file` cannot be combined, and either option without a value, an empty token file or empty standard input is an error; the environment variable is read only when neither option is given. The `<id>` of `instances show|update|delete` is the first argument that is not an option or an option's value, so options may come before or after it.

The CLI sends the token in both `X-Edge-Link-Token` and `Authorization: Bearer`, and warns on stderr when sending it over `http://` to a non-local host.

Exit codes: `0` on success, `1` on an error (bad arguments, a failed request), and `2` from `status` when `healthyInstances` is less than `totalInstances`, so a cron job or health check can act on it.

```bash
# Instances (GET/POST/PUT/DELETE /instances)
npm run cli -- instances list --state=Connected --limit=10 --page=1 --format=table
npm run cli -- instances show vessel-client --format=table
npm run cli -- instances create --config ./my-connection.json
npm run cli -- instances update vessel-client --patch '{"udpAddress":"10.0.0.2"}'
npm run cli -- instances delete vessel-client

# Bonding (GET/POST /bonding)
npm run cli -- bonding status --format=table
npm run cli -- bonding update --patch '{"rttThreshold":300}'

# Aggregated status (GET /status); exit code 2 when an instance is unhealthy
npm run cli -- status --format=table

# Token from a file or standard input instead of the command line
npm run cli -- status --token-file ~/.config/edge-link/token
pass show edge-link/token | npm run cli -- status --token -
```

`instances update` accepts only the fields listed for [`PUT /instances/:id`](api-reference.md#post-instances-put-instancesid-delete-instancesid); `bonding update` accepts only the fields listed for [`POST /bonding`](api-reference.md#bonding-endpoints).

---

## Config Migration

Convert a legacy flat-object config to the `connections[]` array format. Without an output path the input file is overwritten.

```bash
npm run migrate:config -- old-config.json new-config.json
```

---

## Auth Telemetry

`GET /status` and `GET /metrics` include a `managementAuth` block **only when a management token is configured** (`managementApiToken` or `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN`). Fields, reasons and the Prometheus series: [metrics.md](metrics.md#management-api-auth-telemetry).

---

## Related

- Full REST API reference: [api-reference.md](api-reference.md)
- Security hardening: [security.md](security.md)
