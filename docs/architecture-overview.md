# Signal K Edge Link — Architecture Overview

Source modules and the client and server data flow. Installation and configuration are in [GUIDE.md](GUIDE.md); topologies (point to point, hub, bonding, relay chain, fleet sharing) are in the project [README](../README.md#topologies); wire format is in [protocol-v3-spec.md](protocol-v3-spec.md).

One Signal K server runs any number of connections. Each connection is either a **client** (subscribes to local data and sends it) or a **server** (receives and writes it into the local Signal K tree), with its own key, port and protocol mode (Basic v1 or Advanced v3, see [protocol-v3.md](protocol-v3.md)). A relay is one Signal K server with a server connection and a client connection; each hop is an independent link.

## Source layers

| Layer       | Path                           | Responsibility                                                                                    |
| ----------- | ------------------------------ | ------------------------------------------------------------------------------------------------- |
| Foundation  | `src/foundation/`              | Types, constants, logger, config file I/O and debounced reload                                    |
| Codec       | `src/codec/`                   | Crypto, packet codec, compression, path dictionary, value dedup, metadata and source envelopes    |
| Transport   | `src/transport/`               | UDP socket, v1/v3 pipelines, reliability, congestion control, bonding, fleet sharing              |
| Domain      | `src/domain/`                  | Subscription, delta batching, keepalive, metadata streaming, source registry, metrics, monitoring |
| Application | `src/app/`                     | Connection lifecycle, connection manager, config validation, migration and file watchers          |
| Interface   | `src/routes.ts`, `src/routes/` | REST API, management auth, rate limiting                                                          |
| Web UI      | `src/webapp/`                  | React configuration panel and dashboard                                                           |
| CLI         | `src/bin/edge-link-cli.ts`     | Management CLI                                                                                    |

## Key modules

| Module                                                             | Role                                                                                            |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `src/index.ts`                                                     | Plugin entry point and plugin schema                                                            |
| `src/app/connection-manager.ts`                                    | Instance registry, validation, port-collision checks, server-then-client startup, status        |
| `src/app/connection.ts`, `src/app/connection/`                     | One connection: context wiring, client/server start, delta intake, socket recovery              |
| `src/app/lifecycle.ts`                                             | Connection state machine                                                                        |
| `src/app/config/watcher.ts`                                        | Watchers for `delta_timer.json`, `subscription.json`, `sentence_filter.json`                    |
| `src/connection-config.ts`, `src/shared/connection-schema.ts`      | Connection validation and normalization; schema shared with the web UI                          |
| `src/transport/pipeline/factory.ts`                                | Selects the v1 or v3 pipeline                                                                   |
| `src/transport/pipeline/v1.ts`                                     | Basic (v1) client and server pipeline                                                           |
| `src/transport/pipeline/reliable-client.ts` and `reliable-client/` | v3 client: DATA send, ACK/NAK handling, HELLO, metadata, fleet receive                          |
| `src/transport/pipeline/reliable-server.ts` and `reliable-server/` | v3 server: client runs, sessions, DATA receive, ACK/NAK send, fleet send                        |
| `src/transport/reliability/`                                       | Gap detection, retransmit queue, replay protection (`received-sequences.ts`), connection epochs |
| `src/transport/congestion.ts`                                      | Send-rate control                                                                               |
| `src/transport/bonding.ts`, `bonding-health.ts`                    | Dual-link failover and link health                                                              |
| `src/transport/udp-socket-manager.ts`                              | UDP socket create, bind, send, close                                                            |
| `src/codec/packet-codec.ts`, `src/codec/packet/`                   | v3 header build and parse, packet type constants                                                |
| `src/codec/crypto.ts`                                              | AES-256-GCM, key normalization and checks, HMAC                                                 |
| `src/domain/subscription-manager.ts`                               | Signal K subscription and resubscribe                                                           |
| `src/domain/delta-batcher.ts`                                      | Outbound flush timer and batching                                                               |
| `src/domain/metrics/`                                              | Metrics registry and Prometheus output                                                          |
| `src/domain/monitoring/`                                           | Packet loss, path latency, retransmission tracking, alerts, packet capture                      |

## Client outbound (v3)

Stages in order, with the module that implements each. Settings are defined in [configuration-reference.md](configuration-reference.md).

1. Intake: subscribe to the paths in `subscription.json` ([`subscription-manager.ts`](../src/domain/subscription-manager.ts)); drop updates from sentences listed in `sentence_filter.json`, sanitize, strip the plugin's own `networking.edgeLink.*` paths with `skipOwnData` (RTT paths are kept), and suppress an identical delta repeated within a short window ([`process-delta.ts`](../src/app/connection/process-delta.ts)).
2. Batching: flush when a batch fills or `deltaTimer` fires, in packets sized from a rolling per-delta estimate to target the UDP payload limit (an oversized packet is logged and still sent) ([`delta-batcher.ts`](../src/domain/delta-batcher.ts)).
3. Shaping and encoding: `pathFilter`, `pathPrecision`, `pathThrottle`, `useValueDedup`, path dictionary, JSON, MessagePack or compact tuples, Brotli, AES-256-GCM ([`delta-sender.ts`](../src/transport/pipeline/reliable-client/delta-sender.ts), [`src/codec/`](../src/codec/)). After `pathFilter` and `pathThrottle`, a repeated structured `source` object is replaced by a reference to its digest ([Source elision](#source-elision)).
4. Framing and reliability: v3 header with sequence and CRC16 ([`packet-codec.ts`](../src/codec/packet-codec.ts)); a copy is kept for retransmission until it is ACKed or dropped by the queue's size, age or retry limits ([reliability settings](configuration-reference.md#reliability--client-mode-advancedv3-only), [`retransmit-queue.ts`](../src/transport/reliability/retransmit-queue.ts)).
5. Send: UDP to `udpAddress:udpPort`, or to the active link when bonding is enabled ([`udp-socket-manager.ts`](../src/transport/udp-socket-manager.ts), [`bonding.ts`](../src/transport/bonding.ts)).

A v1 client skips `useValueDedup`, compact tuples, the v3 header and the retransmit queue, and sends the encrypted payload as the whole datagram ([`v1.ts`](../src/transport/pipeline/v1.ts)).

## Source elision

The receiver dispatches every update into Signal K by `$source` and drops its structured `source` object ([`source-dispatch.ts`](../src/codec/source-dispatch.ts)); only the server's source registry reads it. The client therefore sends each `source` object once and then refers to it by digest ([`source-elision.ts`](../src/codec/source-elision.ts)):

- Per `context` and `$source`, the client sends the `source` object on the first update, when it changes, on the first update after 60 s have passed since it was last sent, after each values-snapshot replay or `FULL_STATUS_REQUEST`, after a bonding link switch, and after a send failure or a packet dropped from the retransmit queue unacknowledged. Every other update carries `"source": "#<digest>"` instead: the first 12 characters of the base64url SHA-256 of the object's canonical JSON (keys sorted at every level).
- Updates without a usable `$source` (missing, blank, or the plugin's own `signalk-edge-link` label, bare or qualified) always carry the object, because the receiver derives the dispatch key from it. So does a `source` that `canonicalSourceJson` rejects, because it is too long or the check cannot confirm that both ends would hash it identically (it errs toward sending the object); the exact checks are in [`source-elision.ts`](../src/codec/source-elision.ts). A `source` that is not an object is dropped before sending, so on the wire a string `source` is always a reference.
- An Advanced (v3) server stores each `source` object it receives that `canonicalSourceJson` accepts, the same check that decides on the client whether a `source` can be referenced at all, under the digest it computes itself, whether or not the update had a `$source`; any other object is used as sent and not stored. Entries are keyed per client, in one cache per server connection shared by all its clients: once a client's HELLO has arrived, by the address and port that its run was first heard from, together with any identity the HELLO gave; before that, by the id its deltas carry, and clients whose deltas carry none share one key ([`source-refs.ts`](../src/transport/pipeline/reliable-server/source-refs.ts)). The cache is bounded both in entries and in total characters, counting each key and JSON (`SOURCE_REF_CACHE_MAX_ENTRIES` and `SOURCE_REF_CACHE_MAX_JSON_LENGTH` in [`constants.ts`](../src/foundation/constants.ts)), and drops the least recently used entry first. Before anything reads the sources, it replaces each reference with the object stored under that digest. A reference names one exact `source`, so it is never resolved to another one, whatever the server missed: lost, reordered or abandoned packets, a restart, or an evicted entry. Ordering, acknowledgement and timestamps play no part.
- When a reference names a digest an Advanced server does not hold, the update is still dispatched into Signal K, but without a `source`: it is left out of the source registry and counted in `unknownSourceRefs`, and the server asks the client, at a rate limited per session, to send its `source` objects again; the request also makes the client replay its values, subject to the client's own rate limit. Requests repeat while unknown references keep arriving and the client's interval-based resend is a further fallback, so a lost request delays recovery but does not stop it ([`source-refs.ts`](../src/transport/pipeline/reliable-server/source-refs.ts)).
- A Basic (v1) server does not resolve references, record sources in a registry, count unknown references or ask for sources again (it has no return channel): it dispatches by `$source` and drops the reference, so references there only save bytes.
- Mixed versions: a client before 4.5.0 sends `source` objects on every update. A server before 4.5.0 treats a reference like a missing `source`; see [GUIDE.md](GUIDE.md) for its registry behaviour.

## Server inbound (v3)

Entry point: [`receive.ts`](../src/transport/pipeline/reliable-server/receive.ts).

1. Bonding probes: an `HBPROBE` is rate limited per source IP and HMAC-verified before it is echoed; it never reaches the header parser.
2. Parse header: check magic `SK`, version and CRC16; verify the HMAC tag on control packets and, with `authenticatedHeaders`, on DATA/METADATA.
3. Rate limit DATA and METADATA: 200 packets/s per session from the address that the server sends its packets to, otherwise 200 packets/s per source IP ([`sessions.ts`](../src/transport/pipeline/reliable-server/sessions.ts)).
4. Decrypt DATA: the AES-GCM tag authenticates the payload ([`data-handler.ts`](../src/transport/pipeline/reliable-server/data-handler.ts)).
5. Run: find the client run that the packet belongs to, wherever it comes from, and refuse what has arrived before ([`runs.ts`](../src/transport/pipeline/reliable-server/runs.ts), [`data-gate.ts`](../src/transport/pipeline/reliable-server/data-gate.ts)).
6. Session: one for each run, created by an authenticated HELLO, or by DATA or METADATA that passed these checks. Their number is limited for the server connection, and for an IP address those without an `epoch` ([`sessions.ts`](../src/transport/pipeline/reliable-server/sessions.ts)).
7. Sequence: gap detection, NAK for missing sequences, cumulative ACK every `ackInterval`.
8. Decompress DATA within a size limit. A larger payload is dropped, but its sequence counts as received, so it is not sent again ([`safe-decode.ts`](../src/codec/safe-decode.ts)).
9. Decode, sanitize and dispatch: a MessagePack payload has its declared lengths and nesting checked before the decoder allocates; a JSON payload, also the fallback when MessagePack decoding fails, is bounded only by the payload size limit. Then the path dictionary is decoded, `source` references are restored and value dedup is expanded, in that order, and the result is sanitized before `app.handleMessage` writes it into the local Signal K tree ([`data-handler.ts`](../src/transport/pipeline/reliable-server/data-handler.ts)). The sanitizer drops malformed deltas and values: a `context` that is set but is not a string, a value entry without `value`, a blank path, prototype-polluting paths and keys, and values nested or sized beyond its bounds. The one blank path it keeps is the Signal K root-attribute form, `""` with an object value, used for vessel `name` and `mmsi`. It turns NaN and ±Infinity into `null`, and the sender applies the same rules ([`delta-sanitizer.ts`](../src/codec/delta-sanitizer.ts)).
