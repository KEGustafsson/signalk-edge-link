# Signal K Edge Link Protocol v3.0 Specification

## 1. Introduction

The Signal K Edge Link Protocol v3.0 is a binary UDP protocol designed for reliable, bandwidth-efficient transmission of Signal K delta data between vessels and shore servers. It operates in challenging maritime network environments including cellular edge areas, satellite links, and multi-path connections.

The v3 protocol adds a binary packet header layer to the v1 (Basic) encryption/compression pipeline, enabling:

- **Sequence tracking** for packet loss detection
- **Packet type differentiation** (DATA, ACK, NAK, HEARTBEAT, HELLO)
- **Flag-based feature negotiation** (compression, encryption, msgpack, path dictionary)
- **CRC16 integrity checking** at the header level
- **HMAC-SHA256 authentication** on all control packets
- **ACK/NAK retransmission** for reliable delivery (target >99.9% at 5% loss; measured >99% in the Phase 7 tests)
- **Dynamic congestion control** of the send interval from RTT and packet loss
- **Connection bonding** with automatic failover between primary/backup links
- **Backward compatibility** with the v1 (Basic) protocol (auto-detection via magic bytes)

> **Protocol history.** An earlier reliable-transport version (v2) used a CRC-only,
> unauthenticated control plane. It was removed in 3.0.0 because any host that could
> reach the UDP port could forge control packets. On the wire the node now speaks v3
> only; a stored `protocolVersion: 2` is accepted for config back-compat and silently
> coerced to `3`. See §5.

## 2. Packet Format

All multi-byte integers are big-endian (network byte order).

### Wire Format

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     Magic (0x534B = "SK")    |   Version     |     Type      |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     Flags     |                Sequence Number                |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|  Seq (cont.)  |              Payload Length                   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| PLen (cont.)  |           CRC16 (CCITT)       |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
|                      Payload (variable)                       |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

### Header Fields (15 bytes total)

| Offset | Size    | Field    | Description                                  |
| ------ | ------- | -------- | -------------------------------------------- |
| 0      | 2 bytes | Magic    | `0x53 0x4B` ("SK") - identifies v3 packets   |
| 2      | 1 byte  | Version  | `0x03` for v3 protocol                       |
| 3      | 1 byte  | Type     | Packet type (see section 3)                  |
| 4      | 1 byte  | Flags    | Feature flags (see section 4)                |
| 5      | 4 bytes | Sequence | Packet sequence number (uint32, big-endian)  |
| 9      | 4 bytes | Length   | Payload length in bytes (uint32, big-endian) |
| 13     | 2 bytes | CRC16    | CRC-CCITT checksum of header bytes 0-12      |

## 3. Packet Types

| Value | Name                | Direction       | Description                                                        | Payload                             |
| ----- | ------------------- | --------------- | ------------------------------------------------------------------ | ----------------------------------- |
| 0x01  | DATA                | Client → Server | Signal K delta data                                                | Encrypted/compressed delta          |
| 0x02  | ACK                 | Server → Client | Cumulative acknowledgement                                         | uint32 acked sequence + HMAC tag    |
| 0x03  | NAK                 | Server → Client | Negative acknowledgement                                           | Array of uint32 missing seqs + HMAC |
| 0x04  | HEARTBEAT           | Bidirectional   | Keep-alive                                                         | 16-byte HMAC tag only               |
| 0x05  | HELLO               | Client → Server | Connection establishment                                           | JSON with protocol info + HMAC tag  |
| 0x06  | METADATA            | Client → Server | Signal K path metadata (units, ...)                                | Encrypted/compressed meta envelope  |
| 0x07  | META_REQUEST        | Server → Client | Demand a fresh metadata snapshot                                   | 16-byte HMAC tag only               |
| 0x08  | FULL_STATUS_REQUEST | Server → Client | Demand a full values-snapshot replay (e.g. after a server restart) | 16-byte HMAC tag only               |
| 0x09  | HELLO_ACK           | Server → Client | Capability answer to HELLO; fleet keepalive (§15)                  | JSON + HMAC tag                     |
| 0x0A  | FLEET_DATA          | Server → Client | Other vessels' deltas (§15)                                        | stream id + encrypted delta + HMAC  |
| 0x0B  | FLEET_ACK           | Client → Server | Cumulative acknowledgement of FLEET_DATA (§15)                     | stream id + uint32 seq + HMAC       |
| 0x0C  | FLEET_NAK           | Client → Server | Missing FLEET_DATA sequences (§15)                                 | stream id + uint32[] + HMAC         |

### DATA Packet

Carries Signal K delta data through the processing pipeline:

