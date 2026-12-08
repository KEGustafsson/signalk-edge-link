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
| `src/transport/pipeline/reliable-server.ts` and `reliable-server/` | v3 server: sessions, DATA receive, ACK/NAK send, fleet send                                     |
| `src/transport/reliability/`                                       | `sequence.ts` (gap detection), `retransmit-queue.ts`, `replay-window.ts`, `connection-epoch.ts` |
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
3. Shaping and encoding: `pathFilter`, `pathPrecision`, `pathThrottle`, `useValueDedup`, path dictionary, JSON, MessagePack or compact tuples, Brotli, AES-256-GCM ([`delta-sender.ts`](../src/transport/pipeline/reliable-client/delta-sender.ts), [`src/codec/`](../src/codec/)). After `pathFilter` and `pathThrottle`, an update's structured `source` object is sent once per (`context`, `$source`) and omitted while unchanged, because the receiver dispatches by `$source`; it is sent again when it changes, every 60 s, after each values-snapshot replay or `FULL_STATUS_REQUEST`, and after a failed send ([`source-elision.ts`](../src/codec/source-elision.ts)). Updates without `$source`, or with a `signalk-edge-link*` `$source`, always carry it, as does a `source` longer than 2,048 characters as JSON.
4. Framing and reliability: v3 header with sequence and CRC16 ([`packet-codec.ts`](../src/codec/packet-codec.ts)); a copy is kept for retransmission until it is ACKed or dropped by the queue's size, age or retry limits ([reliability settings](configuration-reference.md#reliability--client-mode-advancedv3-only), [`retransmit-queue.ts`](../src/transport/reliability/retransmit-queue.ts)).
5. Send: UDP to `udpAddress:udpPort`, or to the active link when bonding is enabled ([`udp-socket-manager.ts`](../src/transport/udp-socket-manager.ts), [`bonding.ts`](../src/transport/bonding.ts)).

A v1 client skips `useValueDedup`, compact tuples, the v3 header and the retransmit queue, and sends the encrypted payload as the whole datagram ([`v1.ts`](../src/transport/pipeline/v1.ts)).

## Source elision

The client omits a repeated structured `source` ([`source-elision.ts`](../src/codec/source-elision.ts)) and the server restores it ([`source-registry.ts`](../src/domain/source-registry.ts)):

- The server remembers the last `source` each client sent per `context` and `$source`: at most 5,000 (`SOURCE_REGISTRY_MAX_RECORDS`), together at most 4 Mi characters counting each `source` as JSON plus its client, `context` and `$source` (`SOURCE_REGISTRY_REMEMBERED_SOURCES_MAX_JSON_LENGTH`), forgetting the one received longest ago. A `source` longer than 2,048 characters as JSON (`SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH`) is sent on every update and not remembered.
- An update with only `$source` whose `source` was forgotten keeps the identity of the record the same client last updated. When the record is gone too, the record gets the placeholder label `legacy:<$source>` and type `legacy`. The client adds the `source` to the first update for that `context` and `$source` once 60 s have passed since it last sent it, so the placeholder normally lasts about 60 s; it lasts longer if the client stops sending updates for that `$source`, or on v1, which does not retransmit, if that update is lost. A placeholder label or type never replaces one that came from a `source`, and a `source` always replaces a placeholder, whatever the timestamps.
- A `source` on an update whose timestamp is older than the remembered one's, such as a delayed packet, does not replace it, and the client keeps sending that `source` until an update with a timestamp no older than the remembered one carries it. A `source` on an update without a timestamp always replaces the remembered one.
- The server applies these rules in arrival order, and the reliable receiver accepts packets out of order while it fills a gap. When the `source` changes between two updates whose order decides which one is remembered (equal timestamps, or either without a timestamp), the client keeps sending the `source` until an update with a later timestamp than both carries it; after a change involving an update without a timestamp, it sends that `source` on every update.
- On v2/v3 the client also omits a `source` only once the server has acknowledged the DATA packet that carried it (a packet dropped from the retransmit queue unacknowledged, a force drain, or a NAK for the packet makes the next update carry it again; after a NAK the server may give up on the gap and acknowledge past it): until then a later packet could arrive first and be filled in with the `source` the server held before. v1 has no acknowledgements and omits it from the next update. If every NAK for a lost packet is lost too, the server gives up on the gap and acknowledges past it, and sends a `FULL_STATUS_REQUEST`; the client then sends every `source` again. If that request is lost as well, the next abandoned gap sends another, and otherwise the `source` reaches the server with the next resend, after at most 60 s of updates.

## Server inbound (v3)

Entry point: [`receive.ts`](../src/transport/pipeline/reliable-server/receive.ts).

1. Bonding probes: an `HBPROBE` is rate limited per source IP and HMAC-verified before it is echoed; it never reaches the header parser.
2. Parse header: check magic `SK`, version and CRC16; verify the HMAC tag on control packets and, with `authenticatedHeaders`, on DATA/METADATA.
3. Rate limit DATA and METADATA: 200 packets/s per session when the sender has a session, otherwise 200 packets/s per source IP ([`sessions.ts`](../src/transport/pipeline/reliable-server/sessions.ts)).
4. Decrypt and decompress DATA: an AES-GCM tag failure rejects the packet; Brotli output is capped at 10 MB ([`data-handler.ts`](../src/transport/pipeline/reliable-server/data-handler.ts)).
5. Session: created by an authenticated HELLO or by a DATA packet that decrypted; at most 5 per IP and 100 per server connection.
6. Sequence: replay window, gap detection, NAK for missing sequences, cumulative ACK every `ackInterval`.
7. Decode, sanitize and dispatch: MessagePack or JSON, path dictionary, value-dedup expansion, `$source` resolution, then `app.handleMessage` into the local Signal K tree. Sanitize ([`delta-sanitizer.ts`](../src/codec/delta-sanitizer.ts)) drops a delta whose `context` is set but is not a string, and a value entry with no `value`, a blank path (except `""` with an object value, the Signal K root-attribute form used for vessel `name`/`mmsi`), a `__proto__`/`constructor`/`prototype` path segment or key, nesting deeper than 32 levels, or more than 10,000 nodes. NaN and ±Infinity become `null`, as JSON encodes them. The sender applies the same rules before sending.
