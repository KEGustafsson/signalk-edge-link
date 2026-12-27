# Signal K Edge Link — REST API Reference

> **Base path:** `/plugins/signalk-edge-link`  
> **Rate limit:** 120 requests/minute/IP → HTTP 429  
> **API version tracked (current: 5.0.0)** — see CHANGELOG.md for endpoint changes between releases

---

## Conventions

Every route goes through the management-auth check. It requires a token once `managementApiToken` (or `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN`) is set, or when `requireManagementApiToken` or `SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN=true` is on (an unreadable value counts as on); enforcement without a configured token answers `403`. Otherwise requests pass as open access. Token headers and setup: [management-tools.md](management-tools.md#authentication).

The top-level JSON endpoints (`/metrics`, `/network-metrics`, `/monitoring/*`, `/capture*`) report the **first instance** only. Client-only singleton routes (`/config/:filename`, `/congestion`, `/delta-timer`, `/bonding/failover`) use the first **client** instance. `/prometheus`, `/status`, `/bonding`, `/connections` and `/instances` cover all instances. For one connection in a multi-instance setup use [`/connections/:id/...`](#per-connection-endpoints).

Errors are JSON `{ "error": "<message>" }`. `/plugin-config` handler errors also set `"success": false`; auth and rate-limit errors, and `/config/:filename` errors, return the error object alone.

| Code | When                                                                                                                                                                                                                                                                    |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | Validation failure                                                                                                                                                                                                                                                      |
| 401  | Missing or invalid token: `Unauthorized management API request`                                                                                                                                                                                                         |
| 403  | Token required but none configured (`requireManagementApiToken: true`); or a bodyless POST with `Sec-Fetch-Site` other than `same-origin`/`same-site`/`none`                                                                                                            |
| 404  | Instance/connection not found; `Not available in server mode` on client-only routes when no client instance exists                                                                                                                                                      |
| 415  | JSON POST/PUT without `Content-Type: application/json`; bodyless POST (`/capture/start`, `/capture/stop`, `/capture/clear`, `/bonding/failover`, `/connections/:id/bonding/failover`) with a form content type                                                          |
| 429  | Rate limit exceeded: `Too many requests, please try again later`; or 10 wrong tokens from one source within 60 s: `Too many failed authentication attempts, please try again later` ([management-tools.md](management-tools.md#failed-token-budget-and-denial-logging)) |
| 500  | Handler error                                                                                                                                                                                                                                                           |
| 503  | `Plugin not started`; the subsystem the route needs is not initialized; or the auth check could not read the plugin configuration (`Management API temporarily unavailable: unable to read configuration`)                                                              |

### Endpoint index

The auth action is the `action` label in `managementAuth.byAction` and `signalk_edge_link_management_auth_requests_total`.

| Method | Path                          | Auth action                            | Mode   |
| ------ | ----------------------------- | -------------------------------------- | ------ |
| GET    | `/metrics`                    | `metrics.read`                         | Both   |
| GET    | `/network-metrics`            | `network-metrics.read`                 | Both   |
| GET    | `/prometheus`                 | `prometheus.read`                      | Both   |
| GET    | `/sources`                    | `sources.read`                         | Both   |
| GET    | `/paths`                      | `paths.read`                           | Both   |
| GET    | `/config/:filename`           | `config-file.read`                     | Client |
| POST   | `/config/:filename`           | `config-file.update`                   | Client |
| GET    | `/plugin-config`              | `config.read`                          | Both   |
| POST   | `/plugin-config`              | `config.update`                        | Both   |
| GET    | `/plugin-schema`              | `plugin-schema.read`                   | Both   |
| GET    | `/congestion`                 | `congestion.read`                      | Client |
| POST   | `/delta-timer`                | `delta-timer.update`                   | Client |
| GET    | `/bonding`                    | `bonding.read`                         | Both   |
| POST   | `/bonding`                    | `bonding.update`                       | Both   |
| POST   | `/bonding/failover`           | `bonding.failover`                     | Client |
| GET    | `/monitoring/packet-loss`     | `monitoring.read`                      | Both   |
| GET    | `/monitoring/path-latency`    | `monitoring.read`                      | Both   |
| GET    | `/monitoring/retransmissions` | `monitoring.read`                      | Both   |
| GET    | `/monitoring/alerts`          | `monitoring.alerts.read`               | Both   |
| POST   | `/monitoring/alerts`          | `monitoring.alerts.update`             | Both   |
| GET    | `/monitoring/inspector`       | `monitoring.inspector.read`            | Both   |
| GET    | `/monitoring/simulation`      | `monitoring.simulation.read`           | Both   |
| GET    | `/capture`                    | `capture.read`                         | Both   |
| POST   | `/capture/start`              | `capture.update`                       | Both   |
| POST   | `/capture/stop`               | `capture.update`                       | Both   |
| POST   | `/capture/clear`              | `capture.update`                       | Both   |
| GET    | `/capture/export`             | `capture.export`                       | Both   |
| GET    | `/status`                     | `status.read`                          | Both   |
| GET    | `/connections`                | `connections.list`                     | Both   |
| GET    | `/instances`                  | `instances.list`                       | Both   |
| GET    | `/instances/:id`              | `instances.show`                       | Both   |
| POST   | `/instances`                  | `instances.create`                     | Both   |
| PUT    | `/instances/:id`              | `instances.update`                     | Both   |
| DELETE | `/instances/:id`              | `instances.delete`                     | Both   |
| \*     | `/connections/:id/...`        | see [below](#per-connection-endpoints) |        |

---

## Core Data Endpoints

### GET /metrics

Full statistics for the first instance. Top-level keys:

| Key                 | Content                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `uptime`            | `milliseconds`, `seconds`, `formatted` (`"1h 0m 0s"`)                                                                  |
| `mode`              | `"client"` or `"server"`                                                                                               |
| `protocolVersion`   | Configured protocol version (default 1)                                                                                |
| `stats`             | Counters and `errorCounts` — [metrics.md](metrics.md#core-transport-metrics)                                           |
| `status`            | `readyToSend`, `deltasBuffered`                                                                                        |
| `bandwidth`         | Byte/packet counters, rates, `*Formatted` strings, metadata counters, `history` (last 30 samples)                      |
| `pathStats`         | Top 50 paths by bytes, each with `percentage`                                                                          |
| `pathCategories`    | Path category definitions                                                                                              |
| `smartBatching`     | Batching counters; `null` in server mode — [metrics.md](metrics.md#smart-batching-metrics)                             |
| `networkQuality`    | Link quality — [metrics.md](metrics.md#link-quality-metrics); server adds `lastRemoteUpdate`                           |
| `recentErrors`      | Last 10 `{ category, message, timestamp }`                                                                             |
| `lastError`         | `{ message, timestamp, timeAgo }` or `null`                                                                            |
| `sourceReplication` | `{ metrics: { upserts, noops, missingIdentity, conflicts, evictions }, registry: null }`, or `null` without a registry |
| `fleet`             | Fleet counters once fleet sharing has started, else `null` — [metrics.md](metrics.md#fleet-sharing-metrics)            |
| `managementAuth`    | Only when a management token is configured — [metrics.md](metrics.md#management-api-auth-telemetry)                    |

```json
{
  "uptime": { "milliseconds": 3600000, "seconds": 3600, "formatted": "1h 0m 0s" },
  "mode": "client",
  "protocolVersion": 3,
  "stats": { "deltasSent": 12345, "encryptionErrors": 0, "errorCounts": { "udpSend": 0 } },
  "status": { "readyToSend": true, "deltasBuffered": 5 },
  "bandwidth": {
    "bytesOut": 524288,
    "bytesOutRaw": 10485760,
    "rateOut": 145,
    "compressionRatio": 95
  },
  "smartBatching": { "earlySends": 50, "timerSends": 1184, "maxDeltasPerBatch": 6 },
  "networkQuality": { "rtt": 45, "jitter": 12, "linkQuality": 92, "dataSource": "local" },
  "fleet": null
}
```

`GET /connections/:id/metrics` returns these keys for one connection, adds `instanceId`, and never includes `managementAuth`.

`health` is described under [Connection health](#connection-health). `peers` lists who sends to an Advanced (v3) server: one entry for each vessel in contact, and for the last 100 that were. A client that does not say which vessel it is on has an entry for each of its sessions, while they last. `name` is the vessel's name, otherwise the connection ID. It is `null` when the client gave neither. Vessels can share a name. Each entry has `lastSeenMs`, and the `rtt` and `packetLoss` it currently reports. The list holds no addresses and is empty everywhere else.

### GET /network-metrics

`networkQuality` for the first instance plus `timestamp`: `rtt`, `jitter`, `packetLoss`, `retransmissions`, `queueDepth`, `retransmitRate`, `acksSent`, `naksSent`, `activeLink`, `dataSource` (`"local"` or `"remote-client"`), `linkQuality`, and on a server `lastRemoteUpdate`.

`rtt`, `jitter` and `linkQuality` are **absent**, not zero, until the link has been measured (a client's first timed ACK; on a server, client telemetry carrying an RTT). A Basic (v1) client gets no ACKs, so they stay absent; its RTT is the ping result in `networking.modem.<instanceId>.rtt` ([metrics.md](metrics.md#signal-k-paths-published)), published only when the config sets `protocolVersion: 1` explicitly; a config that omits the field still runs v1 but does not publish it. The same gate applies to `networkQuality` in `/metrics` and to the `signalk_edge_link_rtt_milliseconds`, `signalk_edge_link_jitter_milliseconds` and `signalk_edge_link_link_quality_score` series in `/prometheus`. Other fields may also be absent; see [metrics.md](metrics.md#link-quality-metrics).

### GET /sources

Server source-replication registry. Uses the first server instance with a registry, else the first instance; without a registry it returns `{ "schemaVersion": 1, "size": 0, "sources": [], "legacy": { "byLabel": {}, "bySourceRef": {} } }`. Field definitions: [metrics.md](metrics.md#source-replication-metrics).

```json
{
  "schemaVersion": 1,
  "size": 1,
  "sources": [
    {
      "identity": { "label": "N2K depth", "type": "NMEA2000" },
      "firstSeenAt": "2026-04-27T00:00:00.000Z",
      "lastSeenAt": "2026-04-27T00:00:01.000Z",
      "provenance": { "lastUpdatedBy": "source" },
      "metadata": {}
    }
  ]
}
```

### GET /paths

Path dictionary: `total` is the number of dictionary entries, e.g. `{ "total": <n>, "categories": { "navigation": { "prefix": "navigation.", "paths": ["navigation.position", "..."] } } }`.

---

## Configuration Endpoints

| Endpoint                 | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /config/:filename`  | Read `delta_timer.json`, `subscription.json` or `sentence_filter.json`. Other names → `400 Invalid filename`. `404 Not available in server mode` when there is no client connection; `503 Plugin not fully initialized` while its config files are not set up; a file not written yet, or one that holds `null`, reads as `{}`; a file that cannot be read or is not valid JSON returns `500 Failed to read configuration file`. The `ETag` header names this file and the content that was read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /config/:filename` | Write one of those files (JSON body, validated per file; `sentence_filter.json` requires the `excludedSentences` array) and apply it to the running connection at once. Returns `{ "success": true, "applied": true }`; `applied` is `false` when the connection did not confirm that it uses what was written: it could not load the file, its subscription failed and waits for a retry, it is not running, or it read what somebody else wrote to the file at the same moment. With an `If-Match` header holding the `ETag` of a read or an earlier write of this file, the write replaces only that version: if the file holds something else by now, the answer is `412` and nothing is written. The header has no effect on a file that is no valid JSON any more, and an edit made directly to the file during the save can go unnoticed. Without the header, the write replaces whatever is there. `409` means that the connection was stopped or restarted before the file could be written, and nothing is written either. If both apply, the answer is `412`. If the connection stops while the file is being written, the file is written all the same, for its next start, and `applied` is `false`. |
| `GET /plugin-config`     | `{ "success": true, "configuration": {...} }` with every `secretKey` and `managementApiToken` replaced by `[redacted]`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /plugin-config`    | Replace the whole plugin configuration (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /plugin-schema`     | `{ "schema": <RJSF schema>, "currentMode": "client" \| "server" \| "unknown" }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### POST /plugin-config

Body: `{ "connections": [...] }` (at least one entry) or a single legacy connection object with top-level `serverType`. Each connection is validated; rules: [configuration-reference.md](configuration-reference.md#validation-rules). A connection without `connectionId` gets one generated. Two connections with the same `connectionId` (for example a block copied in the JSON editor) return `400` naming both indexes; remove the copy, or give it a new `connectionId` and its own `secretKey`, since a `[redacted]` key is restored by `connectionId`.

| Field                       | Handling                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secretKey: "[redacted]"`   | Keeps the stored key, matched by `connectionId`. Send back the `connectionId` from `GET /plugin-config`: name/serverType/udpPort only matches a stored connection that has no `connectionId`. `400` if no stored key matches                |
| `managementApiToken`        | Omitted or `[redacted]` keeps the stored token; a non-empty string replaces it; `""` clears it. A whitespace-only string is stored but counts as no token, so the API stays open unless the env token or `requireManagementApiToken` is set |
| `requireManagementApiToken` | A boolean replaces it; otherwise any stored value is kept, including a string such as `"true"`, so a save that omits the flag or clears the token cannot relax enforcement                                                                  |
| `schemaVersion`             | Integer from 1 to the current version, else `400`; omitted keeps the stored value                                                                                                                                                           |

```json
{
  "success": true,
  "message": "Configuration saved. Plugin restarting...",
  "restarting": true,
  "switchedOff": false,
  "managementTokenFromEnvironment": false
}
```

`managementTokenFromEnvironment` is `true` when `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` is set, so the saved `managementApiToken` is not the token the server enforces. Only whether it is set is reported, never its value. The web panel uses it to keep the browser's working token instead of replacing it with the saved one.

The config is saved first; after that, a running plugin restarts with it. When saving fails, the response is `500 Failed to save configuration`, nothing is stored, and the plugin goes on as before. Without a save handler: `503`.

`message` says what happened and what to do:

| `restarting` | `switchedOff` | Meaning                                                                                                                                                                                                                                                                                                    |
| ------------ | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`       | `false`       | The plugin restarts with the saved config. The [status of the connections](#connection-health) shows whether they start.                                                                                                                                                                                   |
| `false`      | `true`        | The plugin is switched off and stays off.                                                                                                                                                                                                                                                                  |
| `false`      | `false`       | The plugin runs on with its previous config: there is no restart handler, or it failed and the log of the server has the error. Restart the plugin before another change: `/instances` starts from the config that runs. A new `managementApiToken` counts after the restart; in the other cases, at once. |

---

## Congestion Control Endpoints

### GET /congestion

Congestion-control state of the first client instance. Fields: [congestion-control.md](congestion-control.md).

### POST /delta-timer

Set the delta timer manually (`value`, range as for `delta_timer.json` in [runtime files](configuration-reference.md#runtime-configuration-files-hot-reload)) or return to automatic control.

```json
{ "value": 500 }
```

Response: `{ "deltaTimer": 500, "mode": "manual" }`; the running batch timer restarts with the new value, as on a `delta_timer.json` reload. `{ "mode": "auto" }` returns `{ "deltaTimer": <current>, "mode": "auto" }`, or `409` when the connection's `congestionControl.enabled` is off, because nothing would then adjust the timer. A non-number `value` or one outside the range returns `400`.

---

## Bonding Endpoints

| Endpoint                 | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /bonding`           | `{ totalInstances, bondingEnabledInstances, instances: [{ id, name, enabled, state }] }`; `state` is the bonding state ([bonding.md](bonding.md#monitoring-and-manual-control)) or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /bonding`          | Update failover thresholds on every bonding-enabled instance. Keys: `rttThreshold`, `lossThreshold`, `healthCheckInterval`, `failbackDelay`, `heartbeatTimeout`. Each value is converted with `Number()`, so numeric strings are accepted, and must lie in the range connection validation applies to `bonding.failover` ([configuration-reference.md](configuration-reference.md#connection-bonding-client-advancedv3-only)), for example `heartbeatTimeout` 1000–30000; `null` and `""` become `0` and fail every range. In memory only; `healthCheckInterval` does not restart the running probe timer ([bonding.md](bonding.md#monitoring-and-manual-control)). Other keys or values → `400`; no bonding instance → `503`. |
| `POST /bonding/failover` | Toggle primary ↔ backup on the first client instance. No body. Does not check the other link's health, so switching to a link that is down interrupts delivery; check `GET /bonding` first. `503` when bonding is not enabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`POST /bonding` response: `{ "success": true, "updated": { "rttThreshold": 300 }, "instances": [{ "id": "...", "thresholds": {...} }] }`.

`POST /bonding/failover` response:

```json
{ "success": true, "activeLink": "backup", "links": { "primary": {}, "backup": {} } }
```

---

## Monitoring Endpoints

| Endpoint                          | Query                                 | Response                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /monitoring/packet-loss`     | —                                     | `heatmap[]` of `{ timestamp, total, lost, lossRate }` (up to 60 buckets of 5 s; a bucket is created only when packets are recorded and is not expired by age, so after an idle period it can hold older data); `summary` with `overallLossRate`, `maxLossRate`, `trend` (`stable`, `improving`, `worsening`) |
| `GET /monitoring/path-latency`    | `limit` (default 20, 1–1000)          | `paths[]` of `{ path, sampleCount, avg, p50, p95, p99, lastUpdate }`                                                                                                                                                                                                                                         |
| `GET /monitoring/retransmissions` | `limit` (1–1000; default all history) | `chartData[]` of `{ timestamp, rate, retransmitsPerSec, periodPackets, periodRetransmissions }`; `summary` with `avgRate`, `maxRate`, `currentRate`                                                                                                                                                          |
| `GET /monitoring/alerts`          | —                                     | `thresholds` and `activeAlerts` (example below)                                                                                                                                                                                                                                                              |
| `POST /monitoring/alerts`         | —                                     | Update one threshold (below)                                                                                                                                                                                                                                                                                 |
| `GET /monitoring/inspector`       | —                                     | `{ enabled, packetsInspected, clientsConnected }`. A JSON snapshot; there is no WebSocket/live-stream endpoint.                                                                                                                                                                                              |
| `GET /monitoring/simulation`      | —                                     | Always `{ "enabled": false }`; network simulation is a test-harness facility with no runtime toggle.                                                                                                                                                                                                         |

Monitoring trackers, alerts and packet capture exist only on Advanced (v3) client instances. Elsewhere the read routes return empty data (`heatmap: []`, `paths: []`, `chartData: []`, `thresholds: {}`) rather than an error.

```json
{
  "thresholds": {
    "rtt": { "warning": 300, "critical": 800 },
    "packetLoss": { "warning": 0.03, "critical": 0.1 }
  },
  "activeAlerts": {
    "rtt": { "metric": "rtt", "level": "warning", "value": 350, "threshold": 300 }
  }
}
```

### POST /monitoring/alerts

```json
{ "metric": "rtt", "warning": 200, "critical": 600 }
```

`metric` must be one of `rtt`, `packetLoss`, `retransmitRate`, `jitter`, `queueDepth`. At least one of `warning`/`critical` (finite numbers) is required, and the effective `warning` must not exceed `critical`. The effective pair must also pass the [alert threshold ranges](configuration-reference.md#alert-thresholds-client-advancedv3-only) that connection validation applies (ratio metrics 0–1, others > 0); otherwise `400` with the validator's message, such as `alertThresholds.rtt.warning must be > 0`. Response: `{ "success": true, "thresholds": {...} }`. The change applies immediately. The save to plugin options runs 1 second later and the response does not wait for it: a failed save is only logged (`Failed to persist alert thresholds`), and the change is then lost at restart. Default thresholds, cooldown and notification paths: [metrics.md](metrics.md#alerts).

---

## Packet Capture Endpoints

| Endpoint                                     | Behavior                                                                                                                                                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /capture/start` / `POST /capture/stop` | No body. Returns `{ "success": true, "enabled": true \| false }`. Circular buffer of at most 1000 packets.                                                                                                            |
| `GET /capture`                               | `{ "enabled": true, "captured": 500, "dropped": 0, "buffered": 500, "maxPackets": 1000 }`. While capture is not initialized: `{ "enabled": false, "captured": 0, "dropped": 0, "buffered": 0 }`, without `maxPackets` |
| `POST /capture/clear`                        | No body. Empties the buffer and resets `captured` and `dropped`; capture stays on or off as it was. Returns `{ "success": true, ...GET /capture fields }`.                                                            |
| `GET /capture/export`                        | `.pcap` download (`application/vnd.tcpdump.pcap`, libpcap, link type DLT_USER0 = 147), filename `edge-link-capture-<ms>.pcap`; layout below.                                                                          |

Start, stop, clear and export return `503 Packet capture not initialized` when capture is unavailable.

Capture runs on the first connection when it is an Advanced (v3) client; servers have no capture buffer. It records DATA and METADATA packets as first sent, DATA retransmissions (NAK replies and recovery bursts), and every v3 packet received from the configured peer (ACK, NAK, HELLO_ACK and the rest), before authentication is checked. HELLO, heartbeat and bonding probe packets are not recorded.

Each pcap record starts with a fixed 20-byte pseudo-header, followed by the packet as sent or received:

| Bytes | Content                                                                  |
| ----- | ------------------------------------------------------------------------ |
| 0     | Direction: `0` sent, `1` received                                        |
| 1     | Peer address family: `4`, `6`, or `0` when unknown                       |
| 2–3   | Peer UDP port, big-endian                                                |
| 4–19  | Peer address: IPv4 in bytes 4–7, IPv6 in all 16 bytes; zero when unknown |

For a sent packet the recorded peer is the destination the pipeline requested: the configured server address and port, including for a recovery-burst retransmission. A configured hostname is recorded with address family `0`. With bonding enabled the packet is sent over the active link, whose address can differ from the recorded one. In Wireshark, open Preferences → Protocols → DLT_USER → Encapsulations Table, add `User 0 (DLT=147)` with payload protocol `data` and header size `20`; the pseudo-header then shows as a separate field and the packet bytes start at the v3 header ([protocol-v3-spec.md](protocol-v3-spec.md)). Captures before this layout carried a 1-byte direction prefix instead.

---

## Status and Instance Management Endpoints

Token headers accepted: `X-Edge-Link-Token`, `Authorization: Bearer`, `X-Management-Token` (legacy).

### GET /status

Health summary across all instances. `healthy` is the instance's health flag, the same value `GET /connections` reports: false before the instance has started and while its status reports an error, a failure, a stop or a send path that cannot send. `recentErrors` holds the last 5 entries.

```json
{
  "healthyInstances": 1,
  "totalInstances": 1,
  "instances": [
    {
      "id": "shore-server",
      "name": "Shore Server",
      "healthy": true,
      "status": "Server listening on port 4446",
      "lastError": null,
      "lastErrorTime": null,
      "errorCounts": { "udpSend": 0, "encryption": 0 },
      "recentErrors": []
    }
  ],
  "managementAuth": { "total": 42, "allowed": 40, "denied": 2 }
}
```

`managementAuth` is present only when a token is configured. `errorCounts` keys: [metrics.md](metrics.md#error-categories).

### GET /connections

All instances: `[{ id, name, type, port, address, protocolVersion, status, healthy, readyToSend, health }]`, `type` being `"client"` or `"server"`. `address` is where a client sends to; a server has none.

`healthy` is the instance's own flag and is true while a new connection still waits for its peer. To ask whether a connection works, read `health`.

#### Connection health

`health` is the diagnosis the dashboard shows. `GET /metrics` and `GET /connections/:id/metrics` carry it too.

| Field      | Content                                                                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `level`    | `ok`, `idle` (nothing wrong, nothing moving), `attention` or `down`                                                                                   |
| `headline` | What the dashboard shows: for example `Sending data`, or the title of the first finding when `level` is not `ok`                                      |
| `checks`   | `running`, `contact` and `data`, in that order, each with a `label` and a `state`: `pass`, `waiting`, `fail`, or `unknown` when this side cannot tell |
| `findings` | Most severe first, each with `code`, `severity`, `title`, `detail` and `steps`. A finding with severity `info` does not affect `level`                |

Match on `level`, on a check's `id` and `state`, and on a finding's `code`. The texts are for people and may change.

### GET /instances

Query: `state` (case-insensitive exact match on the whole status string, so `Server` does not match `Server listening on port 4446`), `limit`, `page` (decimal digits only, a positive safe integer; `0`, `1.0`, `1e2` and `-1` return `400`). Without `limit` the response is a plain array; with `limit` it is `{ items, pagination: { page, limit, total, totalPages } }`.

```json
[
  {
    "id": "shore-server",
    "name": "Shore Server",
    "protocolVersion": 3,
    "state": "Server listening on port 4446",
    "currentLink": "primary",
    "metrics": {
      "deltasSent": 0,
      "deltasReceived": 1234,
      "udpSendErrors": 0,
      "duplicatePackets": 0
    }
  }
]
```

### GET /instances/:id

One instance: `id`, `name`, `mode`, `protocolVersion`, `state`, `readyToSend`, `currentLink`, `network` (`rtt`, `jitter`, `packetLoss`, `retransmissions`, `queueDepth`, `dataSource`), `metrics` (as in `/instances`), `bonding` (bonding state, or `{ "enabled": false }`), and `config` with `secretKey` and `managementApiToken` shown as `[redacted]`. `404` if the id is unknown.

`network.rtt` and `network.jitter` are absent until the link has been measured, as on `/network-metrics`.

### POST /instances, PUT /instances/:id, DELETE /instances/:id

Each change rewrites `connections[]` and restarts the plugin. Success: `{ "success": true }` (`201` for POST, `200` otherwise).

| Endpoint                | Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /instances`       | Full connection object; `name` required, a `connectionId` already in use → `400`, plus `serverType`, `udpPort`, `secretKey` (client: `udpAddress`; v1 client, the default without `protocolVersion`: also `testAddress`, `testPort`). Server ports must be unique. Full rules: [configuration-reference.md](configuration-reference.md#validation-rules).                                                                                                                                                                                                                      |
| `PUT /instances/:id`    | Patch with at least one of `name`, `protocolVersion`, `useMsgpack`, `usePathDictionary`, `enableNotifications`, `udpAddress`, `helloMessageSender`, `reliability`, `congestionControl`, `bonding`, `alertThresholds`. `serverType`, `udpPort`, `secretKey` and any other field (including `testAddress`, `testPort`, `pingIntervalTime`) → `400`; change those through `POST /plugin-config`. The patch merges only top-level fields: a nested object such as `congestionControl` replaces the stored one, so send it complete (for example `enabled` along with `targetRTT`). |
| `DELETE /instances/:id` | `400 At least one instance must remain configured` when deleting the last instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Errors: `400` validation, `404` unknown id, `503 Runtime restart handler unavailable`, `500 Internal server error` (detail is logged, not returned).

---

## Per-Connection Endpoints

Scoped to one connection. `:id` is the connection ID returned by `GET /instances` or `GET /connections`. It is derived from the name (e.g. `shore-server`), but names with the same slug get a suffix (`-1`, `-2`), so do not build it from the name; an unknown id returns `404 Connection '<id>' not found`, and client-only routes return `404 Not available in server mode` for a server connection.

| Endpoint                                          | Auth action                   | Mode   | Response                                                                                                     |
| ------------------------------------------------- | ----------------------------- | ------ | ------------------------------------------------------------------------------------------------------------ |
| `GET /connections/:id/metrics`                    | `connection-monitoring.read`  | Both   | Same as `GET /metrics` (without `managementAuth`)                                                            |
| `GET /connections/:id/network-metrics`            | `connection-monitoring.read`  | Both   | Differs from `/network-metrics`, see below                                                                   |
| `GET /connections/:id/bonding`                    | `connection-bonding.read`     | Client | Bonding state, or `{ "enabled": false }`                                                                     |
| `GET /connections/:id/congestion`                 | `connection-monitoring.read`  | Client | Same as `GET /congestion`                                                                                    |
| `GET /connections/:id/monitoring/alerts`          | `connection-monitoring.read`  | Both   | Same as `GET /monitoring/alerts`                                                                             |
| `GET /connections/:id/monitoring/packet-loss`     | `connection-monitoring.read`  | Both   | Same as `GET /monitoring/packet-loss`                                                                        |
| `GET /connections/:id/monitoring/retransmissions` | `connection-monitoring.read`  | Both   | Same as `GET /monitoring/retransmissions` (same `limit`)                                                     |
| `GET /connections/:id/config/:filename`           | `connection-config.read`      | Client | Same as `GET /config/:filename`, except uninitialized config paths return `400 Invalid filename`, not `503`  |
| `POST /connections/:id/config/:filename`          | `connection-config.update`    | Client | Same as `POST /config/:filename`, except uninitialized config paths return `400 Invalid filename`, not `503` |
| `POST /connections/:id/bonding/failover`          | `connection-bonding.failover` | Client | Same as `POST /bonding/failover`; the only way to fail over one connection in a multi-connection setup       |

`GET /connections/:id/network-metrics` returns `instanceId`, `rtt`, `jitter`, `packetLoss`, `retransmissions`, `queueDepth`, `retransmitRate`, `activeLink`, `dataSource`, `lastUpdate`, `hasQualityBasis` and `timestamp`. It has no `linkQuality`, `acksSent` or `naksSent`. `rtt` and `jitter` are absent until the link has been measured, as on `/network-metrics`.
