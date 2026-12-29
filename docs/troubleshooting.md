# Signal K Edge Link — Troubleshooting

> Symptoms, causes and fixes, grouped by area. Settings are defined in [configuration-reference.md](configuration-reference.md); metrics in [metrics.md](metrics.md).

The `curl` examples use these variables. The token header is needed when a token is configured, by `managementApiToken` or by `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` in the server's environment, and then every route requires it. Set `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` in your shell to the same value ([management-tools.md](management-tools.md#authentication)).

Over plain HTTP the token is readable by anyone on the network path. For the remote hosts below (`vessel`, `shore`, `relay`), use HTTPS or an SSH tunnel such as `ssh -L 3000:localhost:3000 vessel` and query `localhost`.

```bash
H=http://localhost:3000/plugins/signalk-edge-link
T="X-Edge-Link-Token: $SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN"
```

---

## Quick Diagnostic Checklist

Start with the [dashboard](web-ui.md#2-dashboard): it names the usual causes, such as a wrong key, an older version at the other end, an address that cannot be found or a server that stopped answering, and says what to do. The list below is for checking by hand.

1. The same plugin version on both ends (`npm list signalk-edge-link`), the same mode (Basic v1 or Advanced v3), and one end a client and the other a server.
2. Same encryption key on both ends: 32 ASCII, 64 hex, or 43 or 44 base64 characters.
3. UDP port open in the firewall: `ufw status` or `iptables -L`.
4. Plugin enabled in the Signal K Admin UI.
5. Node.js 24 or later: `node --version`.

---

## Connection Errors

| Symptom                                                                   | Cause                                   | Fix                                                                              |
| ------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------- |
| `ECONNREFUSED`                                                            | Server not listening, or wrong port     | Check the server is running and `udpPort` matches on both ends                   |
| `ENETUNREACH`                                                             | No route to host                        | Check network connectivity                                                       |
| `testAddress is only supported on v1 clients`                             | v1-only fields in a v3 config           | Remove `testAddress`, `testPort` and `pingIntervalTime`                          |
| `Received non-v2 packet, ignoring` in the debug log                       | Basic client sending to Advanced server | Set the same protocol on both ends                                               |
| `the client uses Advanced mode and this connection Basic mode` in the log | Advanced client sending to Basic server | Set the same protocol on both ends                                               |
| Plugin status `N/M active — <name>: <error>`                              | Only the named connection failed        | Fix the reported cause (see below); the retry brings it up without a restart     |
| Plugin status `Startup failed: <error>`                                   | Every connection failed                 | Fix the reported cause                                                           |
| No data flowing                                                           | See the commands below                  | `deltasSent` rising and `deltasReceived` at 0: firewall, routing or key mismatch |

A v3 client connection reports its link in the connection status:

- `Waiting for server`: no control packet from the server yet. Check that the server is running, `udpPort`, firewalls and `secretKey` on both ends.
- `No response from server for <N>s` (unhealthy): data waits for an ACK and the server has gone silent on the active link for longer than the client tolerates (how that silence is measured: [configuration-reference.md](configuration-reference.md#reliability--client-mode-advancedv3-only)). Same checks. The status clears with the first ACK for something new on the active link, or once everything sent has been acknowledged, whichever link's ACK did it; packets that expire or are drained from the queue do not clear it. Active-link liveness, which the client's ACK-silence handling uses, is separate: an ACK on the standby link removes the packets it covers but does not refresh it. Once the status clears it shows the connection's current state, which with bonding can be the line below rather than `Connected`.
- `Connected on one link; bonding unavailable (retrying): <error>` (unhealthy): see [bonding.md](bonding.md#configuration).

A failed connection is retried on its own, with backoff from 30 s to 300 s, while the other connections keep running. The usual causes are a `udpPort` already in use or a network interface that is not up yet.

```bash
# Client: is it sending? List the connections, then pick the one to check.
curl -s -H "$T" http://vessel:3000/plugins/signalk-edge-link/connections | jq '.[].id'
id="vessel-client"   # one of the IDs listed above
curl -s -H "$T" "http://vessel:3000/plugins/signalk-edge-link/connections/$id/metrics" \
  | jq '{sent:.stats.deltasSent,err:.stats.encryptionErrors,ready:.status.readyToSend}'

# Server: is it receiving?
curl -s -H "$T" http://shore:3000/plugins/signalk-edge-link/connections | jq '.[].id'
id="shore-server"    # one of the IDs listed above
curl -s -H "$T" "http://shore:3000/plugins/signalk-edge-link/connections/$id/metrics" \
  | jq '{rcvd:.stats.deltasReceived,err:.stats.encryptionErrors}'
```

If `readyToSend` is `false`, check that instance's `status` and `lastError` in `GET /status`. `lastError` can be `null` while a connection is still starting.

---

## Encryption / Decryption Errors

| Symptom                                                                       | Cause                                                     | Fix                                                                                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `Unsupported state or unable to authenticate data`; `encryptionErrors` rising | Key mismatch                                              | Use the identical key, in the same format, with the same `stretchAsciiKey` setting |
| `possible stretchAsciiKey or key-format mismatch between peers`               | Packet failed authentication                              | Same as above                                                                      |
| `Secret key must be exactly 32 bytes`                                         | Wrong key length                                          | Use 32 ASCII, 64 hex, or 43/44 base64 characters                                   |
| `Base64 key decoded to N bytes; expected 32`                                  | Malformed base64 key                                      | Generate a new one with `openssl rand -base64 32`                                  |
| `Secret key has insufficient diversity` or `insufficient entropy`             | Key too simple (repeats, long runs, under 8 unique chars) | Generate one with `openssl rand -hex 32`                                           |
| Errors persist after a key change                                             | One end not restarted                                     | Restart the plugin on both ends                                                    |

`encryptionErrors > 0` in `GET /metrics` almost always means the `secretKey` differs between the peers. Key formats and settings are in [security.md](security.md#key-formats).

---

## Advanced (v3)

### Network quality shows `N/A`

`N/A` means not measured. It is not shown as `0` because an unmeasured link would score 100 ("Excellent"): zero RTT, jitter and loss look ideal to the scoring function. A `0` RTT is a measured zero. Some zeros are seeded values, not measurements: jitter reads `0` until the second timed ACK, and on a client that has not sent anything yet packet loss and retransmit rate read `0` ([metrics.md](metrics.md#link-quality-metrics)).

| Symptom                                              | Cause                                                     | Fix                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Client: `RTT` / `Jitter` `N/A`, `Queue Depth` rising | No ACK has been timed: traffic leaves, nothing comes back | Check `stats.rejectedControlPackets` (below) and the firewall return path                                     |
| Server: every field `N/A`                            | No client telemetry has arrived yet                       | Confirm that the client's link to this server is up                                                           |
| One field `N/A`, its neighbours populated            | The client has not reported that field yet                | Wait for its next measurement                                                                                 |
| `Link Quality` `N/A` while RTT and jitter show       | One of the four scoring inputs is missing                 | RTT, jitter, packet loss and retransmit rate must all be present                                              |
| Server jitter exactly `0 ms`                         | Client has timed only one ACK (jitter is seeded at 0)     | Wait for a second timed ACK. A receiver reports what the client sends and never computes RTT or jitter itself |

### Rejected control packets

`stats.rejectedControlPackets` on a client should be `0`. The counter is cumulative, so a single old rejection leaves it non-zero. A rising value means control packets from a source other than `udpAddress` (or, with bonding, the primary and backup addresses) are being dropped. Those can be the server's ACKs and NAKs, but need not be; check whether the cumulative ACK still advances and `queueDepth` stays low before treating the link as stalled. If replies are being dropped, compare `udpAddress` and the bonding addresses with the address the server replies from before changing a destination.

```bash
curl -s -H "$T" $H/metrics \
  | jq '{rejected:.stats.rejectedControlPackets, rtt:.networkQuality.rtt, queue:.networkQuality.queueDepth}'
```

Control packets are accepted only from the configured peer address (with bonding, also the primary and backup addresses). While a hostname has not resolved yet, packets from any source are accepted for up to 30 s; they must still pass authentication. The usual cause is a `udpAddress` that does not name the host the server replies from: a hostname that resolves to a different address, or a NAT that rewrites it.

### Packets refused by the server

| Log message                                              | Meaning                                                                                                                                                                                                                   | Fix                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `the client runs a version before 5.0.0`                 | The server refuses the data of such a client (`stats.epochAuthMismatches`).                                                                                                                                               | Update the plugin on the client                                                                                                                                                                                                                                       |
| `no HELLO of its sender has come from there yet` (debug) | The server does not know the client at that address and port (`stats.epochAuthPending`): one of both has just started, or a router has given the client another address or port. Or the packet was made with another key. | None if it stops after a few seconds. Else the client's HELLO packets do not arrive, or its key differs: then the server also logs `decryption/authentication failed`. Or it runs an older version with `epochBoundAuth` on: then the server also logs the line above |

A client whose server runs a version before 5.0.0 shows that in its [dashboard](web-ui.md#2-dashboard), unless `authenticatedHeaders` is switched off at that server: then it says that nothing answers. In a relay chain, each hop is a connection of its own.

### Congestion control not adapting

| Symptom                                                  | Cause                                                   | Fix                                                                                                                                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Log `Congestion control requires Protocol v2 – ignoring` | Connection is Basic (v1)                                | Set `protocolVersion: 3` on both ends                                                                                                                                                                        |
| Timer stays at `maxDeltaTimer`                           | `targetRTT` below the link's real RTT, or loss above 5% | Check `avgRTT` and `avgLoss` in `GET /congestion`. If `avgRTT` is above `targetRTT` on a healthy link, raise `targetRTT`; if `avgLoss` is above 0.05, fix the loss, since a higher `targetRTT` will not help |
| Timer not moving                                         | Disabled, or in manual mode                             | `GET /congestion` should show `enabled: true` and `manualMode: false`; if `enabled` is `false`, set `congestionControl.enabled: true` in the connection config                                               |
| Timer oscillates                                         | RTT hovers near the threshold                           | Raise `targetRTT` 20–30% above typical RTT                                                                                                                                                                   |

See [congestion-control.md](congestion-control.md#tuning-guide) for the full tuning table.

---

## Bonding Not Failing Over

| Symptom                                                  | Check                                                                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Log `Connection bonding requires Protocol v2 – ignoring` | The connection is Basic (v1); set `protocolVersion: 3`                                                                                                                                                 |
| Failover not triggering                                  | `bonding.enabled: true`; the backup is not `"down"` in `GET /bonding` (no failover to a down backup)                                                                                                   |
| Degraded primary does not fail over at once              | Expected: high RTT or loss fails over only once the primary has been active for 5 s; a down primary fails over at once                                                                                 |
| Backup shows `"down"`                                    | UDP must pass in both directions. The server connection on that port echoes heartbeat probes only if it has the client's `secretKey` (unverified probes are dropped and counted in `malformedPackets`) |
| Frequent failover/failback                               | Raise `failbackDelay` (try 60 s) and `rttThreshold`                                                                                                                                                    |
| `POST /bonding` returns 400                              | The body is empty or has a key or value outside the [`POST /bonding`](api-reference.md#bonding-endpoints) field list; the response `error` says which                                                  |
| `fleetSharing is not supported together with bonding`    | Fleet sharing and bonding cannot be enabled on the same client connection                                                                                                                              |

See [bonding.md](bonding.md).

---

## Fleet Sharing

`GET /connections/<id>/metrics` → `fleet.state` on a client tells you which end to look at. The fields are defined in [Fleet Sharing Metrics](metrics.md#fleet-sharing-metrics).

| `fleet.state` | Meaning                                                                                                            | Fix                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `offered`     | Fleet sharing is pending; the server has not answered yet                                                          | Normal for a few seconds after start, and after a minute without fleet data while the client asks again. Persisting: the client sends no fleet request until it knows its own vessel ID; check that `mmsi`, `uuid` or the Signal K `self` alias is set |
| `declined`    | The server has `fleetSharing.enabled` off, or runs a version before 5.1.0 and has the same vessel ID as the client | Enable it on the server connection. If it is enabled, update the server                                                                                                                                                                                |
| `not-offered` | Three HELLOs got no answer                                                                                         | See below. This alone does not stop the uplink                                                                                                                                                                                                         |
| `active`      | The server accepted fleet sharing and the client uses its fleet stream                                             | Other vessels appear once they are members and uplink data; see the symptoms below                                                                                                                                                                     |

`not-offered` has these causes:

- Uplink also shows no traffic: nothing reaches the server. Check the server address and port, firewalls on the path, and that the server is running. The client keeps sending a HELLO every few seconds, so a server unreachable at start-up is picked up once it answers.
- The hub cannot yet resolve its own vessel ID (no `mmsi` or `uuid`) and `includeServerVessel` is off: it leaves fleet requests unanswered until it can. Its `fleet.helloDeferred` rises and it logs a warning naming the cause.
- Another client that started later has the same vessel ID, so the vessel is in the fleet with that one. The server's `fleet.replayedHellos` rises.
- The client's `fleetSharing.pathFilter` is so long that its HELLO does not get through the network, because it needs more than one IP packet. Shorten it, for example with `navigation.*` in place of single paths.
- Data arrives at the server, but its answers do not reach the client. The client's [dashboard](web-ui.md#2-dashboard) says that nothing answers. Check the way back.
- The server runs a version before 5.0.0, so the client refuses its answers. Update it. The dashboard says so, except if `authenticatedHeaders` is switched off at that server: then it also says that nothing answers.

| Symptom                                                             | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active` but no other vessels appear                                | Server `fleet.members` ≥ 2, or ≥ 1 when `includeServerVessel: true` and you expect only the hub's own vessel? A vessel appears only once it is a member and uplinks data. With scope `fleet`, AIS targets are not shared                                                                                                                                                                                                                                             |
| Some paths missing                                                  | Client and server `fleetSharing.pathFilter` both apply; `networking.edgeLink.*` is never shared                                                                                                                                                                                                                                                                                                                                                                      |
| Values update slowly, `fleet.minRateFactor` < 1                     | A member's downlink is losing packets and its rate is cut; it recovers by itself once loss stops                                                                                                                                                                                                                                                                                                                                                                     |
| Values update slowly, `fleet.rateLimitedFlushes` rising at factor 1 | Raise `maxBytesPerSec` on the server, and the client's requested value if set. Every FLEET_DATA packet uses the byte budget for its full length, so a packet longer than the 1400-byte target delays the values queued after it by about its length divided by the session rate                                                                                                                                                                                      |
| `fleet.packetsAbandoned` rising on the server                       | FLEET_DATA was given up because its retransmits ran out (sustained loss on that member's downlink), it was evicted from a full retransmit queue, or the packet for a single value, fully encoded, would exceed the 65,507-byte UDP limit and can never be sent. For the last case, find the path whose value produces that packet and leave it out with `fleetSharing.pathFilter`                                                                                    |
| Data stops after a while, resumes within a minute                   | The vessel's NAT mapping expired. The client's outbound packets, including its heartbeats, keep the mapping open, and fleet data reaches the vessel only while it is open. Lower `heartbeatInterval` (default 25000 ms) below the NAT's UDP timeout. If the mapping moved to a new port (common on mobile networks), the uplink and fleet data both resume when the client says HELLO again: after 5 s without an ACK for its data, or after 60 s without fleet data |
| `fleet.originDrops` rising on the server                            | A client relays another member's vessel (for example an AIS copy). Expected and harmless: the member's own data wins                                                                                                                                                                                                                                                                                                                                                 |
| `fleet.identityConflicts` or `fleet.replayedHellos` rising          | Two clients claim the same vessel: duplicate `mmsi` across vessels, or one vessel with two client connections to this server                                                                                                                                                                                                                                                                                                                                         |
| `fleetSharing` gone after saving; no Fleet card                     | That node runs a version before 4.4.0, which does not know the setting and drops it on save. Upgrade every node, relays included, to the same version                                                                                                                                                                                                                                                                                                                |
| Vessels behind a relay missing at other vessels                     | Upstream they are the relay's uplink data, not members. Set the upstream server's scope to `all`, or connect those vessels to the upstream server directly. See [Relays](configuration-reference.md#fleet-sharing-advancedv3-only)                                                                                                                                                                                                                                   |
| Relay's local vessels do not get upstream vessels                   | The relay's server connection shares only its own members with scope `fleet`. Set it to `all`, and enable fleet sharing on the relay's client connection so the upstream fleet reaches the relay                                                                                                                                                                                                                                                                     |

---

## Relay / Proxy Chains

A relay is two independent connections in one instance. `vessel → relay → shore` is two links that share only the Signal K tree: separate keys, handshakes and reliability settings. Diagnose one hop at a time.

| Symptom                                                       | Hop                | Fix                                                                                                                                                  |
| ------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay's **server** figures all `N/A`, its **client** has them | Hop 1 (upstream)   | The vessel is not reporting: check the vessel's client, not the relay                                                                                |
| Relay's **client** figures all `N/A`, its **server** has them | Hop 2 (downstream) | The relay's own link to shore has not measured yet: check that hop                                                                                   |
| Shore receives nothing, relay's server is working             | Hop 2              | Data arrives at the relay but does not leave it: check the relay client                                                                              |
| Data arrives at the relay but never reaches shore             | Hop 2              | Check the relay client's key, address and port against the shore server                                                                              |
| A hop's server side `N/A`, its client side populated          | That hop           | The client measures RTT locally from timed ACKs; the server shows only what the client reports. Check that the client's telemetry reaches the server |

```bash
# Each connection on the relay has its own metrics.
curl -s -H "$T" http://relay:3000/plugins/signalk-edge-link/connections | jq '.[].id'
id="relay-client"   # one of the IDs listed above
curl -s -H "$T" "http://relay:3000/plugins/signalk-edge-link/connections/$id/metrics" \
  | jq '{rtt:.networkQuality.rtt, src:.networkQuality.dataSource, rcvd:.stats.deltasReceived, sent:.stats.deltasSent}'
```

`dataSource` says where a figure came from: `remote-client` means peer telemetry (the relay's server), `local` means measured by this node (the relay's client).

---

## Management API

| Symptom                                                                                  | Cause                                                     | Fix                                                                                     |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `401` on every route, Prometheus scrape failing                                          | A `managementApiToken` is set, so every route requires it | Send the token in `X-Edge-Link-Token` or `Authorization: Bearer`; update scrape configs |
| `403` on every route                                                                     | `requireManagementApiToken: true` and no token configured | Configure a token                                                                       |
| `429`                                                                                    | More than 120 requests per minute from one IP             | Poll less often                                                                         |
| `503 Plugin not started`                                                                 | The plugin is stopped or still starting                   | Enable or restart the plugin                                                            |
| `404 Not available in server mode` on `/congestion`, `/delta-timer`, `/bonding/failover` | Those routes need a client connection                     | Call them on the client node                                                            |

Details: [management-tools.md](management-tools.md), [api-reference.md](api-reference.md).

### Debug commands

```bash
curl -s -H "$T" $H/metrics | jq .
curl -s -H "$T" $H/network-metrics | jq .
curl -s -H "$T" $H/congestion | jq .
curl -s -H "$T" $H/bonding | jq .
curl -s -H "$T" $H/monitoring/alerts | jq .
curl -s -H "$T" $H/prometheus
curl -s -X POST -H "$T" $H/capture/start
# wait until the traffic you are diagnosing has passed, then stop and export
curl -s -X POST -H "$T" $H/capture/stop
curl -sf -H "$T" -o capture.pcap $H/capture/export || echo 'export failed'
```

Capture works on the first connection only, and only when it is an Advanced (v3) client; otherwise `/capture/start` returns `503 Packet capture not initialized`. What is recorded and how to decode the pcap in Wireshark: [api-reference.md](api-reference.md#packet-capture-endpoints). `POST /capture/clear` empties the buffer. Captures contain sensitive data; see [security.md](security.md#packet-capture-is-sensitive-data).

---

## Poor Compression Ratio

- Raise `deltaTimer` so each packet carries more deltas: 50 deltas compress about 21×, a single delta about 1× ([performance-tuning.md](performance-tuning.md#compression-and-batching)).
- Enable `useMsgpack: true` and `usePathDictionary: true` on the sending client. An Advanced (v3) receiver detects both per packet; only Basic (v1) needs `useMsgpack` on the server too.
- Exclude high-rate NMEA sentences (`GSV`, `GSA`, `VTG`) in `sentence_filter.json`.
- Check that `oversizedPackets` stays 0.

---

## Installation Issues

| Symptom            | Fix                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plugin not loading | Packaged install: reinstall the plugin from the App Store or npm. Source checkout: run `npm install && npm run build`. Check the Node.js version |
| Web UI blank       | Check that `public/` exists (packaged install: reinstall; source checkout: `npm run build`); clear the browser cache                             |

---

## Getting Help

1. Enable debug logging in the Signal K plugin settings.
2. Collect `GET /metrics` and `GET /network-metrics` output.
3. Include your configuration with `secretKey` and tokens removed.
4. Open an issue at https://github.com/KEGustafsson/signalk-edge-link/issues.
