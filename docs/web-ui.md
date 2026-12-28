# Web UI Guide

Signal K Edge Link has two browser pages:

| Page                    | Where                                                                                                                                            | Purpose                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| **Configuration panel** | Signal K Admin → **Apps & Plugins → Configuration → Signal K Edge Link** (before Signal K 2.28: **Server → Plugin Config → Signal K Edge Link**) | Create and edit connections. Saving restarts the plugin when the server supports it.             |
| **Dashboard**           | Signal K **Webapps → Signal K Edge Link**, or `http://<signalk-host>:3000/signalk-edge-link/`                                                    | Setup. The state of each connection, what to do about a problem, what is sent, and the counters. |

Field meanings, defaults and ranges are in [configuration-reference.md](configuration-reference.md); metric definitions are in [metrics.md](metrics.md). The dashboard calls the management API and needs the management token when one is set: see [management-tools.md](management-tools.md).

---

## 1. Configuration panel

### Layout

1. **Intro line:** one connection per link; Server mode receives, Client mode sends; both ends must use the same key and protocol. A link leads to the [setup](#setup) on the dashboard.
2. **Plugin Security Settings:** **Management API Token** (password input; the `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` environment variable takes priority) and **Require Management API Token**. Open access needs the token empty, the box unchecked, and neither `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` nor `SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN` set in the environment; with the box checked and no token, every management request gets HTTP 403. See [Top-Level Plugin Fields](configuration-reference.md#top-level-plugin-fields). Saving a new token also stores it in this browser (see [Management token in the browser](#management-token-in-the-browser)) and says so in the message about the save; **Forget stored token** removes it. When `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` is set on the server, the browser keeps its current token instead, since the server keeps enforcing the environment token, and the message says so.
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
- Version-gated fields are removed automatically so the config passes validation: the v1 ping fields (`testAddress`, `testPort`, `pingIntervalTime`) when a client moves to v3, and `useValueDedup` / `useCompactDeltas` when a connection moves to v1. Moving to v1 also sets `fleetSharing.enabled` to `false`, because the v1 form does not show it and the server rejects it on v1.
- Values the server accepts as aliases are shown in their canonical form: `serverType` `true` / `false` as Server / Client, `protocolVersion` `"basic"` as v1 and `"advanced"` or `2` as v3. The next save writes the canonical value.

### Saving

- **You have unsaved changes.** shows while the form has edits.
- Two server connections on the same UDP port are flagged under the card and block the save.
- A successful save restarts the plugin with the new configuration. A plugin that is switched off, as after the install, stays off: turn on **Enabled** at the top of the page. If Signal K cannot store the configuration, the panel says so and keeps the entries.
- After a successful save, the panel makes Signal K open its page with the plugin settings again, and shows what the server has stored. So Signal K shows the switch **Enabled**, and the switches at the top have the new settings. Do not use a switch while a save is under way. Other browser tabs with this page have to be loaded again before a switch is used there.
- If the settings cannot be loaded right after a save, for example because the link to the server broke or the server got too many requests, open the page again later to see what is stored.
- Stay on the page until a save has ended. If you leave it before, nothing says when it has failed, and what you enter after coming back before its end is lost.
- If somebody else has changed the settings since the panel was opened, for example with the setup, nothing is saved and the panel says so. Open it again, then make the change again. The JSON editor on the dashboard does the same. A key or token that somebody else has changed is no reason for that: it stays, unless you enter another one.
- A 401 or 403 on save shows the token form; entering the token stores it and repeats the save.

### Management token in the browser

When a management request returns 401 or 403, the panel and the dashboard show a **Management API token** form. **Save token and retry** stores the token in `localStorage` under `signalkEdgeLinkManagementToken` (or the `localStorageKey` set in `window.__EDGE_LINK_AUTH__`) and repeats the request: the panel reloads the configuration or repeats the save, the dashboard reloads. **Forget stored token** removes it. A token in `window.__EDGE_LINK_AUTH__.token` takes precedence over the stored one: when the token that the server checks changes, change it there, too. A save with a new token stores it in the browser when the answer arrives, also when another tab has stored a different one or removed it in the meantime. If the browser then has an old token, the form asks for the current one. A 403 with no token configured on the server (`requireManagementApiToken` on) is not fixed by entering a token; the error text names the setting to change. Token sources: [management-tools.md](management-tools.md#web-ui-token-injection).

---

## 2. Dashboard

The dashboard opens on the answer to one question: does each connection work? With several connections it lists them, the ones that need something done first. With one, it opens that connection directly.

### Setup

**Set up a connection**, or below a connection **Set up another connection**, sets up one end:

- **Send data from here** or **Receive data here** is for the end that comes first. It makes the encryption key, stores the connection in Advanced mode, turns the plugin on, with all its connections, and shows the pairing code for the other end.
- **I have a pairing code** is for the other end, which needs 5.1.0 or later, too. The code has the port and the key, and the address if somebody entered it at the receiving server. A code that is used again changes only what both ends must agree on, such as the address and the port, in the connection with its key. So give each receiving server a key of its own.
- **Pairing code of …** shows the code of a connection that exists. For another boat, use that of the receiving server again. There is none for Basic mode and for bonding. If a save gets no answer, press its button again. After a reload, look here first: the connection may be stored already.

The other settings have their defaults, except that a sending end leaves out what the plugin measures about itself (`skipOwnData`). Change or remove a connection on the configuration panel. A tab that has the panel open since before the setup must be loaded again first.

The setup needs an administrator of Signal K, because it reads the keys: see [Pairing codes](security.md#pairing-codes). Do not save settings on another page while it turns the plugin on: one of the two changes could get lost.

### Status of a connection

The server diagnoses each connection and sends the result with the connection list and the metrics, so the dashboard and scripts read the same verdict ([`health`](api-reference.md#connection-health)).

| Status          | Meaning                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Working         | Data moves.                                                                                                                                                                |
| Waiting         | Nothing is wrong and nothing moves: just started, no sender yet, or instruments are off.                                                                                   |
| Needs attention | It works in part, such as over one bonding link only or with many lost packets, every sender went quiet, or packets with another key arrive while no sender is in contact. |
| Not working     | This connection delivers nothing.                                                                                                                                          |

The list of connections shows these words. The page of a connection shows **Sending data** or **Receiving data** while it works, otherwise the reason.

Three checks show how far a connection gets: it runs on this server, the other end is in contact, data moves. The first one that fails is where to look. Below a problem the page explains the cause and lists what to do, in the order to try it.

- A Basic (v1) client cannot check contact, because its server never answers. It reads "Sending data, delivery not confirmed".
- Data means vessel data. The plugin's own telemetry keeps flowing when the instruments are off and does not count.
- A status that needs action rests on what happens now. Counters that only grow, such as dropped updates, appear as folded notes.
- When the mode or the key differs between the two ends, the server names it. If one end of an Advanced link runs a version before 5.0.0, the other end does, unless `authenticatedHeaders` is switched off at a server with the older version. A differing `stretchAsciiKey` looks like a differing key. An Advanced client without answers can only list what to check.
- Packets that are not Edge Link's, or that come from an Edge Link with another key in the other mode, are noted and change no status: anything on the internet can send them. A packet that looks like one of this connection but does not open with its key is reported as a key that differs. Its sender is unknown too, so this needs attention only while no sender is in contact, and is noted otherwise. Basic packets have no recognisable form, so a Basic server reports most unknown packets this way.
- A server with several senders works while any of them is in contact. An Advanced server lists them by their vessel's name, or by their connection ID when the client did not send one. A vessel that went quiet is noted and stays in the list, up to 100 of them until the connection restarts.

### Pages of a connection

| Page         | Client | Server | Shows                                                                                                                                                                                                                                                             |
| ------------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview     | ✓      | ✓      | Status, data rate with an estimate per day, compression, a rate chart and the values that use most data. Advanced only: delay and loss; on a client with bonding, both links and manual failover; on a server, each sender with its last contact, delay and loss. |
| What to send | ✓      | —      | The client's [runtime files](configuration-reference.md#runtime-configuration-files-hot-reload): send interval, subscription and NMEA sentence filter. Saving applies them without a restart; if the connection does not confirm that, the page says so.          |
| Details      | ✓      | ✓      | The counters, the JSON editor for the whole plugin configuration, and **Copy report for support**. A Basic connection has fewer counters.                                                                                                                         |

The figures, the chart and the values are hidden while the other end is not in contact: what a client then sends reaches nobody. A Basic connection records its rate only while someone looks at it, so its chart starts when the page opens.

The page address names the connection and the page, so a reload, the back button and a bookmark return to it. **Auto / Day / Night** sets the colours for this browser; Auto follows the device.

The support report holds counters, recent error texts, and addresses and sender names. It holds no keys.

### Refreshing and failures

- The page refreshes itself while its browser tab is visible. When it cannot reach the server it says so, marks the status as the last known one and keeps the last figures with their age.
- A connection whose start failed stays in the list as not working. It is retried in the background, unless its configuration is invalid ([details](GUIDE.md#7-connections)).
- When the server stops listing the connection on screen, as it does while the plugin restarts, the page says so and keeps unsaved edits.
- When no connection runs, the page links to the configuration panel and offers the JSON editor.

### Settings that do not load

Each setting on **What to send** loads its file separately. If that fails, it shows the error and **Retry loading**, and its Save button stays disabled, so defaults cannot overwrite the stored file. A file that exists but cannot be read, is empty or is not valid JSON is such a failure. Only a missing file, or one that lacks the expected fields, shows defaults that Save then writes.

**Save Subscription** reads the JSON editor text at the moment of the click. If the text is not valid JSON, or `subscribe` is not an array, nothing is saved and the error is shown under the editor.

### Fleet sharing

While fleet sharing runs, Details shows its state and counters. On a client the state is one of `active`, `offered`, `declined`, `not-offered` or `disabled`, with an explanation; `declined` and `not-offered` also appear in the status. Field definitions: [metrics.md — Fleet Sharing Metrics](metrics.md#fleet-sharing-metrics).

### Reading `N/A` under Network Quality

`N/A` means not measured. A `0` RTT is a measured zero; jitter reads a seeded `0` until the second timed ACK, and packet loss and retransmit rate read `0` before a client has sent anything.

- **Client:** RTT and Jitter read `N/A` until the first ACK has been timed, and Link Quality says "No round trip measured yet". `N/A` with a climbing Queue Depth means traffic leaves and nothing comes back; check Rejected Control Packets next.
- **Server:** a server measures no latency itself; all network-quality figures come from client telemetry. They read `N/A` until the first report arrives, and Link Quality says "Awaiting client telemetry".
- Each field is reported separately, so one field can be `N/A` while others have values, for example when the client has not measured it yet, or the ingest validator rejected it.
- **Link Quality** is shown only when RTT, jitter, packet loss and retransmit rate are all present.

The Congestion Control and Connection Bonding cards use `N/A` the same way. Congestion Control shows Avg RTT and Avg Packet Loss as `N/A` while both are still 0 (no ACK has reached the controller yet). Connection Bonding shows a link's RTT as `N/A` until a heartbeat has been answered and its Packet Loss as `N/A` until a heartbeat has been sent; a link in the `UNKNOWN` state (before its first health check) has a grey badge, `ACTIVE` and `STANDBY` green, `DOWN` red. While a **Force Failover** request is in flight the button reads "Failing over…" and is disabled.

### Reading a relay (proxy) node

A relay runs two connections in one Signal K instance: a server that receives hop 1 and a client that forwards hop 2. It lists two connections, and each describes only its own hop.

```text
  [Vessel]  ──hop 1──►  [ Relay ]  ──hop 2──►  [Shore]
                        server       client
                        (hop 1)      (hop 2)
```

- **Server connection:** the vessel's link. RTT, jitter and Link Quality come from the vessel's client telemetry and read `N/A` until that client reports.
- **Client connection:** the relay's own link to shore, measured from its own ACKs like any client.
- The hops are independent: separate keys, handshakes and reliability settings. Each hop's two ends must agree; the two hops need not.
- With fleet sharing, each connection has its own Fleet Sharing section: the server's shows the fleet of vessels connected to the relay, the client's shows the relay's membership in the upstream fleet. Which vessels cross the relay: [Relays](configuration-reference.md#fleet-sharing-advancedv3-only).

A healthy relay shows both connections as working. If the client is in contact and the server waits for its first data, hop 2 works and hop 1 has not delivered yet; check the vessel upstream. The client reads as working even then if the relay has data of its own.

Each connection publishes its Signal K paths under `networking.edgeLink.<instanceId>.*`, where the instance ID is the slug of the connection name (when two names give the same slug, later connections get `-1`, `-2`, … in configuration order); this keeps the relay's two connections apart. Path list: [metrics.md — Signal K Paths Published](metrics.md#signal-k-paths-published).

### Verifying a link by its counters

The status covers this. To check by hand, on **Details**:

- **Client:** Deltas Sent increases; Encryption Errors stays at 0; on v3, Auth Failures (V3) stays at 0.
- **Server:** Deltas Received increases; Encryption Errors and, on v3, Auth Failures (V3) stay at 0.
- **Client, Rejected Control Packets:** should be 0. The count is cumulative; if it keeps rising, control packets from a source other than `udpAddress` (or, with bonding, the primary and backup addresses) are being dropped. When those are the server's ACKs, RTT is not timed and the retransmit queue grows, so check that `udpAddress` and the bonding addresses resolve to the address the server replies from.
- On v3, Network Quality and Monitoring & Alerts show loss, RTT and retransmissions.

---

## Related docs

- [README — Quick start](../README.md#quick-start): server and client setup
- [configuration-reference.md](configuration-reference.md): every field
- [metrics.md](metrics.md): the metrics behind the figures
- [management-tools.md](management-tools.md): token setup for the dashboard's API calls
- [troubleshooting.md](troubleshooting.md): symptoms and fixes