1. Delta batch collected (1-50 deltas per batch)
2. Serialized (JSON or MessagePack)
3. Optionally path-encoded (path dictionary)
4. Compressed (Brotli, quality [`brotliQuality`](configuration-reference.md#client-only-sending-options))
5. Encrypted (AES-256-GCM with unique IV)

An update whose structured `source` object the client sent before may carry
`"source": "#<digest>"` instead: `#` and the first 12 characters of the
base64url SHA-256 of the object's canonical JSON (object keys sorted at every
level). The receiver replaces the reference with the object it received under
that digest from the same client; a string `source` is never a Signal K source
object. See [Source elision](architecture-overview.md#source-elision).

The resulting ciphertext is the packet payload. Wire format of the payload:

```
[IV (12 bytes)][Encrypted Data][GCM Tag (16 bytes)][HMAC tag (16 bytes), when AUTHENTICATED_HEADER is set]
```

With `authenticatedHeaders` (the default) the sender sets flag `0x10` and appends a 16-byte HMAC tag over header bytes 0-12 and the AES-GCM output (§5); the header Length field counts it. Per-packet overhead is 15 (header) + 12 (IV) + 16 (GCM tag) + 16 (HMAC tag) = 59 bytes, or 43 bytes with `authenticatedHeaders: false` on both ends. METADATA uses the same layout.

#### DATA plaintext

After decryption and Brotli decompression the payload is one of:

1. A JSON array of Signal K deltas, or the same array in MessagePack (`MESSAGEPACK` flag).
2. With `useCompactDeltas` (MessagePack only), an array of compact deltas, each a 2-element array:

   ```text
   [context, [update, update, ...]]
   update = [source, $source, timestamp, [[path, value], ...], [[path, meta], ...] | null]
   ```

   Every update tuple has exactly 5 slots; an absent `source`, `$source`, `timestamp` or meta list is `null`. The receiver tells the two forms apart by the first element: an array whose second slot is an array is a compact delta, an object is a standard delta.

3. A single delta object, or an object whose values are deltas, accepted from older senders.

With `PATH_DICTIONARY` set, a `path` (in standard or compact form) may be a number from the path dictionary instead of a string. A receiver that does not know the number drops the value and counts it in `unknownPathIdValues` (server pipeline metrics). The HELLO `pathDictionary` field lets the peers detect a differing table before that happens.

With `useValueDedup`, a value equal to the last value the sender sent for the same `(context, path)` is replaced by the object `{"$$": "dup"}`. The receiver keeps the last absolute value per `(context, path)` and the DATA sequence that carried it, and expands the sentinel to it, unless:

- it holds no value for that path, or
- a DATA sequence after the one that carried the cached value and before this packet has not been delivered (still missing, or given up). That packet may have carried a new absolute value, which the sentinel refers to.

In both cases the value is dropped and the server sends FULL_STATUS_REQUEST (at most once per 30 s per session; a restart of the client or a `resync` HELLO lifts that wait, a tracker resynchronisation alone does not), which makes the client clear its dedup cache and resend absolute values. An absolute value from a sequence older than the one that wrote the cache is delivered but not cached. The server discards a session's cache at a `resync` HELLO, when the window of the session starts from another sequence, and when a new packet has a sequence that another one has had (§3, HELLO). A genuine value of exactly the shape `{"$$": "dup"}` cannot be distinguished from the sentinel; the sender sends it verbatim and uncached.

#### DATA test vector

Key `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` (hex), `authenticatedHeaders` on, `epochBoundAuth` off, sequence 100, flags `0x13` (COMPRESSED, ENCRYPTED, AUTHENTICATED_HEADER), IV `a0a1a2a3a4a5a6a7a8a9aaab`. The Brotli stream is given as input, because Brotli encoders may produce different bytes for the same plaintext; it decompresses to

```json
[
  {
    "context": "vessels.self",
    "updates": [{ "values": [{ "path": "navigation.speedOverGround", "value": 3.5 }] }]
  }
]
```

| Field              | Hex                                                                                                                                                                                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Brotli stream      | `1b6600a02c0e6c1b49f61d415a08e291fce16a91ad99bdc5a2d3355d65765ac4e5a96f8ac8cde9e480fd3bfd01760ba84c8296dc028cab9d3cd8a75b892e49c1346267bb1e058aa7490736bb5e1da2a4b78b6b`                                                                                                                       |
| Packet (142 bytes) | `534b030113000000640000007f1e1da0a1a2a3a4a5a6a7a8a9aaabfd7e7c8d69c56ea42b939a925d72224f8c4d33813f2effa93edd13db1add2fc537df287567efbad9df613f35080c88510b99d094605cb1e37d86ac052d5ecc7180dee2d42ea06e47bde5c9a3d1d36e1e7a80c06ed6147d0ad89d8021ffeda10d0e05e61fa8e1e5392fc75093f9db36260fcba5` |

Header: magic `534b`, version `03`, type `01`, flags `13`, sequence `00000064`, Length `0000007f` (127 = 12 IV + 83 ciphertext + 16 GCM tag + 16 HMAC tag), CRC `1e1d`. The last 16 bytes are the HMAC tag. `__tests__/v2/data-vector.test.js` rebuilds the packet with the builder, recomputes the HMAC and GCM independently, and decodes it with the parser.

### ACK Packet

Payload, followed by a 16-byte HMAC-SHA256 authentication tag (see §5):

| Bytes | Field         | Notes                                                                                                                                                                                |
| ----- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0-3   | ackedSeq      | uint32 cumulative acknowledged sequence. All packets up to and including it have been received (or given up on, §6).                                                                 |
| 4-7   | receiveWindow | Optional uint32. The server sends `maxGapTracking` (1024): how many sequences ahead of `ackedSeq` it tracks before it resynchronises. Advisory; no client acts on it.                |
| 8-9   | ackDelayMs    | Optional uint16, present only with `receiveWindow`. Milliseconds from receipt of DATA `ackedSeq` to sending this ACK, clamped to 65535. Omitted when that receipt time is not known. |

A 4.5.0 or later server sends the 10-byte form when it knows when DATA `ackedSeq` arrived, and the 4-byte form otherwise. A client acts on bytes 0-3. A 4.5.0 or later client also subtracts `ackDelayMs` from its RTT sample, because in-order data is acknowledged from the `ackInterval` timer and the sample would otherwise include up to that interval of hold time; an earlier client does not act on the bytes after `ackedSeq`.

ACKs are sent periodically by the server to confirm receipt. The client uses cumulative ACKs to clear its retransmission queue.

### NAK Packet

Payload: N × 4 bytes (each uint32 a missing sequence number) followed by a 16-byte HMAC-SHA256 authentication tag (see §5). Sent when the receiver detects gaps in the sequence. The client retransmits the requested packets from its retransmission queue.

Retransmission limits:

- Maximum retransmit attempts per packet: 3
- Retransmit queue capacity: 5,000 packets
- Packets exceeding max attempts are discarded

### HEARTBEAT Packet

Payload: a 16-byte HMAC-SHA256 authentication tag only. The client sends HEARTBEAT every `heartbeatInterval` (default 25,000 ms, range 5,000-120,000 ms) to keep NAT mappings on the path open. The server does not reply to it; RTT is measured from ACKs of DATA packets that were not retransmitted.

### HELLO Packet

Payload: JSON string with connection metadata, followed by a 16-byte HMAC-SHA256 authentication tag (see §5):

```json
{
  "protocolVersion": 3,
  "clientId": "vessel-xxx",
  "timestamp": 1707321234567
}
```

`timestamp` is milliseconds since the epoch by the client's clock, strictly increasing across the HELLOs of one client process: a HELLO in the same millisecond as the previous one, or after a backward clock step, carries the previous value plus 1. The server relies on this (below and §15.7): of one run it takes only HELLOs with a higher `timestamp` than the last one, and a missing one counts as 0.

Optional fields (a receiver ignores fields it does not know):

| Field            | Type     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `instanceId`     | string   | Plugin instance; namespaces source attribution on the server.                                                                                                                                                                                                                                                                                                                                                            |
| `capabilities`   | string[] | Supported features; `fleet-v1` requests fleet sharing (§15).                                                                                                                                                                                                                                                                                                                                                             |
| `epoch`          | number   | Names the run of the client: what it sends from one start to the next (below). Raised on every client restart (§5.1).                                                                                                                                                                                                                                                                                                    |
| `fleet`          | string   | Encrypted fleet identity (§15.2).                                                                                                                                                                                                                                                                                                                                                                                        |
| `resync`         | `true`   | Request to drop the session's value-dedup state (below). Sent by a client after a bonding link switch.                                                                                                                                                                                                                                                                                                                   |
| `pathDictionary` | string   | Identifier of the sender's path dictionary: the first 8 hex digits of SHA-256 over `path=id` lines sorted by ID, joined with `\n`. Sent when the client dictionary-encodes paths. The server logs once per session when it differs from its own.                                                                                                                                                                         |
| `vessel`         | string   | Which boat the client is on: base64 of the AES-256-GCM encryption (§10, same key) of `{"context": "vessels.<urn>", "name": "<vessel name>"}`. `name` is absent when unknown, and at most 64 characters. Omitted while the client does not know its own context, or if that takes more than 256 bytes as JSON. The server uses it to list its clients and to tell apart those that share a `clientId`; it grants nothing. |

**Runs.** The server keeps what it knows of a client for each run: which DATA has arrived, and the session. A packet belongs to its run as follows:

- HELLO: by its `epoch`, from any address.
- DATA: by the epoch that its tag is bound to (§5.1), else by its sequence (below), from any address.
- FLEET_ACK and FLEET_NAK: to the run whose stream they name, at the address and port that they come from. If their tag is bound to an epoch, only if the run has this epoch.
- METADATA: to a run whose last HELLO came from the same address and port: the one heard last there. If its tag is bound to an epoch, to the run with that epoch, also if only its last new DATA came from there.
- HEARTBEAT: to the run whose sequence it has, as for DATA after an outage (below). Only the runs count whose last HELLO, or whose last new DATA, came from the same address and port. If its tag is bound to an epoch, to the run with that epoch.

**Address.** A run is where its last HELLO came from, and the server sends to it there. A mobile network can give the client another IP address, or its router another port. With `authenticatedHeaders`, its DATA still counts then:

- The server answers it at the new address as well, with NAK and its requests, if no client at that IP address has said HELLO, or if it has answered at exactly that address and port before. Not while another client that has said HELLO from there is the one heard last there. ACKs go to the new address only (below), HELLO_ACK and FLEET_DATA after the client's next HELLO.
- Else the client gets no answer there. It says HELLO again after 30 s without one (below), and then the server sends the last ACK and all that follows there.

The server remembers the last 512 of these, IP addresses and address-port pairs counted together.

Several runs can be at one address and port, because the client has restarted or another one has got the address. The server sends no NAK, META_REQUEST, HELLO_ACK or FLEET_DATA there for a run that another one has replaced, and counts no NAK round until it can ask that client again.

As a rule, the run with the latest HELLO replaces the others there. If the HELLOs name one client on one vessel, `(epoch, timestamp)` tells which run is the later one, and the earlier one never replaces it. Else the `timestamp` tells it, but the clock of a client can be wrong. So a client also replaces those that came there before it when it confirms its new fleet stream (§15.5). The number of a stream is random, so a recorded packet is unlikely to do that. And it replaces those that are silent while it sends DATA or HELLOs from there: after 15 s if they have not been heard since it came there, else after 150 s. HEARTBEAT, FLEET_ACK and FLEET_NAK can be recorded, so without new DATA or a HELLO they count for 10 minutes only. An idle client from 4.2 on says HELLO every 5 minutes.

A run stays replaced until its next HELLO, or its next new DATA from there, also if the other one leaves.

An ACK goes to one of two places: where the last new DATA of the client came from, or the address and port of its last HELLO. These differ after a change of address, or if somebody else is faster with a copy. It goes to the one that the server has heard the client from last, also by a HEARTBEAT or by DATA that has arrived already.

An ACK or a FULL_STATUS_REQUEST can do harm at another client. Clients before 4.5 accept an ACK that is ahead of all that they have sent. Then they drop packets that have not arrived, and ignore their own ACKs. So the server keeps an ACK back while it is ahead of the numbers that have lately come from where it goes: these can be of another client that is at nearly the same ones. A proxy passes a FULL_STATUS_REQUEST on to all of its own clients. The server sends both only to an address and port that it has heard their client from in the last 15 s. That makes it unlikely that somebody else has them by then, but not impossible ([security guide](security.md#replayed-packets)). And it keeps both back while another client can be there, as far as it knows. As a rule, that takes until new DATA or a HELLO of their own client comes from there. It has to be a HELLO if the other client has said one there after their own client, or has said one anywhere and their own client none there. A client that has said HELLO from another address and port since counts as gone from there. Clients from 4.1 on say one after 30 s without an ACK. For a client that does not, or whose `timestamp` is earlier than that of the other one, new DATA is enough again when nothing has come from the other one there for 150 s, or 150 s after that one has been replaced. The DATA of the client counts meanwhile, and it gets NAKs, so what got lost is sent again.

**DATA without a bound epoch.** The server knows which sequence a client sends next, from its last HELLO and the DATA since. One packet that is more than 1024 ahead of it, or behind what the client can send again, does not change that, since it can be of somebody else. Two in a row do. Up to 1024 sequences before the next one count as sent again, or 65,536 after a HELLO with `resync`.

- DATA that has not arrived in any run is of the nearest one: one that the client can send again, or at most 1024 ahead of its next one or of other DATA that has arrived in the run. If one with an `epoch` and one that has had no HELLO are that near, it is of the one with an `epoch`. After an outage it can be further ahead of these: by 8192, plus one for each millisecond since the run was last heard, of which at most 65,536 count. If there is none, the server does not know its client (below).
- DATA that has arrived in any run is a copy, and is refused. Not at the address and port of a run that has not had it and is at most 1024 from it: then two clients have used the same sequence by chance.
- The server knows the last 10,000 DATA packets by their content. It refuses a copy of these whatever its sequence, and takes another packet with the same sequence for new.
- Without `authenticatedHeaders` anybody can change the sequence, so only the runs at the address and port that the packet comes from count.
- A client that sends no `epoch` has one run at its address and port for all its starts. Its sequences are not refused.

What has not arrived stays open, however many sequences came after it. For each run the server keeps 16,384 gaps. If there are more it gives up the smallest one, and at the client's next HELLO it opens those from the sequence of the HELLO on again.

**Unknown clients.** After a restart of the server, packets arrive before a HELLO. A client can also come back after a long outage, or get the address of another one. DATA and METADATA that belong to no run that the server knows count then for a run without an `epoch` at the address and port that they come from, if the server answers there (above). Else it refuses them until the next HELLO from there, for example from a client that has restarted with another port. Bound to an epoch, they are always refused before the HELLO. Clients before 4.1 say HELLO only when they start, later ones also when nothing answers.

A HELLO takes over what has arrived around its sequence in the runs that have had no HELLO, and the session of the client goes on with that and asks for what is missing. They can be at any address, but without `authenticatedHeaders` or an `epoch` only at that of the HELLO. Another client without a HELLO can be that near by chance. What it has sent then counts for this one too, so a lost packet of this one with the same sequence is not asked for.

**Window.** ACK and NAK follow the client. DATA that is new is delivered wherever the window of the session is. The window goes back to the client when two packets in a row come from behind it, unless at most 1024 follow them and all of these have arrived: then they were only late. It also goes back if it knows their sequences already, and at a HELLO without `resync` whose sequence it has passed without having it.

**Header sequence.** The client's packet builder writes its next DATA sequence into the HELLO header:

- A session that has had no DATA yet takes it as its baseline, so a lost first DATA packet is NAKed. Not with `resync`: the client then first resends what the old link left unacknowledged, from before this sequence.
- DATA that is bound to an epoch is refused if the client can have sent it before the first HELLO of its run that this server has had, since it can have arrived before the server was restarted: one packet for each millisecond from `epoch` to `timestamp`, and at most 2^24. The last 1024 of these are accepted, or the last 65,536 if that HELLO carries `resync`.

Sent at connection establishment to identify the client and negotiate
protocol version, retried with exponential backoff until any control packet
proves the server holds a session for this source port.

The client sends HELLO again, with fleet sharing also as in §15.3:

- After 30 seconds without an ACK while packets wait for one. With
  `epochBoundAuth`, a server that was restarted refuses them without an answer.
- When the server acknowledges DATA after 5 seconds or more without an answer: it
  may have a new session for the client by then, or see a new address. This one is
  repeated once, after 30 seconds.
- Every 5 minutes: a server that was restarted in less than 5 seconds acknowledges
  DATA in a new session, which has neither the client's identity nor its epoch.

The server ignores a HELLO that is not newer, by `timestamp`, than every earlier
one of its run, so a copy does nothing. The
[security guide](security.md#replayed-packets) says what a recorded HELLO that
has not arrived before can do.

Optional `"resync": true`: sent by a bonded client after a failover or failback,
on the new link, until the server answers there. The server drops the session's
value-dedup cache and re-arms its full-status requests. If more than 1024
packets lie between its window and this HELLO, the window starts anew with the
next DATA. A restarted client needs no `resync`: its run has a session of its
own. A server up to 4.5.0 has a session for each address and port, not for each
run. The one behind the new link can expect a sequence from before the last
switch, so that server drops its expected sequence as well, and the next DATA
starts a new baseline. A server built before this field ignores it.

### METADATA Packet (0x06)

Optional packet type carrying Signal K path metadata (`units`, `description`,
`zones`, `displayName`, ...) so the server can populate `updates[].meta[]` for
the local Signal K instance.

**Sequence space.** METADATA carries an independent uint32 sequence number
that does not advance the DATA sequence counter. METADATA is therefore outside
the cumulative ACK/NAK stream — losing or reordering METADATA never generates
spurious DATA NAKs.

**Reliability.** METADATA is **not** ACK/NAK'd. Loss is recovered at the
application level by:

- Periodic full-snapshot resend at `intervalSec` cadence
- Server-initiated `META_REQUEST` (0x07) on first contact from a new session
- Sender-restart detection: `seq` starts at 0 again. The server keeps the last
  `seq` and the chunks for each run of a client, also without a session, and a
  restarted client has a run of its own. A receiver MUST also take an envelope with
  `seq == 0` for a restart when the last `seq` was 8 or more, and forget the last
  `seq` and the chunks rather than dropping the envelope as stale. If METADATA is
  not bound to an epoch (§5.1), the server forgets them as well at every HELLO that
  it does not ignore, so one envelope of somebody else with a high `seq` does not
  hide the client's own for good. METADATA starts no session.
- Anti-replay: the server refuses a copy of one of the last 10,000 METADATA
  packets that it has used, from any address and also after the session has expired. The header
  sequence cannot tell a copy: it starts at 0 in every run.

**Payload pipeline** (mirrors DATA):

```text
envelope → JSON|MessagePack → Brotli → AES-256-GCM
```

with the same flag bits (`COMPRESSED`, `ENCRYPTED`, `MESSAGEPACK`,
`PATH_DICTIONARY`).

**Envelope schema** (versioned):

```json
{
  "v": 1,
  "kind": "snapshot" | "diff",
  "seq": <uint32>,
  "idx": <uint32>,
  "total": <uint32>,
  "entries": [
    { "context": "vessels.urn:mrn:imo:mmsi:12345",
      "path": "navigation.speedOverGround",
      "meta": { "units": "m/s", "description": "Speed over ground" } },
    ...
  ]
}
```

- `v` — envelope schema version, currently `1`. Receivers MUST drop envelopes
  whose `v` they do not understand.
- `kind` — `"snapshot"` for a full re-broadcast (additive over `meta[path]`,
  not full-state replacement); `"diff"` for an incremental update derived from
  live `updates[].meta[]` events.
- `seq` — monotonic per sender, identifies the **batch**. Multi-chunk batches
  share one `seq`. Receivers MUST drop envelopes whose `seq` is behind the
  last-seen value in uint32 space (wrap-aware comparison: distance ≥ 0x80000000
  ⇒ stale).
- `idx`, `total` — chunk index / count within a batch. Receivers MAY apply
  chunks individually (current additive semantics) and MUST drop exact
  `(seq, idx)` replays within the same batch.
- `entries[].path` — string, or path-dictionary integer when the
  `PATH_DICTIONARY` flag is set on the packet header.

**Receiver semantics.** Each entry is dispatched to the local Signal K server
as a Signal K delta with `updates[].meta[]`:

```json
{
  "context": "<entry.context>",
  "updates": [{
    "timestamp": "<now>",
    "values": [],
    "meta": [{ "path": "<entry.path>", "value": <entry.meta> }]
  }]
}
```

Implementations SHOULD batch entries by context (one `app.handleMessage`
per context, not per entry) for snapshot efficiency.

### META_REQUEST Packet (0x07)

Control packet. Server → Client. Payload: a 16-byte HMAC-SHA256 tag (see §5).

Sent by the server **once per session** when a HELLO arrives, to demand an
immediate metadata snapshot rather than waiting up to `intervalSec` for the
client's next periodic resend.

The client SHOULD rate-limit its response to at most one snapshot per ~5
seconds to protect against malformed or hostile receivers spamming requests.

### FULL_STATUS_REQUEST Packet (0x08)

Control packet. Server → Client. Payload: a 16-byte HMAC-SHA256 tag (see §5).

Sent by the server, with separate limits, on either trigger: **at most once
per session** when the operator enabled `requestFullStatusOnRestart` and a
HELLO (or first DATA) from a client arrives, and — independent of that option
— **at most once per 30 s per session** when a value-dedup sentinel cannot be
expanded (see [DATA plaintext](#data-plaintext)): the session has no cached baseline for its
path, which is the signature of a receiver that lost its dedup cache (server
restart, session expiry/eviction) while the sender kept deduping, or a packet
before it was lost. Without the replay those paths would stay absent until
their values actually changed. Because the limits are separate, losing the
eager request does not stop the sentinel trigger from asking. Both are
re-armed when the session resets its baselines (sender restart, or an honoured
resync HELLO).

The server also sends it, independent of those options and of their limits:

- when it gives up on missing DATA sequences after their NAK rounds. The
  cumulative ACK then moves past them, so a client whose NAKs were all lost
  cannot tell those packets from delivered ones, and its value-dedup baseline
  no longer matches the server's. The sequences of one loss burst are given
  up on together and get one request; a later gap gets its own;
- when a DATA update carries a `source` reference whose object the server
  does not hold, at most once per second per session. It is repeated while
  such references keep arriving, so a lost request is not final.

A request that cannot be sent, or that another client could get instead (see
[HELLO](#hello-packet)), is tried again with the client's next DATA or HELLO, also
if that starts another session, and with its next HEARTBEAT if it still has one.
It is lost if the server forgets the client's run meanwhile: it remembers 256
runs. A client that the server does not know yet, after a restart of the server or a
long outage, is not asked if it says HELLO from another address. If another client
says one at its address and port first, that one is asked instead.

On receipt the client clears its value-dedup and `pathThrottle` baselines and
sends every structured `source` again on its next update, even when the
replay itself is rate-limited. The client
walks the current Signal K tree and replays every leaf as a synthetic
delta through the normal DATA pipeline — so a server that lost in-flight
state across a restart can rebuild it without waiting for the next live
update on each path.

The client rate-limits FULL_STATUS_REQUEST handling to at most one replay
per 10 seconds. In multi-hop proxy chains, when a client-mode instance
receives FULL_STATUS_REQUEST it MAY cascade the request to all clients
connected to a co-located server-mode instance, so a tree restart at the
top of the chain replays all the way to the leaves.

### METADATA Packet — Source Snapshot Variant

The METADATA packet type (0x06) also carries periodic source-tree
snapshots. The envelope is structurally identical to the metadata
envelope above, but uses `kind: "sources"` and replaces `entries` with a
`sources` object copied from the sender's `app.signalk.retrieve().sources`
tree. Receivers MUST verify both the envelope schema version (`v`) and
recognize `kind: "sources"`; unknown `kind` values are dropped.

A separate per-sender sequence counter (server-side) prevents source
resends from making in-flight metadata chunks look stale.

Receivers MUST validate the merged tree to prevent an authenticated
peer from polluting the local Signal K tree with arbitrary content:
provider keys are restricted to printable ASCII, key length and string-
value length are capped, the per-snapshot provider count is bounded,
the key count of every object in the merged tree is bounded, keys that
name an `Object.prototype` member (`hasOwnProperty`, `toString`, ...)
are rejected, and recursion depth is limited. Exact numeric limits are
implementation-defined.

### v1 metadata transport

The legacy v1 (Basic) wire format has no packet-type byte, so meta cannot be
multiplexed onto the DATA port without confusing existing v1 receivers.

**v1 therefore carries no metadata.** Metadata transport requires protocol v3,
which uses the METADATA packet type (`0x06`) on the main data port.

> An earlier design proposed a separate metadata UDP port (`udpMetaPort`) with
> the 4-byte ASCII magic `SKM1` prefixed inside the encrypted plaintext. It was
> never implemented; no such option exists in the configuration schema or the
> runtime.

## 4. Flags

Byte 4 of the header contains feature flags:

| Bit | Mask | Name                 | Description                                                                                                                                                                                                                          |
| --- | ---- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0   | 0x01 | COMPRESSED           | Payload is Brotli compressed                                                                                                                                                                                                         |
| 1   | 0x02 | ENCRYPTED            | Payload is AES-256-GCM encrypted                                                                                                                                                                                                     |
| 2   | 0x04 | MESSAGEPACK          | Data serialized with MessagePack (vs JSON)                                                                                                                                                                                           |
| 3   | 0x08 | PATH_DICTIONARY      | Paths encoded with path dictionary                                                                                                                                                                                                   |
| 4   | 0x10 | AUTHENTICATED_HEADER | DATA/METADATA carry a trailing HMAC tag binding the header to the AEAD ciphertext (default on in v3; both peers must use the same `authenticatedHeaders` setting)                                                                    |
| 5   | 0x20 | EPOCH_BOUND_AUTH     | The trailing HMAC tag additionally covers the sender's connection epoch (see §5.1). Opt-in via `epochBoundAuth`; both peers must agree and both must run 4.0.0+. Never set on HELLO, which is the packet that establishes the epoch. |
| 6-7 | -    | Reserved             | Must be 0                                                                                                                                                                                                                            |

Both client and server must agree on flag settings via configuration. Mismatched flags will cause decoding failures.

## 5. CRC16 Checksum and Control-Packet Authentication

The CRC16 field in the 15-byte header uses the CRC-CCITT polynomial (0x1021) with initial value 0xFFFF.

The checksum is computed over header bytes 0 through 12 (everything except the CRC16 field itself). This provides header integrity verification without the overhead of checksumming the entire payload (DATA/METADATA payloads carry their own AES-GCM authentication tag).

Packets with invalid CRC16 are silently discarded.

### Control packet authentication — HMAC-SHA256

Every control packet (ACK, NAK, HEARTBEAT, HELLO, META_REQUEST,
FULL_STATUS_REQUEST) carries a **16-byte truncated HMAC-SHA256 tag** (the
first 16 bytes of the 32-byte HMAC output) appended after the payload:

| Packet              | Base payload      | v3 payload (on the wire)             |
| ------------------- | ----------------- | ------------------------------------ |
| ACK                 | `uint32 ackedSeq` | `uint32 ackedSeq` + 16-byte HMAC tag |
| NAK                 | N × `uint32 seq`  | N × `uint32 seq` + 16-byte HMAC tag  |
| HEARTBEAT           | (empty)           | 16-byte HMAC tag only                |
| HELLO               | JSON payload      | JSON payload + 16-byte HMAC tag      |
| META_REQUEST        | (empty)           | 16-byte HMAC tag only                |
| FULL_STATUS_REQUEST | (empty)           | 16-byte HMAC tag only                |

The HMAC tag covers `header[0..12] ‖ payload`, keyed by the shared
`secretKey`. The header CRC16 remains in place for fast corruption detection.

DATA (`0x01`) and METADATA (`0x06`) payloads are authenticated by their
AES-256-GCM tag. With `authenticatedHeaders` (default on) they also carry the
same 16-byte HMAC tag, computed over `header[0..12] ‖ AES-GCM output`, with
flag `0x10` set and the tag counted in the header Length; this binds the header
(type, flags, sequence, length) to the ciphertext. With `authenticatedHeaders:
false` on both ends they carry no HMAC tag and flag `0x10` is clear.

### 5.1 Epoch-bound authentication (optional)

When both peers enable `epochBoundAuth`, the tag additionally covers the
sender's **connection epoch** — the monotonic value the client advertises in its
HELLO — appended as a big-endian uint64:

```text
tag = HMAC-SHA256(secretKey, header[0..12] ‖ payload ‖ uint64(epoch))[0..15]
```

The width is 64 bits because the epoch is millisecond wall-clock scale
(`max(Date.now(), stored + 1)`), which does not fit in 32 bits. Truncating it
would make any two epochs 2^32 ms apart — just under 50 days — produce the same
tag, restoring the cross-epoch replay this binding exists to prevent.

Packets carrying an epoch-bound tag set the `EPOCH_BOUND_AUTH` flag (bit 5).
The flag is inside the HMAC-covered header, so an attacker cannot strip it to
force a downgrade: clearing the bit changes the authenticated bytes and the tag
no longer verifies.

**HELLO is always exempt.** It is the packet that establishes the epoch, so the
receiver has no value to verify against until it has been processed.

**What this closes.** The server finds the run of an unbound DATA packet by its
sequence (§3, HELLO), and after its own restart it does not know what arrived
before. A captured packet can be accepted once more then. A bound
packet authenticates _only_ as part of its run: the server refuses it until it has
had a HELLO of that run, and even then DATA that the client can have sent before that
HELLO (§3, HELLO). The client refuses control packets from before its last start.

**Compatibility.** Off by default. A peer that does not implement the flag
computes the tag without the epoch, so **both ends must enable it and both must
run 4.0.0 or later**; otherwise every packet fails authentication. It adds no
bytes on the wire.

### Why HMAC matters

A CRC trailer is **not** a security primitive. The removed v2 control plane used
CRC only, so any host that could reach the UDP port could mint a valid control
frame:

- A spoofed `HELLO` creates a server-side session.
- A spoofed `FULL_STATUS_REQUEST` triggers a full-tree snapshot replay toward the spoofed source address (usable as a reflection amplifier).
- A spoofed `NAK` causes spurious retransmissions.
- A spoofed `META_REQUEST` triggers a meta snapshot replay.

v3 closes all of these: forging a control frame requires knowledge of the
shared secret. Only a peer holding `secretKey` can mint a valid v3 control
frame. Use v1 (Basic, no reliability layer) only on trusted/private links.

## 6. Sequence Numbers

- Sequence numbers are unsigned 32-bit integers (0 to 4,294,967,295), compared in serial-number arithmetic
- A client starts each pipeline at a random sequence in [1, 2^31)
- DATA packets increment the sequence by 1 after each send
- ACK, NAK, HEARTBEAT, and HELLO packets use the current sequence without incrementing; the HELLO sequence is therefore the next DATA sequence (§3, HELLO)
- METADATA and FLEET_DATA have their own sequence spaces, starting at 0
- Sequence wraparound occurs from 0xFFFFFFFF back to 0x00000000

### Loss Detection

The receiver maintains a `SequenceTracker` that:

1. Takes its baseline from the HELLO sequence, or from the first DATA when no HELLO has set one. It decides what is acknowledged and asked for, not what is delivered: DATA from before it is new if it has not arrived (§3, HELLO).
2. Detects gaps when a higher-than-expected sequence arrives, and NAKs each missing sequence after `nakTimeout`. On the server, later NAKs for the same gap wait max(`nakTimeout`, the client's reported RTT), doubling each round up to 2000 ms; after `maxNakRounds` NAKs (about 3.2 s with the defaults) the gap is given up and the cumulative ACK moves past it (`abandonedSequences`).
3. Delivers a given-up sequence that arrives later, once.
4. Handles out-of-order delivery by buffering and advancing when contiguous
5. Discards a packet that has arrived before (§3, HELLO), and ACKs it while the session has a record of it
6. Resynchronises to a new baseline on a gap above 1024 ahead or 2048 behind, and goes back for two packets in a row from behind it, unless they were only late (§3, HELLO)

### Retransmission

The sender maintains a `RetransmitQueue` that:

1. Stores a copy of each sent DATA packet (up to 5,000 packets)
2. On receiving a NAK, retransmits the requested sequences byte for byte. Encrypted again, a packet counts as another one (§3, HELLO)
3. Limits retransmission attempts to 3 per packet
4. Clears acknowledged packets on cumulative ACK receipt
5. Evicts oldest entries when queue reaches capacity

## 7. Reliability Mechanism

The protocol provides reliable delivery through a cumulative ACK / selective NAK scheme:

```
Client                          Server
  |                                |
  |--- HELLO (version, id) ------>|
  |                                |
  |--- DATA (seq=0, delta) ------>|
  |--- DATA (seq=1, delta) ------>|
  |--- DATA (seq=2, delta) ------>|
  |                                |
  |<--- ACK (seq=2) --------------|  (all received)
  |                                |
  |--- DATA (seq=3, delta) ------>|
  |--- DATA (seq=5, delta) ------>|  (seq 4 lost in transit)
  |                                |
  |<--- NAK ([4]) ----------------|  (gap detected)
  |                                |
  |--- DATA (seq=4, retransmit) ->|  (retransmitted)
  |                                |
  |<--- ACK (seq=5) --------------|  (all caught up)
  |                                |
  |--- HEARTBEAT ---------------->|  (periodic keep-alive)
```

**Delivery guarantees:**

- Designed for >99.9% delivery at 5% packet loss; the Phase 7 tests measured >99% with retransmission ([results](performance/phase-7-results.md))
- Automatic retransmission of lost packets
- Duplicate detection and suppression
- Cumulative acknowledgement reduces ACK traffic

## 8. Congestion Control

The client adjusts the delta timer (send interval) from measured RTT and packet loss. Every adjustment is a multiplication; there is no additive step. The current algorithm and its bands are described in [congestion-control.md](congestion-control.md#algorithm).

The adjustment interval, RTT and loss bands, smoothing and timer bounds are not part of the wire format. They are specified in [congestion-control.md](congestion-control.md#algorithm) and the defaults in [configuration-reference.md](configuration-reference.md#congestion-control-client-advancedv3-only).

### Manual Override

The delta timer can be manually set via the REST API, which disables automatic congestion control. Automatic mode can be re-enabled via the API.

## 9. Connection Bonding

Connection bonding provides dual-link redundancy with automatic failover between a primary and backup network connection (e.g., LTE + Starlink).

### Architecture

```
                    ┌─────────────────┐
                    │  Reliable       │
                    │  Client         │
                    └───────┬─────────┘
                            │
                    ┌───────▼─────────┐
                    │  Bonding        │
                    │  Manager        │
                    └───┬─────────┬───┘
                        │         │
               ┌────────▼──┐  ┌──▼────────┐
               │  Primary   │  │  Backup    │
               │  (LTE)     │  │  (Starlink)│
               │  UDP Socket│  │  UDP Socket│
               └────────────┘  └───────────┘
```

### Operating Mode: Main/Backup

- Primary link is active by default
- Backup link is in standby (health-monitored but not used for data)
- Failover triggers when primary exceeds thresholds
- Failback to primary after recovery + delay period

### Health Monitoring

Each link is independently monitored via heartbeat probes:

- Heartbeat probes sent every 1,000 ms (configurable)
- RTT measured from probe round-trip time
- Packet loss calculated from heartbeat response ratio
- Link quality score (0-100) computed from weighted RTT (40%) and loss (60%)
- Link marked DOWN after no response for 5,000 ms

### Failover Conditions

Failover from primary to backup triggers when ANY condition is met:

- Primary RTT > 500 ms (configurable)
- Primary packet loss > 10% (configurable)
- Primary link status = DOWN

### Failback Conditions

Failback from backup to primary happens immediately when the backup is DOWN and the primary is not. Otherwise it requires ALL conditions:

- At least 30,000 ms since failover (prevents oscillation)
- Primary RTT < 400 ms (threshold × 0.8 hysteresis)
- Primary packet loss < 5% (threshold × 0.5 hysteresis)
- Primary link not DOWN

### Signal K Notifications

Failover events emit Signal K notifications at `notifications.signalk-edge-link.<instanceId>.linkFailover` with state `alert` and both visual and sound methods. The update's `$source` is `signalk-edge-link`; the provider ID passed to `handleMessage` is `signalk-edge-link:<instanceId>`. Notifications are emitted only with `enableNotifications: true`.

## 10. Security

### Encryption

All DATA payloads are encrypted with AES-256-GCM:

| Property    | Detail                                                                                  |
| ----------- | --------------------------------------------------------------------------------------- |
| Algorithm   | AES-256-GCM                                                                             |
| Key size    | 256 bits (32-byte secret: 32-character ASCII, 64-character hex, or 44-character base64) |
| IV          | 12 bytes, unique per message (random)                                                   |
| Auth tag    | 16 bytes, tamper detection                                                              |
| Wire format | `[IV (12B)][Encrypted Data][Auth Tag (16B)]`                                            |

### Key Requirements

- 32 ASCII characters, 64 hex characters, or base64 of 32 bytes: 44 characters with `=` padding or 43 without, standard or URL-safe alphabet (256 bits)
- Weak keys are rejected; the rules are in [security.md — Key Formats](security.md#key-formats)
- Must match on both client and server

### Security Properties

- **Confidentiality**: AES-256-GCM encryption
- **Integrity**: GCM authentication tag (16 bytes)
- **Control authentication**: HMAC-SHA256 on every control packet
- **Replay protection**: Sequence numbers with duplicate detection
- **Header integrity**: CRC16 checksum on packet headers
- **Outbound-only**: No open inbound ports required on the vessel

## 11. Performance Characteristics

### Compression

| Batch Size | Raw JSON | Compressed | Ratio  | Per-Delta |
| ---------- | -------- | ---------- | ------ | --------- |
| 1 delta    | 221 B    | 193 B      | 1.15x  | 193 B     |
| 5 deltas   | 1.1 KB   | 227 B      | 5.03x  | 45 B      |
| 10 deltas  | 2.3 KB   | 253 B      | 9.13x  | 25 B      |
| 20 deltas  | 4.5 KB   | 341 B      | 13.65x | 17 B      |
| 50 deltas  | 11.3 KB  | 537 B      | 21.59x | 11 B      |

### Latency (per stage, excluding network)

| Stage           | p50      | p95      | p99      |
| --------------- | -------- | -------- | -------- |
| Serialize       | 0.004 ms | 0.008 ms | 0.017 ms |
| Brotli compress | 0.782 ms | 0.992 ms | 1.291 ms |
| Encrypt         | 0.013 ms | 0.027 ms | 0.102 ms |
| Packet build    | 0.001 ms | 0.002 ms | 0.009 ms |
| Full TX→RX      | 1.076 ms | 1.446 ms | 2.067 ms |

### Smart Batching

UDP packets are kept under the MTU limit (1,400 bytes) using adaptive smart batching:

| Constant         | Value     | Purpose                                   |
| ---------------- | --------- | ----------------------------------------- |
| Safety margin    | 85%       | Target 85% of MTU (1,190 bytes effective) |
| Smoothing factor | 0.2       | Rolling average weight                    |
| Initial estimate | 200 bytes | Starting bytes-per-delta                  |
| Min deltas       | 1         | Always send at least 1                    |
| Max deltas       | 50        | Cap to prevent excessive latency          |

## 12. Protocol Negotiation

### Version Detection

The server detects v3 packets by checking:

1. First two bytes are `0x53 0x4B` ("SK")
2. Third byte is `0x03` (version)

v1 (Basic) packets do not start with these magic bytes (they start with the random AES-GCM IV), so the server can handle both the Basic and reliable modes simultaneously.

### Backward Compatibility

- The v1 (Basic) pipeline is unchanged and fully functional
- A pipeline factory selects v1 or v3 based on configuration
- The server can distinguish packet versions by magic bytes
- v3 is selected via `protocolVersion: 3` (or `"advanced"`); a stored `protocolVersion: 2` is accepted and coerced to `3`

## 13. Implementation Files

| File                                                       | Purpose                                                |
| ---------------------------------------------------------- | ------------------------------------------------------ |
| `src/codec/packet-codec.ts`                                | Packet builder/parser, packet type constants           |
| `src/transport/reliability/sequence.ts`                    | SequenceTracker for loss detection                     |
| `src/transport/reliability/client-window.ts`               | What the server acknowledges and asks for (§3, HELLO)  |
| `src/transport/reliability/received-sequences.ts`          | Which DATA of a client run has arrived (§3, HELLO)     |
| `src/transport/reliability/retransmit-queue.ts`            | RetransmitQueue for reliable delivery                  |
| `src/transport/pipeline/factory.ts`                        | Pipeline selector (v1 or v3)                           |
| `src/transport/pipeline/reliable-client.ts`                | Reliable client pipeline (send side)                   |
| `src/transport/pipeline/reliable-server.ts`                | Reliable server pipeline (receive side)                |
| `src/transport/pipeline/reliable-server/runs.ts`           | Which run a packet belongs to (§3, HELLO)              |
| `src/transport/congestion.ts`                              | CongestionControl (delta timer adjustment)             |
| `src/transport/bonding.ts`                                 | BondingManager with failover/failback                  |
| `src/domain/monitoring/`                                   | PacketLossTracker, PathLatencyTracker, AlertManager    |
| `src/domain/metrics/prometheus.ts`                         | Prometheus metrics exporter                            |
| `src/transport/metrics/publisher.ts`                       | Signal K metrics publisher                             |
| `src/codec/crypto.ts`                                      | AES-256-GCM encryption/decryption; HMAC                |
| `src/foundation/constants.ts`                              | Protocol constants and defaults                        |
| `src/codec/fleet-identity.ts`                              | Encrypted HELLO fleet identity (§15.2)                 |
| `src/codec/fleet-payload.ts`                               | FLEET_DATA payload encode/decode (§15.4)               |
| `src/transport/pipeline/reliable-server/fleet.ts`          | Fleet membership, scope, origin authority (§15.6-15.7) |
| `src/transport/pipeline/reliable-server/fleet-sender.ts`   | Fleet flush, retransmit, keepalive, lifecycle          |
| `src/transport/pipeline/reliable-server/fleet-meta.ts`     | First-sight fleet metadata (§15.8)                     |
| `src/transport/pipeline/reliable-server/fleet-rate.ts`     | Fleet token bucket and loss-adaptive rate (§15.9)      |
| `src/transport/pipeline/reliable-client/fleet.ts`          | Fleet HELLO fields, HELLO_ACK, FLEET_DATA receive      |
| `src/transport/pipeline/reliable-client/fleet-dispatch.ts` | Fleet delta dispatch, newest-value guard               |

## 14. Signal K Paths Published

The plugin publishes link metrics under `networking.edgeLink.*` (namespaced as `networking.edgeLink.<instanceId>.*` when an instance ID is configured), the v1 ping RTT at `networking.modem.rtt` (`networking.modem.<instanceId>.rtt` with an instance ID), and alerts under `notifications.signalk-edge-link.*`. The full path list is in [metrics.md — Signal K Paths Published](metrics.md#signal-k-paths-published).

## 15. Fleet Sharing (capability `fleet-v1`)

Fleet sharing lets every client of one server instance receive the other clients' vessel data over the session the client already opened. The server sends to the `address:port` the client's last HELLO came from, so the client needs no listening socket and no inbound firewall or NAT rule. A client never receives its own vessel.

FLEET_DATA reaches a client behind NAT only while the client's outbound packets keep the NAT mapping open. On an idle uplink those packets are the client's HEARTBEATs, sent every `heartbeatInterval` (default 25,000 ms), which must be shorter than the NAT's UDP mapping timeout. If the mapping moves to a new port, fleet data resumes once the client re-sends HELLO: after 30 s without an ACK while its retransmit queue holds unacknowledged packets, or after 60 s without a fleet packet once 60 s have also passed since its last HELLO. A client with nothing outstanding to acknowledge relies on the 60 s timer (§15.3).

Fleet sharing is an additive extension of protocol v3: the version byte stays `0x03`, and the uplink (DATA, METADATA, ACK, NAK, HEARTBEAT, HELLO) is byte-for-byte unchanged when the feature is off on either end. It is not available on v1 or on bonded clients.

### 15.1 Negotiation

1. A client with `fleetSharing.enabled` adds `"fleet-v1"` to the HELLO `capabilities` array and a `fleet` field (§15.2).
2. A server that receives such a HELLO answers with HELLO_ACK (§15.3). `accepted` contains `"fleet-v1"` only when the server's own `fleetSharing.enabled` is true.
3. The server sends FLEET_DATA only to sessions it has accepted. The client sends FLEET_ACK and FLEET_NAK only after it has received a HELLO_ACK accepting `fleet-v1`.
4. On adopting a stream the client sends FLEET_ACK with that stream and cumulative sequence `0xFFFFFFFF` (nothing received yet). It also answers every later HELLO_ACK for that stream, keepalives included, with a FLEET_ACK, so a lost confirmation is repeated at the next keepalive. Until a FLEET_ACK or FLEET_NAK naming the stream arrives, the server has at most one FLEET_DATA in flight to the session and starts a new one at most once every 20 s (the keepalive interval), counting from the previous one even after it is abandoned. This proves the client receives at the address the HELLO came from, so a HELLO replayed with a spoofed source draws one FLEET_DATA, with its retransmits, per 20 s until the session expires. The same holds again for new FLEET_DATA when another client says HELLO from that address and port, until new DATA, a HELLO, a FLEET_ACK or a FLEET_NAK of its own client comes from there. What is in flight then is still retransmitted. A client built for 4.4.0-beta.1 sends neither of these FLEET_ACKs; it confirms the stream with its first FLEET_ACK after a FLEET_DATA arrives.

Receivers built before this extension reject packet types `0x09`-`0x0C` as unknown (`Unknown packet type`) and count them in `malformedPackets`. Rules 2-4 guarantee such a peer never receives them.

A server built before this extension never reads `capabilities` and never sends HELLO_ACK. The client reports `not-offered` after three HELLOs without an answer and keeps the uplink working. The same state appears when a current server was unreachable for those three HELLOs, for example at vessel start-up or during a downlink outage. While `not-offered`, the client sends a HELLO every 60 s; the first HELLO_ACK accepting `fleet-v1`, or FLEET_DATA on the current stream, makes it `active` again.

### 15.2 HELLO `fleet` field

`fleet` is a base64 string: AES-256-GCM (`[IV 12][ciphertext][tag 16]`, same key and `stretchAsciiKey` as DATA) over UTF-8 JSON:

```json
{
  "v": 1,
  "self": "vessels.urn:mrn:imo:mmsi:230123456",
  "nonce": "3f9c1a7e5b2d4c60",
  "pathFilter": { "allow": ["navigation.*"], "deny": [] },
  "maxBytesPerSec": 4096
}
```

| Field            | Required | Meaning                                                                                                                                                         |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`              | yes      | Field version. Receivers ignore a `fleet` field whose `v` they do not know and treat the HELLO as non-fleet.                                                    |
| `self`           | yes      | The client's own context, at most 256 bytes as JSON-encoded UTF-8. The server never sends this context to this client.                                          |
| `nonce`          | yes      | 16 hex characters, new for every HELLO. Echoed in HELLO_ACK to bind the answer to this HELLO.                                                                   |
| `pathFilter`     | no       | Paths the client wants, same globs as `pathFilter` elsewhere. Applied on the server before sending.                                                             |
| `maxBytesPerSec` | no       | Ceiling the client requests. A request below 256 bytes/s is raised to 256. The server uses the lower of this and its own limit, taken from each accepted HELLO. |

The vessel identity is encrypted because HELLO is authenticated but not encrypted; a plaintext `self` would expose the vessel's MMSI to anyone on the path. Receivers ignore unknown keys inside the decrypted object.

### 15.3 HELLO_ACK (0x09)

Control packet, Server → Client. Payload: UTF-8 JSON followed by the 16-byte HMAC tag (§5). The tag is epoch-bound under `epochBoundAuth` like every other server → client control packet.

```json
{
  "v": 1,
  "accepted": ["fleet-v1"],
  "nonce": "3f9c1a7e5b2d4c60",
  "fleet": { "stream": 2864434397, "maxBytesPerSec": 4096 }
}
```

- `nonce` echoes the HELLO's `fleet.nonce`. The client ignores a HELLO_ACK whose nonce is not one of its four most recent HELLOs. An answer to any of those four counts as liveness and keeps a known stream `active`; only an answer to the most recent HELLO can adopt a new stream or report `declined`.
- `fleet.stream` is a random uint32 the server picks when it accepts the session. It names the FLEET_DATA sequence space (§15.4).
- The server re-sends HELLO_ACK as a keepalive when it has sent nothing to an accepted session for 20 s. A client that receives no fleet packet for 60 s sends a new HELLO; the server answers it with a new HELLO_ACK. After a server restart that HELLO starts a new stream, which brings a join snapshot (§15.6). This is how a session survives a server restart.

### 15.4 FLEET_DATA (0x0A)

Server → Client. Always authenticated with the 16-byte HMAC tag over header bytes 0-12 and the payload, whatever `authenticatedHeaders` is set to; under `epochBoundAuth` the tag is bound to the client's epoch.

```text
[Header 15][stream uint32 BE][AES-256-GCM: IV 12 | ciphertext | tag 16][HMAC 16]
```

- Plaintext before encryption: Brotli-compressed delta array, JSON or MessagePack (`MESSAGEPACK` flag), optionally path-dictionary encoded (`PATH_DICTIONARY` flag). Same encoding as DATA; no compact deltas, no value-dedup sentinels.
- Header sequence: the FLEET_DATA sequence of this stream, starting at 0, independent of DATA and METADATA sequence spaces.
- The client drops FLEET_DATA whose stream is not the stream of its accepted HELLO_ACK, and FLEET_DATA rejected by its replay window for that stream. It checks both from the authenticated header before decrypting, so a replayed packet costs no decryption and does not count toward the inbound limit (§15.10).
- FLEET_DATA on the current stream sets the client state to `active`.
- Each delta keeps its `context`, `$source` and `timestamp`. The client writes them into its Signal K tree the way the server writes DATA.

### 15.5 FLEET_ACK (0x0B) and FLEET_NAK (0x0C)

Control packets, Client → Server, HMAC-authenticated (§5), epoch-bound under `epochBoundAuth`.

```text
FLEET_ACK: [stream uint32 BE][cumulative seq uint32 BE][received uint32 BE, optional] ... [HMAC 16]
FLEET_NAK: [stream uint32 BE][missing seq uint32 BE] × n   [HMAC 16]   (n ≤ 64)
```

Receivers ignore bytes after the defined fields in FLEET_ACK so later versions can append fields. The server ignores either packet when the stream is not the session's current stream.

`received` (bytes 8-11, added in 4.5.0) is a selective acknowledgement: bit `i` (value `1 << i`) set means sequence `cumulative + 1 + i` was received, for `i` = 0-31. Bit 0 is always clear, since `cumulative + 1` is the first sequence not received. A client sends only sequences it received, never ones it gave up on. The server keeps one bitmap per session, from the FLEET_ACKs with the highest cumulative sequence: an ACK whose cumulative sequence is behind the stored one does not replace it, and an ACK with the same cumulative sequence adds its bits to the stored ones, since a client reports only sequences it received. The server checks the stored bitmap when it handles a timeout or a FLEET_NAK, and again before each retransmit, and neither retransmits nor counts as lost a packet the bitmap reports; such a packet stays queued until the cumulative sequence covers it. A server that predates the field reads the first 8 bytes and retransmits as before; a client that predates it sends 8 bytes and the server retransmits as before.

The client sends FLEET_ACK at most every 200 ms while FLEET_DATA arrives. It sends FLEET_NAK for a gap every `nakTimeout` (default 100 ms) until the gap fills or 8 s pass: `maxNakRounds` is raised as far as needed to cover 8 s. That outlasts the server's recovery, so the cumulative FLEET_ACK does not move past a packet the server can still deliver. The replay window, not the NAK schedule, decides what is new: a packet it has not seen is applied whenever it arrives, and per-path timestamps keep its older values from replacing newer ones (§15.7).

The server retransmits on FLEET_NAK any sequence `received` does not report, and retransmits any packet still unacknowledged after 2 s and not reported in `received`, at most 3 times per packet. When a packet leaves the queue unacknowledged (retransmits spent, or queue overflow), the server owes the session a snapshot of the in-scope values (§15.6), so a value that does not change again still reaches the client. A NAK for a packet retransmitted less than 1 s ago is not answered again; the client's repeats would otherwise spend all 3 retransmits within one round trip, inside the same burst of loss.

### 15.6 What the server sends

For an accepted session `s` the server sends a context `C` when all of these hold:

1. `C` is not `s.self`.
2. Scope `fleet` (default): `C` is the `self` of another accepted session on the same server instance, or `C` is the server's own vessel and `includeServerVessel` is true. Scope `all`: in addition, any other context, including AIS targets, except contexts that `s`'s vessel uplinked itself, as DATA or METADATA, in the last 24 h (its AIS targets, or vessels it relays from a fleet of its own). Sending a client its own uplink back would make the client treat those contexts as fleet data and stop uplinking them (§15.7). Members' vessels are always sent, in both scopes, even if `s` once uplinked a copy of them: their data enters the hub only from their owner. The server's own vessel is sent only when `includeServerVessel` is true, in either scope. While the server cannot yet resolve its own vessel ID and `includeServerVessel` is false, it leaves fleet HELLOs unanswered and scope `all` sends no other context, since any of them could be the server's own vessel; clients ask again every 60 s (§15.1) and join once the ID resolves.
3. The path does not start with `networking.edgeLink.`.
4. The path passes the server's `fleetSharing.pathFilter` and the client's requested `pathFilter`.

Values are coalesced per `(context, $source, path)` between flushes (`batchIntervalMs`, default 1000 ms): only the newest value is sent. Each session has a token bucket that fills at `min(server maxBytesPerSec, client maxBytesPerSec) × rate factor` (§15.9) and holds one second of that rate, at least 1400 bytes. Every FLEET_DATA send, first or retransmitted, goes out only when the bucket covers its size; otherwise pending values wait for a later flush and newer values replace them. A packet larger than the bucket can never be covered, so it goes out once the bucket is full and its full size is then charged, leaving the bucket in debt (§15.10).

Whenever a session starts a new fleet stream (first fleet HELLO, a client restart, a HELLO from another address, or a session re-created after a server restart), the server sends a snapshot of the in-scope values from its Signal K tree. It also sends one after a FLEET_DATA left its retransmit queue unacknowledged (§15.5) and, to every session that kept its stream, after fleet sharing restarts on the server (socket recovery), since live values were not collected in between. A snapshot that falls inside the 10 s limit is deferred, not dropped: the server sends it once the limit has passed, to whichever stream the session then has. When a session joins the fleet, the server also queues that vessel's current values for every other accepted session. Joins within 3 s share one walk of the tree; the live deltas seen since that walk are queued after it, keeping each `(context, path)`'s latest value, and walk values for a `(context, path)` those deltas carry are left out, so a shared snapshot carries no value older than the tree's current one and no `$source` that has since stopped writing the path. On a path the walk read from a multi-source `values` map (a tree with no top-level value there), which carries every source, this is done per `(context, path, $source)` instead. A walk taken before fleet sharing stopped is not shared after it restarts, since no live deltas were seen in between, and a tree that cannot be read is neither shared nor taken as empty: the snapshot stays owed and is tried again. A server whose host offers no Signal K tree API (`app.signalk` absent) has no tree to read; its snapshots are empty and are not retried.

At most 20000 values wait per session. When a new live value arrives at the limit, the longest-waiting value is dropped (`fleet.pendingEvictions`) and the session is owed a snapshot (subject to the 10 s limit), so a dropped value that does not change again still reaches the client. A snapshot carries values only, so a dropped metadata change is instead forgotten as sent: the next value of that path carries the path's current metadata. A snapshot never drops waiting values: it queues values only while fewer than 10000 wait. A snapshot with more values than fit is queued in key order up to that point, and the rest follows from a current snapshot of the tree each time the queue drains to 5000, so every path is sent with its newest value while the queue stays within its limit. An owed snapshot starts only after such a pass has finished. A FLEET_DATA deferred because the bucket did not cover it is remembered by size, and no new packet is encoded until the bucket covers that size.

### 15.7 Identity and loop rules

- **One owner per vessel.** If two sessions declare the same `self`, the newer HELLO wins and the older session leaves the fleet. This counts in `fleet.identityConflicts`, except at the same address and port, where the client has restarted. A HELLO without a fleet request also ends the claim of an older session if its client can be that member after a restart (see _Origin authority on the server_). Ownership is a claim by a holder of the key, not a proof of vessel identity.
- **No ownership by replay.** HELLOs are ordered by `(epoch, timestamp)`: the connection `epoch`, which the client persists and raises on every restart, then the `timestamp`, which is strictly increasing within one client run (HELLO Packet section). Both are covered by the HELLO tag, so no clock agreement with the server is needed, and a client restarted with its clock set back still sends a newer HELLO. A missing or non-numeric field counts as `0`. For each vessel the server records the order of the newest accepted fleet HELLO. While the vessel has a live owner, a HELLO from any other session is ignored (`fleet.replayedHellos`) unless it is strictly newer than the record. The owner's own HELLOs never move the record back. With no live owner, any HELLO that is newer than the last one of its own run is accepted and becomes the record. Records cover up to 1024 vessels; a live owner without a record cannot be displaced until its next HELLO.
- **No eviction by replay.** A session in the fleet ignores any HELLO that is not strictly newer, in the same order, than the HELLO it was last accepted with. This check comes first, so an old HELLO without a fleet request, or with an unreadable identity, replayed with a member's source address cannot take that member out of the fleet. One with a fleet request counts in `fleet.replayedHellos`.
- **The server's own vessel is not a member.** A HELLO declaring the server's own vessel context is refused (`fleet.identityRejected`); otherwise a member could make that vessel shareable while `includeServerVessel` is `false`. With `includeServerVessel` `true`, HELLOs are accepted while the server cannot yet resolve its own vessel ID; once it resolves, a member already declaring that vessel leaves the fleet and is counted the same way, so the hub's vessel enters the fleet only from the hub. Refusing a claim affects fleet membership only: the session's uplink is then handled like that of any client without fleet sharing, as before the feature, so origin authority covers members' vessels, not the server's own.
- **Origin authority on the server.** While fleet sharing is enabled, the server drops uplink DATA deltas and METADATA entries from session `X` whose context is the declared `self` of another accepted session (`fleet.originDrops`), so vessel B's data and metadata enter the hub only from B. The exception is an `X` that can be B after a restart. Either the fleet has accepted `X` for B's vessel, or `X` is at the address and port of B. And if `X` has said HELLO, its last one is newer than B's, by `(epoch, timestamp)`, and names no other vessel.
- **No echo on the client.** The client records every context it received in FLEET_DATA and drops those contexts from its own uplink (`fleet.loopDrops`), live deltas and the values snapshot replayed after a restart alike. Its periodic metadata snapshot leaves them out as well. Its own `self` is never recorded. This holds with `subscription.json` `context: "*"`.
- **Own uplink is not learned back.** The client also remembers, in memory, each `(context, $source)` it uplinked in the last 10 minutes. A FLEET_DATA update with that context and `$source` is its own data coming back, for example an AIS target in the join snapshot of a hub that restarted and forgot which member relays it (§15.6). The client drops such updates without recording the context (`fleet.ownUplinkDrops`); updates of the same context from other sources are applied and recorded as before.
- **The record survives restarts.** The local Signal K tree keeps fleet vessels after a socket recovery or a plugin restart, so the recorded set is carried over to the next pipeline of the same connection and saved to `instances/<id>/fleet-learned.json` in the plugin data directory, at most once a minute and when the connection stops. A context not received for 24 h is forgotten, and the set keeps at most 10000 contexts, dropping the least recently received first. A missing or unreadable file starts an empty set.

### 15.8 Metadata

Metadata (units, zones, display names) rides inside FLEET_DATA as standard `updates[].meta` entries; there is no separate fleet metadata packet.

- **First sight.** The first time the server sends a session a `(context, path)`, it attaches that path's `meta` from its own Signal K tree, in a meta-only update of the same delta. A receiver therefore shows a fleet value with its units from the first packet. The server remembers what it sent per session (bounded to 20000 keys, then reset), so later packets carry no metadata.
- **Changes.** Live deltas that carry `updates[].meta` for an in-scope context are queued and sent like values, newest entry per `(context, path)`.
- The client applies its requested `pathFilter` to metadata paths and never records metadata for its own vessel.

### 15.9 Loss-adaptive rate

The server keeps a rate factor per session, starting at 1. A FLEET_DATA counted lost for the first time, because a FLEET_NAK names it or it is still unacknowledged after 2 s, multiplies the factor by 0.7, at most once per second, down to 0.1. After 2 s without loss the factor grows by 0.05 per second back to 1. The effective rate never drops below 256 bytes/s. The vessel's downlink, usually the slowest hop, therefore sets the pace without configuration, and a burst of loss counts once rather than once per lost packet.

### 15.10 Limits

| Constant                                     | Value                                    | Where  |
| -------------------------------------------- | ---------------------------------------- | ------ |
| HELLO_ACK keepalive after idle               | 20 s                                     | Server |
| Client re-HELLO after no fleet packet        | 60 s                                     | Client |
| Join snapshot minimum interval               | 10 s                                     | Server |
| Retransmit unacknowledged FLEET_DATA         | 2 s                                      | Server |
| Maximum retransmits per FLEET_DATA           | 3                                        | Server |
| Retransmit queue per session                 | 512                                      | Server |
| Values per FLEET_DATA packet                 | at most 40, fewer to stay ≤ 1400 bytes   | Server |
| FLEET_ACK minimum spacing                    | 200 ms                                   | Client |
| Inbound FLEET_DATA per second                | 200 (replays and duplicates not counted) | Client |
| FLEET_NAK repeats for one gap                | every `nakTimeout`, for 8 s              | Client |
| Re-HELLO while `not-offered`                 | 60 s                                     | Client |
| Fleet contexts remembered                    | 10000, forgotten after 24 h unseen       | Client |
| Per-path timestamps remembered               | 20000, least recently updated dropped    | Client |
| NAK-triggered resend of one packet           | at most once per 1 s                     | Server |
| Contexts remembered as uplinked by a member  | 20000, forgotten after 24 h              | Server |
| Own uplinked `(context, $source)` remembered | 10000 contexts × 16 sources, 10 min      | Client |
| Values waiting per session                   | 20000, longest-waiting dropped first     | Server |
| Snapshot values queued at once               | up to 10000 waiting; resumed at 5000     | Server |
| Join snapshot shared by joins within         | 3 s                                      | Server |
| Encrypted `fleet` field, base64 length       | 2048                                     | Both   |
| Metadata keys remembered per session         | 20000                                    | Server |
| Rate cut on loss / floor                     | ×0.7 / 0.1, at most once per 1 s         | Server |
| Rate recovery after 2 s without loss         | +0.05 per second                         | Server |
| Minimum `maxBytesPerSec` and effective rate  | 256 bytes/s (lower requests are raised)  | Server |

FLEET_DATA packets target 1400 bytes. A value whose packet alone exceeds 1400 bytes travels in a packet of its own, so losing that packet costs no other value. A value whose own FLEET_DATA datagram, fully encoded (header, stream id, encrypted payload and tag), exceeds 65,507 bytes, the UDP payload limit, is dropped and counted in `fleet.packetsAbandoned`. A packet larger than the bucket waits for a full bucket and is then sent, leaving the bucket in debt, so values queued after it wait about its size divided by the session rate.

### 15.11 Test vectors

Key: the 32 bytes `00 01 02 … 1f` (hex key `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`). Header sequence 0 unless stated. Tags are HMAC-SHA256 over header bytes 0-12 and the payload (then the 8-byte big-endian epoch when `EPOCH_BOUND_AUTH` is set), truncated to 16 bytes; CRC is CRC-16/CCITT (polynomial 0x1021, initial 0xFFFF) over header bytes 0-12. These bytes were computed independently of the packet builder; `__tests__/v2/fleet-codec.test.js` checks the builder and parser against them.

| Packet                 | Inputs                                                                                                         | Bytes (hex)                                                                                                                                                                                                                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FLEET_ACK              | stream `0x01020304`, cumulative seq 16                                                                         | `534b030b00000000000000001878fd0102030400000010867130d10c17e6d48759ea94d6ec7fe8`                                                                                                                                                                                                         |
| FLEET_ACK, epoch-bound | as above, epoch 1700000000000, flag `0x20`                                                                     | `534b030b200000000000000018df0101020304000000101854b54731d487a6b6afee248e9574dc`                                                                                                                                                                                                         |
| FLEET_NAK              | stream `0x01020304`, missing 5 and 7                                                                           | `534b030c00000000000000001c2483010203040000000500000007435cf5158835af1e54650d31c06ee280`                                                                                                                                                                                                 |
| HELLO_ACK              | `{"v":1,"accepted":["fleet-v1"],"nonce":"0011223344556677","fleet":{"stream":16909060,"maxBytesPerSec":4096}}` | `534b030900000000000000007c8a557b2276223a312c226163636570746564223a5b22666c6565742d7631225d2c226e6f6e6365223a2230303131323233333434353536363737222c22666c656574223a7b2273747265616d223a31363930393036302c226d61784279746573506572536563223a343039367d7d4c1b5de5f08854fbd3ac02066dafe40e` |
| FLEET_DATA             | stream `0x01020304`, seq 7, flags `0x03`, 16 bytes `0xaa` standing in for the AES-GCM output                   | `534b030a030000000700000024aaf701020304aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaafe8c56f292f29fe0098624eab0c6a5a8`                                                                                                                                                                                 |
