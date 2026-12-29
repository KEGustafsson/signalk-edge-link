# Signal K Edge Link — Security Guide

> Encryption, key management, replay protection and deployment hardening. The wire format is in [protocol-v3-spec.md](protocol-v3-spec.md); settings are in [configuration-reference.md](configuration-reference.md).

---

## Security Properties

| Property                 | Status      | Detail                                                                                                                          |
| ------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Data confidentiality     | Strong      | AES-256-GCM                                                                                                                     |
| Data integrity           | Strong      | GCM auth tag (16 bytes)                                                                                                         |
| Packet authentication    | Strong (v3) | HMAC-SHA256 tag on every packet: header, payload, and (except for bonding probes) which client it is of. In v1 the GCM tag only |
| Replay protection        | Strong (v3) | The server takes each packet of a client once; the limits are [below](#replayed-packets). None in v1                            |
| Forward secrecy          | None        | The same pre-shared key is used for the life of the connection                                                                  |
| Client authentication    | None        | Any holder of the key can connect                                                                                               |
| Compression side-channel | Low risk    | Brotli runs before encryption, so packet size is observable                                                                     |

---

## Encryption

Data payloads (v1 packets; v3 DATA, METADATA and FLEET_DATA) are encrypted with AES-256-GCM:

```text
[12-byte random IV] [AES-256-GCM ciphertext] [16-byte auth tag]
```

v3 control packets are not encrypted: their payload is plaintext with a 16-byte HMAC-SHA256 tag. HELLO's JSON, including protocol version and client ID, is readable on the path; HEARTBEAT carries only the tag. The HELLO fields `fleet` and `vessel`, which hold the vessel identity, are each AES-256-GCM encrypted.

The GCM auth tag detects any change to the IV, ciphertext or tag. It does not cover the cleartext v3 packet header; the HMAC tag at the end of every v3 packet does. Packets that fail authentication are dropped. On an Advanced server, a HELLO that fails counts in `encryptionErrors`, a bonding probe in `malformedPackets`, and any other packet in `stats.epochAuthPending`: it belongs to no client that the server knows there. On the client, a packet that fails counts in `malformedPackets`; an answer to a bonding probe is only dropped.

---

## Key Formats

The examples show the format only; generate your own key with the commands below.

| Format         | Length | Example                                        | Notes                                                                             |
| -------------- | ------ | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| 32-char ASCII  | 32 B   | `Xk9mPq2vRt7wLz4nBc8dFg1hJs5aYe3u`             | Easy to type; use `stretchAsciiKey: true`                                         |
| 64-char hex    | 32 B   | `a3f1e2d4b5c6...`                              | 256 bits if the 32 bytes are random (`openssl rand -hex 32`)                      |
| 44-char base64 | 32 B   | `o/HitLXG8AmQEjRWeJCrzvEjRZVwmkrN5TI9Xabc12s=` | 256 bits if random; URL-safe alphabet and 43 characters without `=` also accepted |

Validation does not measure randomness; it rejects only obviously weak keys: an ASCII key needs at least 8 different characters and 3.0 bits/char of entropy, with no short repeating pattern and no ascending run of 20 or more consecutive characters (descending runs are not detected); a hex or base64 key's decoded bytes must pass the same 8-unique / 3.0-bit test.

### Generating a secure key

```bash
# 64-character hex (recommended)
openssl rand -hex 32

# 44-character base64
openssl rand -base64 32

# 32-character ASCII (use with stretchAsciiKey: true)
openssl rand -base64 32 | tr -d '/+=' | cut -c1-32
```

### Key stretching (`stretchAsciiKey`)

A 32-character ASCII key has at most about 210 bits of entropy, and only when each character is drawn at random from the 95 printable ASCII characters; a human-chosen key has far less, even when it passes the checks above. `stretchAsciiKey: true` runs it through PBKDF2-SHA256 (600,000 iterations, salt `signalk-edge-link-v1`) to derive the 256-bit AES key. PBKDF2 makes brute force expensive but does not add entropy to a weak passphrase. Hex and base64 keys are not stretched.

Both peers should have the same `stretchAsciiKey` setting. With an ASCII key, a mismatch fails authentication on every packet: the server's `encryptionErrors` rises and no data flows. The client's `malformedPackets` rises only if it receives control packets under the other key; a server that rejects the HELLO may send none. Hex and base64 keys are not stretched, so the setting has no effect on them.

The derived key is cached, so PBKDF2 runs once per key, not per packet:

- The cache is keyed by a SHA-256 digest of the ASCII secret, so the plaintext key is not retained beyond the derivation; it stays only in the connection config.
- At most 32 entries, least recently used evicted first. An evicted key is re-derived on next use.
- Each caller gets a copy of the derived key, so a caller that mutates its buffer cannot corrupt later operations on the same key.
- Hex and base64 keys are decoded on each call; the decode costs less than a cache lookup.

### Packet authentication

Every v3 packet except a bonding probe ([below](#advanced-v3-control-plane-authentication)) ends with a 16-byte HMAC-SHA256 tag over its header, its payload and the epoch that names one run of one client; HELLO has the epoch in its payload ([protocol-v3-spec.md §5](protocol-v3-spec.md#5-crc16-checksum-and-packet-authentication)). So without the key, nobody can forge a packet or change one, its sequence number and flags included. Nor can they pass it off as one of another client, or of another run of the same client.

There is no setting for this, and both ends need 5.0.0 or later: each end refuses what an earlier version sends, apart from bonding probes. The settings `authenticatedHeaders` and `epochBoundAuth` of earlier versions are ignored if a configuration still has them.

In a relay chain (boat client → proxy server → proxy client → cloud server), each hop has its own `secretKey` and authenticates its own packets.

### Replayed packets

Somebody who can listen to a connection can record packets and send them again later. A copy is authentic, so the tag alone does not stop it. Therefore the server remembers for each run of a client what has arrived ([§6](protocol-v3-spec.md#replay-window)), and takes packets only from where the client's last HELLO came from ([§3](protocol-v3-spec.md#hello-packet)). So a packet that has arrived does not count again: not from another address, not after the session has ended, and not after a restart of the client.

This remains possible:

- **After a restart of the server,** it does not know what has arrived before. A recorded HELLO counts once more, and after it the other recorded packets of that run: DATA only from the HELLO's `oldest` on. Of the client's current run, DATA does until its next HELLO, which comes within about 5 minutes, and the last 1024 METADATA, HEARTBEAT, FLEET_ACK and FLEET_NAK packets also after that. The packets of an earlier run do at any later time. The same goes for a run that the server has forgotten, since it remembers 256.
- **At another server connection with the same key.** It does not know what has arrived at the first one, so a recorded HELLO counts there once, and after it the other recorded packets of that run. Give each server connection its own key. Only the two of a [bonded](bonding.md) client need the same one.
- **A packet that has not arrived,** because it got lost or was held back, counts once when somebody sends it later: nothing tells how old it is. For DATA, that ends with the first HELLO after the client has given the packet up, by default after about 10 seconds. It has to come from where the client was last. It keeps the session of the client for another 5 minutes, and DATA or a HELLO also starts one again. For that time the client is shown as in contact, and the server sends to its last address, also if another client has that now. If it is a HELLO that declares a vessel, or a FLEET_ACK or FLEET_NAK for a fleet stream that is still open, the vessel stays in the fleet for that time, too. The values of late DATA replace newer ones until the next update of their paths. If the server has 100 clients in contact already, a HELLO or DATA that brings one more ends the session of another one ([which one](architecture-overview.md#server-inbound-v3)): the fleet data of that client stops until its next HELLO, for up to a minute.
- **A HELLO that has not arrived** can also be sent from another address. Then the server looks for the client there, until the client's next HELLO: after about 5 seconds if it sends data, else within about 5 minutes. Then the client sends again what was not acknowledged and is still in its queue. Sent from the address of another client that started earlier, such a HELLO interrupts that one's fleet data for up to a minute, and eight of them keep its packets out until its next HELLO.
- **Somebody who is always faster than the client** with a copy of each packet gets the server's answers instead of the client, for as long as they go on. The data still counts, but what gets lost is not sent again. The client reports that nothing answers, and gets no fleet data.

### Fleet sharing (`fleetSharing`)

Fleet sharing ([protocol-v3-spec.md §15](protocol-v3-spec.md)) sends each client of a server connection the other clients' vessel data.

- **Trust group = one server connection.** Every client of a server connection shares its `secretKey`, so any of them can decrypt another's captured traffic. Fleet sharing does not widen that group: with scope `fleet` the server shares only vessels declared by clients of the same server connection. Use a separate server connection (port and key) for vessels that must not see each other.
- **A relay can bridge two trust groups.** A relay's client connection with fleet sharing brings the upstream fleet's vessels into the relay's tree, and the relay's server connection with scope `all` shares everything in that tree with the relay's own clients. In the other direction, the relay's uplink carries its local vessels upstream as on any relay, and an upstream server with scope `all` shares them with its fleet. Keep scope `fleet` on both servers, or fleet sharing off on the relay's client connection, when the two groups must not see each other's vessels.
- **Vessel ID is encrypted.** HELLO is HMAC-authenticated but plaintext. The client's own vessel context, which usually contains its MMSI, is carried in HELLO only as AES-256-GCM ciphertext.
- **Answers are bound to the HELLO.** Each fleet HELLO carries a fresh nonce; the client adopts a new fleet stream only from a HELLO_ACK echoing its latest nonce, and drops FLEET_DATA for any other stream. FLEET_DATA is authenticated and checked by a per-stream replay window before it is decrypted, so a flood of replayed packets costs no decryption and does not use up the inbound packet cap.
- **Delivery depends on the vessel's NAT mapping.** The server sends fleet data to the address and port that the client's last HELLO came from. The client's outbound packets, including its heartbeats, keep the vessel's NAT mapping open, and fleet data reaches the vessel only while it is open. Set `heartbeatInterval` (default 25000 ms) below the NAT's UDP timeout. See [troubleshooting.md](troubleshooting.md#fleet-sharing).
- **One owner per vessel: a claim, not a proof.** A vessel can be claimed by one client at a time: the one that started last (`fleet.identityConflicts`). While fleet sharing is on, the server drops uplink deltas and METADATA entries for a member's vessel from any other client (`fleet.originDrops`). This enforces the current claim: a client that holds the connection's `secretKey` can send a HELLO claiming another vessel and take ownership of it. Clients that must not be able to impersonate each other need separate server connections with separate keys.
- **Replayed HELLOs cannot move ownership.** The server takes a HELLO only once, and a vessel that has an owner goes only to a client that has started later ([protocol-v3-spec.md §15.7](protocol-v3-spec.md)). So no recorded HELLO of an earlier start can take it away, and a vessel that restarts with its clock set back still gets it. Residuals: while the vessel belongs to nobody, for example right after a _server_ restart, a recorded HELLO can claim the vessel until the owner's next HELLO (at most 60 s after it stops receiving fleet packets). If the client has switched fleet sharing off since, each recorded HELLO that the server takes brings the vessel back into the fleet for 5 minutes. A client that cannot persist its epoch (no writable data directory) and restarts with its clock set back cannot reclaim its vessel until 5 minutes after the last fleet packet of its last start.
- **A spoofed address gets little traffic.** A recorded fleet HELLO that the server has not had yet can be sent with a spoofed source address, and brings a session to that address, until the client's next HELLO, or until the session expires after 5 minutes idle. It does not get the fleet's data stream: until the client confirms the stream from there, the server sends single FLEET_DATA packets, a new one at most every 20 s ([limits](protocol-v3-spec.md#151-negotiation)). With the other answers, that is usually under 100 KB in 5 minutes, more if a single value needs a large packet. While DATA of the client is missing, the server also asks for it, which is at most about 650 KB more.
- **The server's own vessel stays private.** A HELLO declaring the server's own vessel is refused (`fleet.identityRejected`), so `includeServerVessel: false` cannot be bypassed by a member claiming that vessel. With `includeServerVessel: true`, a claim accepted before the server resolved its own vessel ID is dropped once it does. A refused claim only keeps the session out of the fleet; its uplink is accepted as from any client holding the key, as it was before fleet sharing, so a client on the same vessel can still feed the server's own vessel.
- **Own data is never accepted from the fleet.** A client discards fleet deltas for its own vessel and drops from its uplink every vessel it learned from the fleet (`fleet.loopDrops`). To keep doing so after a restart, it saves the contexts of those vessels (vessel IDs such as MMSIs, no data) to `instances/<id>/fleet-learned.json` in the plugin data directory, next to the connection's other runtime files. A context not received for 24 h is removed.
- **Bounded inbound work.** Clients cap how many FLEET_DATA they accept per second, and servers cap retransmits per packet and the retransmit queue per client. The values are in [protocol-v3-spec.md §15.10](protocol-v3-spec.md).
- **AES-GCM nonce budget.** IVs are random 96-bit values (`src/codec/crypto.ts`). NIST SP 800-38D limits random IVs to 2^32 encryptions per key. With fleet sharing one key encrypts the uplink of every client plus the fleet traffic to every client: at 100 clients × 10 packets/s in each direction (2,000 packets/s) that limit is reached after about 25 days. Rotate `secretKey` well before that on high-rate hubs (see [Key Rotation](#key-rotation)).

---

## Advanced (v3) control-plane authentication

The control packets (ACK, NAK, HEARTBEAT, HELLO, META_REQUEST, FULL_STATUS_REQUEST, and the fleet packets HELLO_ACK, FLEET_ACK and FLEET_NAK) are not encrypted, but they carry the same tag as DATA. Without it, any host that can reach the UDP port could forge:

- `FULL_STATUS_REQUEST`, making the client send all its values again;
- `META_REQUEST`, making it send all its metadata again;
- `NAK`, causing spurious retransmissions;
- `HELLO`, creating a spurious server session.

What a recorded control packet can still do at the server is described [above](#replayed-packets). The client accepts control packets only for its current run, and only from its configured peer addresses, except that while a configured hostname awaits its first DNS resolution it accepts them from any source for up to 30 s. A replayed NAK cannot redirect retransmissions, which always go to the configured peer. But what is replayed from an accepted source, or from anywhere during that grace period, still works: a NAK triggers retransmissions and uses up retransmit attempts, and a META_REQUEST or FULL_STATUS_REQUEST makes the client send its metadata or values again, at most every 5 s or 10 s. After each FULL_STATUS_REQUEST, it also sends once in full what it else leaves out because it has not changed. A copy of a HELLO_ACK can hide that no fleet data arrives any more, for as long as it answers one of the client's last four HELLOs with a `fleet` field: up to about 20 minutes.

Bonding heartbeat probes carry an 8-byte truncated HMAC-SHA256 tag; the server drops unverified probes and the client drops unverified responses. They are not bound to a client: the server also answers a copy, to where it comes from, and the client takes a recorded answer if it waits for one with that number. So copies can make a dead link look alive. Basic (v1) has no control packets and no reliability layer; use it only on trusted or private links.

---

## Pairing codes

A pairing code of the [setup](web-ui.md#setup) contains the key of the connection in readable form: base64 is no encryption. Whoever has the code can join the connection. Send it as you would send a password. If somebody else has seen it, [change the key](#key-rotation) at every end. Do not use a new code for that: it would add a second connection.

Use a code only if you trust who made it: it decides where this server sends its data, or who can send data to it.

The management API gives keys as `[redacted]`. The setup reads them only to show a code again and to save a connection, from Signal K's own route for the options of a plugin, `/plugins/signalk-edge-link/config`. With the security of Signal K on, only an administrator can use it. With it off, everyone who reaches the server can read the keys there, with or without a pairing code. `managementApiToken` does not protect this route. On a network that you share with others, use HTTPS or an SSH tunnel: over plain HTTP, they can read your login and the keys of all connections, as with the settings page.

## Key Rotation

There is no online key rotation. To rotate:

1. Update `secretKey` at the same time on the server and on every client that uses it. A fleet server shares one key with all its clients; a client left on the old key disconnects.
2. Restart the plugin on each of them.
3. During the change, packets under the old key are dropped. An Advanced server counts HELLOs in `encryptionErrors`, bonding probes in `malformedPackets` and all others in `stats.epochAuthPending`; a Basic server counts all in `encryptionErrors`; a client counts them in `malformedPackets`.

---

## Firewall Hardening

Restrict UDP ingress to the known peer address where possible:

```bash
# UFW
ufw allow from <VESSEL_IP> to any port 4446 proto udp
ufw deny 4446/udp

# iptables
iptables -A INPUT -p udp --dport 4446 -s <VESSEL_IP> -j ACCEPT
iptables -A INPUT -p udp --dport 4446 -j DROP

# nftables
nft add rule inet filter input ip saddr <VESSEL_IP> udp dport 4446 accept
nft add rule inet filter input udp dport 4446 drop
```

If the vessel IP is dynamic (cellular), restrict by the operator's APN subnet, or put a VPN in front.

---

## Known Limitations

- **No forward secrecy:** a compromised key decrypts all captured past traffic.
- **Compression side-channel:** CRIME/BREACH class; low risk for structured, predictable telemetry.
- **No client identity:** any party with the shared key can send and receive, also under the name of another vessel.

The planned key-rotation and key-agreement work is in [future-security-and-protocol-roadmap.md](future-security-and-protocol-roadmap.md).

---

## Management API Security

When `managementApiToken` is set, every management route requires it; with `requireManagementApiToken: true` and no token, the routes fail closed with 403. The environment variables `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` and `SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN` do the same. With none of the four set, the routes are as open as the Signal K server itself. They return, among other things, the vessel names of a server's clients. Token handling, the web UI token sources and the auth telemetry block (which excludes token values, transport secrets, client addresses, user agents and raw request paths) are in [management-tools.md](management-tools.md).

Token guessing is limited and logged:

- Wrong tokens are counted per source, where a source is an IPv4 address or an IPv6 /64 and an IPv4-mapped IPv6 address counts as its IPv4 address. A source that presents too many wrong tokens in a short window is locked out of every management route, a correct token included, until the window ends, so a guesser cannot tell which guess was right. A request with no token does not count.
- Per-source state is bounded. When it is full, a source's count is still never dropped before its window ends, so failures from other addresses cannot reset it; sources that do not fit share one fallback budget and lockout.
- Every denied request (missing or wrong token, or locked out) is logged at error level with the source address, the action and the reason, rate-limited per source, with sources that do not fit sharing one fallback line. The token is never logged.
- Budgets and log spacing are kept in memory and reset when the plugin stops.

Limits, the exact responses and log lines, and the auth telemetry reasons are in [management-tools.md](management-tools.md#failed-token-budget-and-denial-logging).

### Dependency / supply-chain audit policy

| Where                                    | Command                                                                                                    | Blocks                                                                                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI `audit` job, every push/PR            | `npm audit --omit=dev`, `npm audit`, then `__tests__/npm-audit.test.js`                                    | No (`continue-on-error`); reports the runtime tree, the dev tree and the bundled dev packages                                                                                             |
| CI `audit-blocking` job, weekly schedule | `npm audit --omit=dev --audit-level=high`, then the bundled-packages part of `__tests__/npm-audit.test.js` | Yes: high/critical runtime advisories, or a high/critical advisory in the dev packages bundled into `public/` (`@rjsf/core`, `@rjsf/utils`, `@rjsf/validator-ajv8`, `react`, `react-dom`) |

`__tests__/npm-audit.test.js` is skipped in `npm test` unless `EDGE_LINK_RUN_NPM_AUDIT=1` is set, so a newly published advisory does not fail unrelated pull requests; each `npm` call in it times out after 120 s. It fails on any runtime advisory and on a high/critical advisory reaching the bundled dev packages. It skips its assertions with a warning when the registry is unreachable, and skips the audit entirely when `SIGNALK_REGISTRY_TEST=1` (the sandboxed Signal K plugin registry harness). Run it locally with `EDGE_LINK_RUN_NPM_AUDIT=1 npx jest __tests__/npm-audit.test.js`. `npm audit --omit=dev --audit-level=high` is the narrower runtime-only check the weekly job runs.

### Packet capture is sensitive data

Packet capture and PCAP export (`/capture/*`) record raw on-the-wire bytes: encrypted payloads, sequence numbers and peer addresses. With no forward secrecy, a stored capture becomes decryptable if the key is later compromised.

- Protect the capture endpoints with a `managementApiToken`; do not run the management API in open-access mode with captures enabled.
- Keep captures only as long as the analysis needs, then delete them. `POST /capture/clear` empties the in-memory buffer without stopping capture; stopping the plugin also empties it.
- Store and transfer exported PCAP files as you would the shared key.
