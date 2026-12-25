# Signal K Edge Link — Security Guide

> Encryption, key management, replay protection and deployment hardening. The wire format is in [protocol-v3-spec.md](protocol-v3-spec.md); settings are in [configuration-reference.md](configuration-reference.md).

---

## Security Properties

| Property                       | Status          | Detail                                                                                                                                                                                                                                 |
| ------------------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data confidentiality           | Strong          | AES-256-GCM                                                                                                                                                                                                                            |
| Data integrity                 | Strong          | GCM auth tag (16 bytes)                                                                                                                                                                                                                |
| DATA/METADATA header integrity | Default on (v3) | HMAC-SHA256 by default; CRC16 only with `authenticatedHeaders: false`                                                                                                                                                                  |
| DATA replay protection         | Strong (v3)     | What has arrived is refused when it comes again, from any address ([below](#replayed-packets)). Requires `authenticatedHeaders`: without it the sequence can be rewritten, and a copy is recognised only among the last 10,000 packets |
| METADATA replay protection     | Strong (v3)     | The last 10,000 packets are recognised when they come again, from any address. Within a session, stale envelopes are dropped                                                                                                           |
| Control packet authentication  | v3 only         | HMAC-SHA256; v1 has no control packets                                                                                                                                                                                                 |
| Forward secrecy                | None            | The same pre-shared key is used for the life of the connection                                                                                                                                                                         |
| Client authentication          | None            | Any holder of the key can connect                                                                                                                                                                                                      |
| Compression side-channel       | Low risk        | Brotli runs before encryption, so packet size is observable                                                                                                                                                                            |

---

## Encryption

Data payloads (v1 packets; v3 DATA, METADATA and FLEET_DATA) are encrypted with AES-256-GCM:

```text
[12-byte random IV] [AES-256-GCM ciphertext] [16-byte auth tag]
```

v3 control packets are not encrypted: their payload is plaintext with a 16-byte HMAC-SHA256 tag. HELLO's JSON, including protocol version and client ID, is readable on the path; HEARTBEAT carries only the tag. The HELLO fields `fleet` and `vessel`, which hold the vessel identity, are each AES-256-GCM encrypted.

The GCM auth tag detects any change to the IV, ciphertext or tag. It does not cover the cleartext v3 packet header; with `authenticatedHeaders` (default `true`) a separate HMAC tag binds the DATA and METADATA header to the ciphertext. Packets that fail authentication are dropped. On the server a failed tag or decryption counts in `encryptionErrors` (an untagged packet where `authenticatedHeaders` is required counts as a general error); on the client a control packet (ACK, NAK, HELLO_ACK) that fails its HMAC counts in `malformedPackets`.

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

### Authenticated packet headers (`authenticatedHeaders`)

The GCM tag covers the encrypted payload, not the cleartext header (type, flags, sequence, payload length). Without header authentication the header is protected only by a CRC16, which an on-path attacker can recompute after flipping bits. The payload still authenticates, but a tampered sequence number or COMPRESSED/MESSAGEPACK flag can make a valid packet be dropped as a duplicate, ACKed under the wrong number, or trigger a spurious resync.

With `authenticatedHeaders: true` (default since 3.0.0), v3 appends a 16-byte truncated HMAC-SHA256 tag to every DATA and METADATA packet, the same construction as for control packets, binding the header to the encrypted payload:

- A receiver with the setting on rejects DATA/METADATA without the `AUTHENTICATED_HEADER` flag (downgrade protection) or with an invalid tag.
- The DATA sequence number is authenticated, so the server's sequence de-duplication works as anti-replay for DATA.
- Cost: 16 bytes and one HMAC per DATA/METADATA packet.
- Both peers must match; a mismatch drops every DATA packet. A receiver with the setting off that receives authenticated packets logs `authenticatedHeaders mismatch` instead of a key-mismatch hint.
- `authenticatedHeaders: false` on both ends restores the legacy CRC-only DATA/METADATA header for a v3 peer that cannot enable it. The packets are still v3 (`0x03`); a v2-only peer cannot use them.

Header authentication is integrity protection. What the server does about copied packets is described below. In a relay chain (boat client → proxy server → proxy client → cloud server), each hop sets `authenticatedHeaders` and `secretKey` independently.

### Replayed packets

A copy of an encrypted packet still carries valid tags. Sent again, it could put an old value, such as an old position or depth, back into Signal K. So the server remembers what has arrived and refuses it when it comes again, from any address, also after the session of the client has expired:

- **DATA** by its sequence in its run: what a client sends from one start to the next, named by the `epoch` in its HELLO. A client before 3.0 sends no epoch and counts from 0 at every start, so this does not cover it.
- **HELLO** when it is not newer than the newest one of its run.
- **The last 10,000 DATA and the last 10,000 METADATA packets** by their content.

DATA counts for the client that sent it, whatever address it comes from, unless `authenticatedHeaders` is off ([protocol-v3-spec.md §3](protocol-v3-spec.md#hello-packet)). So packets that were recorded from another client or from an earlier run do not stop a client's data, nor do copies that are faster than the client's own packets. The server answers at the address that the last HELLO came from, and also at one that new DATA comes from, unless that is a new port of an IP address at which a client has said HELLO.

What remains possible:

- **A recorded packet that has not arrived** counts as new: an attacker can hold one back, or record one that gets lost. Such a HELLO also shows its sender as connected. If it is newer than the last one of the client, the server answers there as well, and sends fleet data only there, until the client's next HELLO. A client from 4.2 on sends that after 5 minutes at most, with fleet sharing after about a minute. Such DATA from another IP address takes the ACKs there, until the client's next DATA or HELLO. Such METADATA from the client's address can make its own look stale until its next HELLO. A HELLO of another client from the client's address, or its DATA if the client has not said HELLO there, keeps the ACKs from the client until its own next HELLO, about 30 seconds later. For a client before 4.1, or one whose clock is behind, that takes until nothing has come from the other one there for 150 seconds. Its data counts meanwhile. If the other one has replaced the client there (see "Address" in the [specification](protocol-v3-spec.md)), fleet data waits for the client's next HELLO, or its next new DATA from there. Such a HELLO or such DATA, sent from there, of a client that has been replaced and has left brings it back: fleet data goes there for it again, and its claim to its vessel stays. With recorded HEARTBEATs after that, this lasts up to about 20 minutes if another client is there, else as long as they come. The ACKs of the other client go there if its HELLO is newer than the client's, if it had the address before and the client has not said HELLO there since or that got lost, if the client has said HELLO from another address since, or if nothing has come from the client there for 150 seconds. A client before 4.5 can take one of these for its own: it loses packets that are on their way, and ignores its own ACKs until it restarts.
- **Somebody who is faster with a copy of every packet, HELLO included,** gets the server's answers instead of the client, because the server answers where the first copy of the HELLO came from. The client's data still counts, but what gets lost is not sent again, no fleet data arrives, and the client reports that nothing answers. That ends at the latest with its first HELLO that is not outrun. If only the HELLO is not outrun, a client that sends less often than every 15 seconds can still miss a request for its full state.
- **An address and port that somebody else gets within 15 seconds** after a packet of a client, for example because a router restarts: as long as the server has not heard the new client there, that can get an ACK of the first one, with the effect described above, or a request for its full state. Up to 4.5.0 this was possible for 5 minutes. A NAT that follows [RFC 4787](https://www.rfc-editor.org/rfc/rfc4787) keeps a UDP mapping for at least 2 minutes.
- **A copy of METADATA from another address that is faster than the packet itself:** with fleet sharing, the server does not take metadata of a member's vessel from there. If the packet also has some of another vessel, that counts, and the packet itself is refused as a copy. The member's metadata then has to wait for the next snapshot.
- **An earlier run can have the numbers that the client gets to next**, by chance: each run starts at a random one of 2 billion. DATA recorded from it then counts as the client's if the server does not know that run, and more than 16,000 such packets, each apart from the others, can stop the client's data until its next HELLO.
- **A restart of the server** empties its memory, so recorded packets count once more.
- **256 runs** are remembered. Those with a session are never forgotten. Of the others, those without an `epoch` go first, each time the one heard the longest ago. DATA of a forgotten one counts once more.
- **100 sessions** are kept for a server connection. If there is no room for another one, the one that is needed least has to go: first one whose client is gone, then one without DATA or an `epoch`. One IP address that has 50 takes none from others whose data arrives. A client that loses its session gets a new one with its next DATA or HELLO, but fleet data and the ownership of its vessel ([protocol-v3-spec.md §15.7](protocol-v3-spec.md)) only after its next HELLO, up to 60 s later.

### Epoch-bound packet authentication (`epochBoundAuth`)

`epochBoundAuth` appends the sender's connection epoch to the HMAC input as a big-endian uint64 ([protocol-v3-spec.md §5.1](protocol-v3-spec.md#51-epoch-bound-authentication-optional)), so a packet authenticates only as part of its run. It limits what is left above:

- After a restart, the server refuses recorded packets until it has a HELLO of their run, which can be a recorded one. Once the client has greeted it again, it also refuses DATA that the client sent before that HELLO, except the packets that the client can send again ([protocol-v3-spec.md §3](protocol-v3-spec.md#hello-packet)).
- DATA and METADATA count only for their own run, so those of another one neither take a number of the client's nor make its metadata look stale.
- The client refuses control packets that are meant for a client with another epoch, or that are from before its last start. An epoch comes from the time of a client's start in milliseconds, so two clients have the same one only by chance.

The `EPOCH_BOUND_AUTH` flag is inside the HMAC-covered header, so clearing it to force a downgrade changes the authenticated bytes. HELLO is always exempt: it establishes the epoch. Wire cost: zero, the tag length is unchanged.

Requirements: off by default. Enable it on both ends, both running 4.0.0 or later. A receiver with it on refuses every DATA and METADATA packet from a sender with it off; a receiver older than 4.0.0 computes the tag without the epoch, so every DATA and METADATA packet from a sender with it on fails authentication. It also requires `authenticatedHeaders` and `protocolVersion: 3`. Upgrade one end, then the other, then enable the flag on both.

Enforcement is in the receiver:

| Sender | Receiver | Result                                                                                                                                                 |
| ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| off    | off      | Works. No epoch binding.                                                                                                                               |
| on     | on       | Works. Protected.                                                                                                                                      |
| on     | off      | This direction works, but unprotected: the receiver accepts unbound packets from any key holder, and captured ones stay replayable as described above. |
| off    | on       | This direction carries nothing. The receiver refuses every DATA and METADATA packet.                                                                   |

Each end is a receiver: the server receives the client's DATA and METADATA, the client receives the server's ACK, NAK and other control packets. A mismatch therefore fails in both configurations. With the client off and the server on, the server refuses DATA. With the client on and the server off, the server accepts DATA, but the client refuses the server's unbound control packets (counted in `stats.malformedPackets` and logged at debug level as `Failed to parse control packet`), so nothing is ACKed and RTT is not measured.

On the server, the last row is counted in `stats.epochAuthMismatches` and logged as a configuration mismatch naming `epochBoundAuth`, not as an authentication failure. The receiver checks for the epoch flag before it verifies the HMAC tag, so a tampered or wrong-key packet without the flag is counted the same way; a rising count points to a configuration mismatch but does not prove one. See [troubleshooting.md](troubleshooting.md#epoch-bound-authentication-epochboundauth).

### Fleet sharing (`fleetSharing`)

Fleet sharing ([protocol-v3-spec.md §15](protocol-v3-spec.md)) sends each client of a server connection the other clients' vessel data.

- **Trust group = one server connection.** Every client of a server connection shares its `secretKey`, so any of them can decrypt another's captured traffic. Fleet sharing does not widen that group: with scope `fleet` the server shares only vessels declared by clients of the same server connection. Use a separate server connection (port and key) for vessels that must not see each other.
- **A relay can bridge two trust groups.** A relay's client connection with fleet sharing brings the upstream fleet's vessels into the relay's tree, and the relay's server connection with scope `all` shares everything in that tree with the relay's own clients. In the other direction, the relay's uplink carries its local vessels upstream as on any relay, and an upstream server with scope `all` shares them with its fleet. Keep scope `fleet` on both servers, or fleet sharing off on the relay's client connection, when the two groups must not see each other's vessels.
- **Vessel ID is encrypted.** HELLO is HMAC-authenticated but plaintext. The client's own vessel context, which usually contains its MMSI, is carried in HELLO only as AES-256-GCM ciphertext.
- **Answers are bound to the HELLO.** Each fleet HELLO carries a fresh nonce; the client adopts a new fleet stream only from a HELLO_ACK echoing its latest nonce, and drops FLEET_DATA for any other stream. FLEET_DATA always carries the HMAC header tag (independent of `authenticatedHeaders`) and is checked by a per-stream replay window before it is decrypted, so a flood of replayed packets costs no decryption and does not use up the inbound packet cap. Under `epochBoundAuth`, fleet packets are bound to the client's epoch like other control packets.
- **Delivery depends on the vessel's NAT mapping.** The server sends fleet data to the address and port that the client's last HELLO came from. When these change, it still goes to the old ones until the next HELLO. If another client has the old ones by then, it can decrypt this data with the same key, but it drops it, since it is not of its own stream. The client's outbound packets, including its heartbeats, keep the vessel's NAT mapping open, and fleet data reaches the vessel only while it is open. Set `heartbeatInterval` (default 25000 ms) below the NAT's UDP timeout. See [troubleshooting.md](troubleshooting.md#fleet-sharing).
- **One owner per vessel: a claim, not a proof.** A vessel can be claimed by one session at a time; the newest HELLO wins (`fleet.identityConflicts`). While fleet sharing is on, the server drops uplink deltas and METADATA entries for a member's vessel from any other session (`fleet.originDrops`) that cannot be the member after a restart ([protocol-v3-spec.md §15.7](protocol-v3-spec.md)). This enforces the current claim: a client that holds the connection's `secretKey` can send a HELLO claiming another vessel and take ownership of it. Clients that must not be able to impersonate each other need separate server connections with separate keys.
- **Replayed HELLOs cannot move ownership.** HELLO authentication does not bind the source address, so a captured HELLO could be replayed from another address. Another session takes a vessel from its live owner only with a HELLO strictly newer than the owner's newest accepted one (`fleet.replayedHellos`). HELLOs are ordered by the tag-covered connection `epoch`, which the client persists and raises on every restart, then the tag-covered `timestamp`, which it writes strictly increasing within a run. So while the owner is live no HELLO it sent earlier, including one from the same millisecond, can displace it, and a vessel restarted with its clock set back is still recognised as newer. A session in the fleet also ignores any HELLO not newer than the one it was last accepted with, so an old HELLO without a fleet request replayed with a member's source address cannot take the member out of the fleet, and neither can one of another run. Residuals: the record is in memory, so right after a _server_ restart, or while the vessel has no live session, a replayed HELLO can claim the vessel until the owner's next HELLO (at most 60 s after it stops receiving fleet packets). A client that cannot persist its epoch (no writable data directory) and restarts with its clock set back cannot reclaim its vessel until its old session expires.
- **No traffic reflection.** A recorded fleet HELLO that the server has not had before can create a session at a spoofed source address, or move the one of its client there. Until the client confirms the stream with a FLEET_ACK or FLEET_NAK from that address, the server has at most one FLEET_DATA in flight to it, with at most 3 retransmits, and starts a new one at most once every 20 s, plus a HELLO_ACK keepalive every 20 s. This ends with the client's next HELLO, or when nothing has come for its session for 5 minutes. So a spoofed address does not get the fleet's data stream, but usually no more than about 6 KB every 20 s: FLEET_DATA packets are normally at most 1400 bytes. A single value too large for one packet travels alone and can make one packet up to the 65,507-byte UDP limit. The spoofed address also gets the ACKs for the client's data, of about 40 bytes each: at most one for each packet that arrives, and one every `ackResendInterval` while none does.
- **The server's own vessel stays private.** A HELLO declaring the server's own vessel is refused (`fleet.identityRejected`), so `includeServerVessel: false` cannot be bypassed by a member claiming that vessel. With `includeServerVessel: true`, a claim accepted before the server resolved its own vessel ID is dropped once it does. A refused claim only keeps the session out of the fleet; its uplink is accepted as from any client holding the key, as it was before fleet sharing, so a client on the same vessel can still feed the server's own vessel.
- **Own data is never accepted from the fleet.** A client discards fleet deltas for its own vessel and drops from its uplink every vessel it learned from the fleet (`fleet.loopDrops`). To keep doing so after a restart, it saves the contexts of those vessels (vessel IDs such as MMSIs, no data) to `instances/<id>/fleet-learned.json` in the plugin data directory, next to the connection's other runtime files. A context not received for 24 h is removed.
- **Bounded inbound work.** Clients cap how many FLEET_DATA they accept per second, and servers cap retransmits per packet and the retransmit queue per client. The values are in [protocol-v3-spec.md §15.10](protocol-v3-spec.md).
- **AES-GCM nonce budget.** IVs are random 96-bit values (`src/codec/crypto.ts`). NIST SP 800-38D limits random IVs to 2^32 encryptions per key. With fleet sharing one key encrypts the uplink of every client plus the fleet traffic to every client: at 100 clients × 10 packets/s in each direction (2,000 packets/s) that limit is reached after about 25 days. Rotate `secretKey` well before that on high-rate hubs (see [Key Rotation](#key-rotation)).

---

## Advanced (v3) control-plane authentication

Every v3 control packet (ACK, NAK, HEARTBEAT, HELLO, META_REQUEST, FULL_STATUS_REQUEST, and the fleet packets HELLO_ACK, FLEET_ACK and FLEET_NAK) carries a 16-byte truncated HMAC-SHA256 tag (the first 16 bytes of the 32-byte output). Without it, any host that can reach the UDP port could forge:

- `FULL_STATUS_REQUEST`, triggering a full snapshot replay toward a spoofed address (a reflection amplifier);
- `META_REQUEST`, triggering a metadata snapshot replay;
- `NAK`, causing spurious retransmissions;
- `HELLO`, creating a spurious server session.

The tag proves origin, not freshness: a captured control packet stays valid and can be replayed, and `epochBoundAuth` does not stop a replay within the same epoch. The client accepts control packets only from its configured peer addresses, except that while a configured hostname awaits its first DNS resolution it accepts HMAC-valid packets from any source for up to 30 s. A server takes a replayed HEARTBEAT for contact: the dashboard shows the client as heard, and the 5 minutes after which an idle session expires start again. The 5 minutes also start again with a replayed FLEET_ACK or FLEET_NAK. For a fleet member that another client has replaced at its address and port (see "Address" in the [specification](protocol-v3-spec.md)), only new DATA and a HELLO start them again. Its claim to its vessel ends with its session. The server ignores a HELLO that it has had before ([more](#replayed-packets)). A replayed NAK cannot redirect retransmissions, which always go to the configured peer, but one replayed from an accepted source, or from anywhere during that grace period, still triggers retransmissions and uses up retransmit attempts.

Bonding heartbeat probes carry an 8-byte truncated HMAC-SHA256 tag; the server drops unverified probes and the client drops unverified responses. Basic (v1) has no control packets and no reliability layer; use it only on trusted or private links.

---

## Key Rotation

There is no online key rotation. To rotate:

1. Update `secretKey` at the same time on the server and on every client that uses it. A fleet server shares one key with all its clients; a client left on the old key disconnects.
2. Restart the plugin on each of them.
3. During the change, packets under the old key are dropped: on the server they count in `encryptionErrors`, on the client (ACKs and other control packets) in `malformedPackets`.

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
