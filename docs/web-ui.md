# Web UI Guide

Signal K Edge Link has two browser pages:

| Page                    | Where                                                            | Purpose                                                                              |
| ----------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **Configuration panel** | Signal K Admin → **Server → Plugin Config → Signal K Edge Link** | Create and edit connections. Saving restarts the plugin when the server supports it. |
| **Runtime dashboard**   | `http://<signalk-host>:3000/plugins/signalk-edge-link/`          | Live metrics, runtime file editors, manual bonding failover.                         |

Field meanings, defaults and ranges are in [configuration-reference.md](configuration-reference.md); metric definitions are in [metrics.md](metrics.md). The dashboard calls the management API and needs the management token when one is set: see [management-tools.md](management-tools.md).

---

## 1. Configuration panel (Admin → Plugin Config)

### Layout

1. **Intro line:** one connection per link; Server mode receives, Client mode sends; both ends must use the same key and protocol.
2. **Plugin Security Settings:** **Management API Token** (password input; the `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` environment variable takes priority) and **Require Management API Token**. Open access needs the token empty, the box unchecked, and neither `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` nor `SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN` set in the environment; with the box checked and no token, every management request gets HTTP 403. See [Top-Level Plugin Fields](configuration-reference.md#top-level-plugin-fields). Saving a new token also stores it in this browser (see [Management token in the browser](#management-token-in-the-browser)) and says so under the field; **Forget stored token** removes it. When `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` is set on the server, the browser keeps its current token instead, since the server keeps enforcing the environment token, and the note under the field says so.
3. **Connection cards:** one collapsible card per connection with a **Server** or **Client** badge. Click the header to expand it.
4. **Toolbar:** **+ Add Server**, **+ Add Client**, **Save Configuration** (**Save Changes** while there are edits), and a connection count.

### Server and client cards

The **Operation Mode** field (`serverType`) switches the card between the server and client form. Fields common to both modes keep their values across the switch.

| Field                                             | Server card      | Client card      |
| ------------------------------------------------- | ---------------- | ---------------- |
| Connection Name, UDP Port                         | ✓                | ✓                |
| Encryption Key (password input)                   | ✓                | ✓                |
| Protocol Version (Basic v1 / Advanced v3)         | ✓                | ✓                |
| Server Address (`udpAddress`)                     | —                | ✓                |
| Client-only sending options and tuning            | —                | ✓ (advanced)     |
| `requestFullStatusOnRestart`                      | ✓ (v3, advanced) | —                |
| `reliability`, `fleetSharing`                     | ✓ (v3, advanced) | ✓ (v3, advanced) |
| `congestionControl`, `bonding`, `alertThresholds` | —                | ✓ (v3, advanced) |
| v1 ping monitor fields                            | —                | ✓ (v1, advanced) |

### Advanced settings

A card first shows only the essentials: name, mode, UDP port, key, protocol and, on a client, the server address. **▼ Show advanced settings** reveals the rest.

- The advanced section opens on load for a connection whose advanced fields differ from their defaults.
- Collapsing it does not discard hidden values; they are saved unchanged.
- Version-gated fields are removed automatically so the config passes validation: the v1 ping fields (`testAddress`, `testPort`, `pingIntervalTime`) when a client moves to v3, and `useValueDedup` / `useCompactDeltas` when a connection moves to v1. Moving to v1 also sets `epochBoundAuth` and `fleetSharing.enabled` to `false`, because the v1 form does not show them and the server rejects them on v1.
- Values the server accepts as aliases are shown in their canonical form: `serverType` `true` / `false` as Server / Client, `protocolVersion` `"basic"` as v1 and `"advanced"` or `2` as v3. The next save writes the canonical value.

### Saving

- **You have unsaved changes.** shows while the form has edits.
- Two server connections on the same UDP port are flagged under the card and block the save.
- A successful save restarts the plugin with the new configuration. If the server cannot restart it, the configuration is saved but not active, and the panel shows "Restart plugin to apply changes".
- A 401 or 403 on save shows the token form; entering the token stores it and repeats the save.

### Management token in the browser

When a management request returns 401 or 403, the panel and the dashboard show a **Management API token** form. **Save token and retry** stores the token in `localStorage` under `signalkEdgeLinkManagementToken` (or the `localStorageKey` set in `window.__EDGE_LINK_AUTH__`) and repeats the request: the panel reloads the configuration or repeats the save, the dashboard reloads. **Forget stored token** removes it. A token in `window.__EDGE_LINK_AUTH__.token` takes precedence over the stored one. A 403 with no token configured on the server (`requireManagementApiToken` on) is not fixed by entering a token; the error text names the setting to change. Token sources: [management-tools.md](management-tools.md#web-ui-token-injection).

---

## 2. Runtime dashboard (`/plugins/signalk-edge-link/`)

Metrics poll every 15 seconds on either peer. When a poll fails, the Performance Metrics card shows "Last poll failed … ago" with the reason, and keeps the last figures with an "Updated … ago" line so their age is visible. Error notifications stay on screen until closed with their **×** button; success and warning notifications close after 4 seconds.

### Connection tabs

With more than one connection, a tab bar shows each connection with:

- a status dot: green (server, or client ready to send), amber (client not ready), red (unhealthy);
- an icon: 🖥 server, 📱 client;
- the connection name and type.

With one connection the tab bar is hidden. A connection whose startup failed keeps its tab with a red dot and is retried in the background (30 s backoff, up to 300 s); the dot turns green once it starts.

The connection list is fetched every 15 seconds and again after a failed metrics poll, so a renamed or removed connection's tab is replaced and the dashboard moves to a connection that exists. When the plugin runs no connection (for example because one failed validation and the start was aborted), the page shows **No running connections** with the Full Plugin Configuration editor. Polling of the list and of metrics stops while the browser tab is hidden and resumes when it is shown.

### Cards by connection type

Cards marked _(v3)_ appear only for Advanced connections.

| Section                 | Card                       | Client | Server | Shows                                                                                                       |
| ----------------------- | -------------------------- | ------ | ------ | ----------------------------------------------------------------------------------------------------------- |
| Configuration           | Delta Timer Configuration  | ✓      | —      | Edits `delta_timer.json` (send interval, ms).                                                               |
| Configuration           | Subscription Configuration | ✓      | —      | Edits `subscription.json`: context, paths, metadata streaming, JSON editor.                                 |
| Configuration           | Sentence Filter            | ✓      | —      | Edits `sentence_filter.json` (NMEA sentences not sent).                                                     |
| Operations & Monitoring | Performance Metrics        | ✓      | ✓      | Uptime, status, delta and packet counts, error counters, smart batching (client).                           |
| Operations & Monitoring | Network Quality _(v3)_     | ✓      | ✓      | Link Quality gauge, RTT, jitter, packet loss, retransmit rate, queue depth.                                 |
| Operations & Monitoring | Bandwidth Monitor _(v3)_   | ✓      | ✓      | Compression ratio, average packet size, rate history (up to 30 points 5 s apart; the title gives the span). |
| Operations & Monitoring | Path Analytics _(v3)_      | ✓      | ✓      | Active path count, categories, per-path table.                                                              |
| Operations & Monitoring | Congestion Control _(v3)_  | ✓      | —      | Controller state and current delta timer.                                                                   |
| Operations & Monitoring | Connection Bonding _(v3)_  | ✓      | —      | Shown when bonding is enabled: per-link status and a manual failover button.                                |
| Operations & Monitoring | Fleet Sharing _(v3)_       | ✓      | ✓      | Shown once fleet sharing has started on the connection. See below.                                          |
| Operations & Monitoring | Monitoring & Alerts _(v3)_ | ✓      | ✓      | Packet loss, retransmissions, alert thresholds. On a server, only when monitoring data is available.        |
| Operations & Monitoring | Status                     | ✓      | —      | Summary of the active delta timer, subscription and sentence filter.                                        |
| Advanced                | Full Plugin Configuration  | ✓      | ✓      | JSON editor over `/plugin-config` for settings without a dedicated card.                                    |

The three Configuration cards write the runtime files described in [Runtime Configuration Files](configuration-reference.md#runtime-configuration-files-hot-reload); changes apply without a restart.

Each Configuration card loads its file separately. If the request fails, the card shows the error and a **Retry loading** button, and its Save button stays disabled until the file loads, so defaults cannot overwrite the stored file. A file that exists but cannot be read, is empty or is not valid JSON is such a failure (the server answers HTTP 500), as are HTTP 429 and network errors. Only a missing file (the server returns `{}`) or a file that loads but lacks the expected fields makes the card say so and show defaults; Save then writes them.

On the Subscription Configuration card, **Save Subscription** reads the JSON editor text at the moment of the click, so an edit typed just before saving is included. If the text is not valid JSON, or `subscribe` is not an array, nothing is saved and the parse error is shown under the editor.

**Fleet Sharing card.** On a client: state (`active`, `offered`, `declined`, `not-offered`, `disabled`) with a hint for each, vessels known (received in the last 24 h, kept across restarts), values and metadata received, echo suppressed, duplicates and rejections. On a server: state (`active`, or `disabled` after the connection stops), members, values and bytes sent, slowest member pacing (with an explanation below 100%), retransmits, relayed copies dropped, identity conflicts, replayed HELLOs ignored and refused identities. A vessel reconnecting from a new port also counts as an identity conflict, so that counter is not shown as an error. Field definitions: [metrics.md — Fleet Sharing Metrics](metrics.md#fleet-sharing-metrics).

### Reading `N/A` on the Network Quality card

`N/A` means not measured. A `0` RTT is a measured zero; jitter reads a seeded `0` until the second timed ACK, and packet loss and retransmit rate read `0` before a client has sent anything.

- **Client:** RTT and Jitter read `N/A` until the first ACK has been timed, and the gauge says "No round trip measured yet". `N/A` with a climbing Queue Depth means traffic leaves and nothing comes back; check Rejected Control Packets next.
- **Server:** a server measures no latency itself; all network-quality figures come from client telemetry. The card reads `N/A` until the first report arrives, and the gauge says "Awaiting client telemetry".
- Each field is reported separately, so one field can be `N/A` while others have values, for example with a peer on an older version or a field the ingest validator rejected.
- **Link Quality** is shown only when RTT, jitter, packet loss and retransmit rate are all present.

The Congestion Control and Connection Bonding cards use `N/A` the same way. Congestion Control shows Avg RTT and Avg Packet Loss as `N/A` while both are still 0 (no ACK has reached the controller yet). Connection Bonding shows a link's RTT as `N/A` until a heartbeat has been answered and its Packet Loss as `N/A` until a heartbeat has been sent; a link in the `UNKNOWN` state (before its first health check) has a grey badge, `ACTIVE` and `STANDBY` green, `DOWN` red. While a **Force Failover** request is in flight the button reads "Failing over…" and is disabled.

### Reading a relay (proxy) node

A relay runs two connections in one Signal K instance: a server that receives hop 1 and a client that forwards hop 2. It shows two tabs, and each tab describes only its own hop.

```text
  [Vessel]  ──hop 1──►  [ Relay ]  ──hop 2──►  [Shore]
                        server tab   client tab
                        (hop 1)      (hop 2)
```

- **Server tab:** the vessel's link. RTT, jitter and Link Quality come from the vessel's client telemetry and read `N/A` until that client reports.
- **Client tab:** the relay's own link to shore, measured from its own ACKs like any client.
- The hops are independent: separate keys, handshakes and epochs, reliability settings and `epochBoundAuth` values. Each hop's two ends must agree; the two hops need not.
- Both ends of a hop must run 4.0.0 or later for that hop to report RTT and jitter, because a receiver reports what its peer sends.
- With fleet sharing, each tab has its own Fleet Sharing card: the server tab shows the fleet of vessels connected to the relay, the client tab shows the relay's membership in the upstream fleet. Which vessels cross the relay: [Relays](configuration-reference.md#fleet-sharing-advancedv3-only).

A healthy relay shows figures on both tabs. Figures on the client tab and `N/A` on the server tab mean hop 2 works and hop 1 has not reported yet; check the vessel upstream.

Each connection publishes its Signal K paths under `networking.edgeLink.<instanceId>.*`, where the instance ID is the slug of the connection name (when two names give the same slug, later connections get `-1`, `-2`, … in configuration order); this keeps the relay's two connections apart. Path list: [metrics.md — Signal K Paths Published](metrics.md#signal-k-paths-published).

### Verifying a healthy link

- **Client:** Deltas Sent increases; Encryption Errors stays at 0; on v3, Auth Failures (V3) stays at 0.
- **Server:** Deltas Received increases; Encryption Errors and, on v3, Auth Failures (V3) stay at 0.
- **Client, Rejected Control Packets:** should be 0. The count is cumulative; if it keeps rising, control packets from a source other than `udpAddress` (or, with bonding, the primary and backup addresses) are being dropped. When those are the server's ACKs, RTT is not timed and the retransmit queue grows, so check that `udpAddress` and the bonding addresses resolve to the address the server replies from.
- On v3, Network Quality and Monitoring & Alerts show loss, RTT and retransmissions.

---

## Related docs

- [GUIDE.md — Quick Start](GUIDE.md#5-quick-start--minimal-setup): server and client setup
- [configuration-reference.md](configuration-reference.md): every field
- [metrics.md](metrics.md): the metrics behind the cards
- [management-tools.md](management-tools.md): token setup for the dashboard's API calls
- [troubleshooting.md](troubleshooting.md): symptoms and fixes
