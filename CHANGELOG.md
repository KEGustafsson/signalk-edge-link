# Changelog

All notable changes to signalk-edge-link are documented here.

## [5.1.0] - 2026-12-29

A guided setup for connections. A connection to 5.0.0 works; only a pairing code needs this
version at both ends.

### Added

- **Guided setup with a pairing code.** The dashboard sets up the first end of a connection,
  with a new key, turns the plugin on and shows a code, which sets up the other end. A boat
  also needs the address of the server when the code does not have it. More boats can use the
  code of a server.
- `GET /plugin-config` gives a `revision`, and `POST` refuses one that is not the current one.
  The settings page, the setup and the JSON editor use it, so a save cannot undo a change that
  somebody else has made since. Only for a key or token that both change, the later save counts.

### Fixed

- **A boat no longer keeps an old refusal of fleet sharing.** It said for good that the server does
  not share other vessels, also after fleet sharing was turned on there, if that server did not
  answer because it has no MMSI or UUID. It now says that the server has not answered, and what
  to do.

## [5.0.0] - 2026-12-27

A new dashboard. And Advanced (v3) packets, except for bonding probes, are now bound to
their client, so a single recorded packet can no longer shut a client out until it is
restarted. For that, both ends of an Advanced connection need this version at the same
time: boats, shore server and relays.

### Breaking

- **Boats, shore server and relays need the same version.** From this version on,
  an Advanced (v3) client and server refuse the packets of earlier versions, apart
  from bonding probes. Update them at the same time: with an earlier version at one
  end, the server takes no data, or the client no answers. The dashboard says which
  end it is (not if `authenticatedHeaders` is switched off at a server with the
  earlier version). Nothing has to be changed in the configuration. Basic (v1)
  connections are not affected.
- The options `authenticatedHeaders` and `epochBoundAuth` are gone. Every Advanced
  packet is now authenticated as a whole and, except for bonding probes, bound to its
  client, with no more bytes than with the defaults before (only a HELLO is longer,
  typically by 150 to 250 bytes, mostly for the encrypted ID and name of its vessel).
  A configuration that still has the options works; they are ignored.

### Added

- **The dashboard says whether each connection works.** The server diagnoses
  every connection and explains a problem with its likely cause and the steps to
  fix it: a key, mode or version that differs, a server address that
  cannot be found, a server that never answered, stopped answering or replies
  from an unexpected address, or a bonding link that is down. A Basic (v1) client
  gets no answers, so its own dashboard cannot say whether the data arrives. The
  result is `health` in `GET /connections` and the metrics responses.
- An Advanced (v3) server lists its clients by vessel name with their last
  contact, delay and loss (`peers` in the metrics responses), including vessels
  that went quiet.
- Day and night colours, following the device unless set.
- `GET` and `POST` of the runtime files give an `ETag`, and `POST` accepts
  `If-Match`. The dashboard uses it, so a save cannot undo a change that was made
  after the page was opened.
- `message` in the response of `POST /plugin-config` says when the plugin has to be turned on.
- **Copy report for support** collects a connection's state and counters.

### Changed

- **New dashboard.** Several connections start as a list with problems first.
  A connection opens on an overview with its status, data rate and estimated
  data use per day, in Advanced mode also delay and loss; what a client sends
  and the counters have their own pages. It works on a phone, and each page has its
  own address.
- The Webapps list and the App Store show the name "Signal K Edge Link" instead of
  "Edge Link Configuration". The App Store shows the new dashboard, and the first
  picture of the README, which was missing there.

### Fixed

- A client could get the same local port as another client on the same server,
  about once in 28,000 starts with two clients and more often with many. Its
  server's replies then went to the other one, and it reported no response until
  it was restarted.
- A client whose server never answered had a green dot on the dashboard.
- With `reliability.forceDrainAfterAckIdle`, a client reported "Connected" while
  its server was down, because the emptied queue read as nothing left to wait
  for.
- An Advanced (v3) server dropped the session of an idle client after 5 minutes
  while its heartbeats still arrived.
- When a server restarted, an Advanced (v3) connection lost what the client had sent
  in the meantime, and when a router gave the client another port, all data for 30
  seconds or more. The server could take 5 minutes to learn who the client was. The
  client now introduces itself again when its data has not been acknowledged for 5
  seconds. Then it sends again what is still in its queue. With the default settings,
  a packet expires there after 10 seconds or more; a full queue drops the oldest one
  sooner (`docs/configuration-reference.md`, Reliability).
- After an outage of a few seconds, or of more than 5 minutes, a value that had
  changed only once could stay old at an Advanced (v3) server. Rare cases remain
  (`docs/protocol-v3-spec.md`, FULL_STATUS_REQUEST).
- After an outage, a client with many packets per second or a slow link could go on
  sending packets twice without end, and reported losses that did not exist.
- With more than five boats behind one router, an Advanced (v3) server closed their
  sessions in turn, all the time. They got hardly any fleet data, and were asked for
  their metadata again and again. Now only a server with more than 100 sessions closes
  one to make room: the most silent one, or, if one IP address has more than half of them,
  the most silent one there.
- When a boat was restarted with fleet sharing switched off, the server refused the
  data about its vessel for 5 minutes.
- An older value could replace a newer one when a small packet arrived right after
  a large one and was unpacked first. Each packet is now handled as it arrives,
  which also takes less computing time.
- When the clock of a computer was set back, several things stopped until it had
  caught up. The dashboard was refused after 120 requests, its data rate stood still,
  and a lockout after wrong tokens lasted that long, too. An Advanced (v3) server
  dropped the data of each client after about 200 more packets, and did not answer the
  probes of bonded links.
  A client dropped the data of other boats, held back paths with a `minIntervalMs` in
  `pathThrottle`, raised and cleared no link alarms, and did not answer when a server
  asked for all values or metadata. Other boats still refuse the data of a boat whose
  clock was set back until it has caught up.
- After the first save on the settings page, the switch to turn the plugin on was missing
  until the page was loaded again. The page is opened again after a save now, and says that
  the switch has to be turned on.
- A change on the settings page was lost when the switch **Enabled** was used right after
  the save, if the plugin was off or Signal K older than 2.28.
- After a new management API token was saved while the plugin was switched off, as with the
  first save, the settings page kept the old one in the browser and said that the new one
  takes effect when the plugin restarts. The server checks it at once, so the page stores it
  now, unless `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` overrides it.
- When Signal K could not write its files while the plugin was running, `POST /plugin-config`
  and the changes under `/instances`, which the command-line tool uses, still answered that
  they were saved. They answer with an error now, the plugin goes on as before, and the
  settings page keeps the entries.
- The updates per minute of a path were wrong on the dashboard after the clock was set
  back or forward, for example at the start of a computer without a battery-backed
  clock.
- On a server with several clients, the averages at `networking.edgeLink` could mix two
  clients for up to 10 seconds after one took over from the other. A value that a client
  never reported is no longer given as `0` or `primary`, and without one of its four
  inputs there is no `linkQuality`.
- The documentation gave a dashboard address that returns JSON. The dashboard is
  at `/signalk-edge-link/`.

### Security

- **One recorded packet could shut a client out of an Advanced (v3) server.** The
  server kept its record of what had arrived for each address. A packet of another
  client, or of an earlier run of the same one, sent again from the address of a
  client, could make the server refuse all data of that client until the client was
  restarted. The same could happen without an attacker, when a network gave a
  client an address that another one had used before. Every packet except for bonding
  probes is now bound to one run of one client, and data counts once. What recorded
  packets can still do is in `docs/security.md`. Servers from 3.0.0 to 4.5.0 are
  affected.

## [4.5.0] - 2026-12-09

Fixes from a full code review of 4.4.0. The wire format stays compatible with
4.4.0 and 4.3.0 peers: every new packet field is optional and ignored by older
versions, which keep working without it. One difference is visible on an older
Advanced (v3) server: it still dispatches updates whose `source` is a reference
by `$source`, but its source registry can show `legacy:<$source>` labels and
count conflicts for their records (see `docs/GUIDE.md`).

### Fixed — data delivery

- **Late retransmissions are delivered.** The server gave up on a missing DATA
  packet after about 600 ms whatever the round trip, then dropped the
  retransmission as a duplicate, so one lost packet stayed lost on a satellite
  link. NAK rounds now back off from the client's reported RTT (about 3.2 s
  before giving up by default), and a packet that arrives after its gap was
  abandoned is dispatched once.
- **A client restart no longer blocks its own data.** After a HELLO raised the
  epoch, the replay window and sequence tracker took their baseline from the
  next DATA processed, which could be a pre-restart packet still being
  decompressed; new DATA was then refused until the next restart. The server
  now seeds both from the HELLO's sequence, and the client ignores ACKs for
  sequences it never sent (`stats.outOfRangeAcks`).
- **The first packets of a session are not dropped.** A packet just behind the
  first one seen was treated as already delivered.
- **Value dedup no longer injects old values.** An unchanged-value marker was
  expanded from the cache while the packet carrying the new value was still
  missing, and the cache survived sequence resets.
- **Bonding link switches resync.** The client resets its dedup, throttle and
  source baselines and sends a HELLO with `resync: true`, so the server on the
  other link drops its stale sequence and dedup state.
- **Vessel name, MMSI and callsign cross the link.** Root attributes
  (`path: ""` with an object value) were dropped on send and receive.
- **`sentence_filter.json` works.** Listed NMEA 0183 sentences are now dropped
  before sending, as documented.
- **Fleet values in a dropped FLEET_DATA packet are re-sent** through a
  snapshot, also after socket recovery.
- **A fleet join after a restart of fleet sharing gets current values.** A
  join within 3 s of the restart reused the tree walk taken before the stop
  and sent the values of paths that had changed while sharing was stopped.
- **A fleet join served from a shared tree walk drops replaced sources.** When
  a path's `$source` changed between the walk and the join, the join sent the
  old source's value next to the new one, and the client kept the stale entry.
- **A fleet join snapshot larger than the queue limit reaches every path.** The
  server queued all of a join snapshot at once, so beyond 20000 values it
  dropped its own oldest entries before any could be sent, and those values
  stayed missing until they changed. A snapshot now queues values while fewer
  than 10000 wait and continues, in key order from a current walk of the tree,
  each time the queue drains to 5000. A value dropped from a full queue by
  live traffic now makes a snapshot due, and is counted in
  `fleet.pendingEvictions` (`fleet_pending_evictions_total`).
- **A hub restart no longer silences a member's AIS uplink.** A client drops,
  without learning the vessel, fleet updates carrying a vessel and `$source` it
  uplinked itself in the last 10 minutes (`fleet.ownUplinkDrops`).
- **Send failures are reported.** A Basic (v1) send failure was treated as
  delivered; an Advanced (v3) one queued the batch twice. UDP send errors were
  counted twice.

### Fixed — security and robustness

- **MessagePack and Brotli decoding are bounded.** A 5-byte MessagePack payload
  could allocate about 270 MB, and 80 bytes of repeated array headers about
  64 MB. A pass over the payload now rejects any array, map, string, binary
  or extension length the remaining bytes cannot hold, nesting deeper than
  32, and truncated input before the decoder allocates. Brotli output is
  capped at the 512 KB parse limit.
- **Received values are bounded:** depth 32, 10,000 nodes. `NaN` and infinity
  become `null` on every encoding, and `__proto__`/`constructor`/`prototype`
  path segments are rejected.
- **Source snapshots** reject keys that exist on `Object.prototype` and cap new
  keys per object at 256.
- **Replayed DATA cannot evict a live session**: the replay check now runs
  before a session is allocated. Two clients behind one address are no longer
  cut off from each other after a hub restart.
- **Failed management auth is limited and logged.** Ten wrong tokens per minute
  from one IPv4 address or IPv6 /64 earn `429` until the window ends; denials
  are logged with the source address, never the token.
- **`subscription.json` problems are visible.** A zero-byte file no longer
  means "subscribe to everything", and an unreadable file at start marks the
  client unhealthy and retries.
- **Bonding link objects** must have both `address` and `port` when bonding is
  on.
- **Duplicate `connectionId`s** in a config save are rejected with `400`.

### Fixed — status and metrics

- A server outage now shows: the client reports "Waiting for server" and "No
  response from server for Ns", counts unacknowledged expiry as loss, publishes
  `ackAgeMs`, and backs off congestion control.
- `GET /status` reports health from the instance's health flag, not its status
  text. A failed start keeps its cause, and stopping the plugin no longer sets a
  plugin error.
- Signal K alarms are cleared when a connection stops. De-escalation waits for
  the cooldown, so a value at a threshold no longer notifies every check.
- RTT excludes the server's ACK hold time (new optional ACK field). Retransmits
  are spaced by RTT, so a delivered packet is no longer reported abandoned on a
  slow link.
- Bonding fails back at once when the backup link goes down, retries a failed
  bonding start, and only counts ACKs from the active link.
- `POST /delta-timer {"mode":"auto"}` returns `409` when congestion control is
  off.
- A saved runtime file is applied to the connection at once (`applied` in the
  response).
- Runtime routes (`POST /monitoring/alerts`, `POST /bonding`,
  `POST /config/sentence_filter.json`) use the connection validator's ranges.
- A legacy flat config with `serverType: false` starts as a client.
- One invalid connection no longer keeps the others down.
- The file watcher keeps retrying after a watched file is deleted.

### Changed

- **Runtime files are keyed by `connectionId`**, in
  `instances/id_<connectionId>/`. A rename no longer resets them, and the old
  name-based directory is moved there on first start.
- **Prometheus series carry a `connection` label** next to `instance`, which
  Prometheus renames to `exported_instance` under its default `honor_labels`.
  Families are grouped across instances.
- **New metrics:** `out_of_range_acks_total`, `unknown_path_id_values_total`,
  `ack_age_milliseconds` and `fleet_own_uplink_drops_total`. Per-session server
  telemetry is in `getMetrics().sessions[]`.
- **Packet capture** records direction and peer in a 20-byte pseudo-header,
  plus retransmits and inbound control packets. `POST /capture/clear` empties
  the buffer.
- **A repeated structured `source` is sent as a reference.** The client sends
  each `source` object in full when the server may need it, and otherwise a
  short content-addressed reference, `"source": "#<digest>"`. An update without
  a usable `$source`, and a few sources that cannot be referenced, always carry
  the object. An Advanced (v3) server replaces a reference with the exact object
  it received; an update whose reference it does not hold is still dispatched,
  without a `source`, kept out of the source registry and counted in
  `unknownSourceRefs`, and the server asks the client for its objects again, at
  a rate limited per session. A Basic (v1) server dispatches by `$source` and
  drops the reference, as it drops the object. When the object is sent and how
  references are formed: `docs/architecture-overview.md` (Source elision).
- **New optional protocol fields**, all documented in `docs/protocol-v3-spec.md`:
  - HELLO `resync` and `pathDictionary`;
  - ACK `ackDelayMs`;
  - a FLEET_ACK received-packet bitmap.
- **The protocol spec** now gives the 59-byte authenticated DATA overhead, the
  random starting sequence, and the compact-delta and dedup formats, with an
  authenticated DATA test vector.
- **CLI:**
  - `--token-file` and `--token -` (stdin);
  - instance ids are no longer taken from flags;
  - `status` exits 2 when an instance is unhealthy.
- **Web UI:**
  - token entry on `401`;
  - config cards that failed to load cannot overwrite the file;
  - the subscription JSON editor saves what was typed;
  - the connection list refreshes on its own;
  - errors stay until dismissed;
  - failover is guarded against double clicks;
  - N/A is shown for values never measured;
  - polling pauses in hidden tabs.
- **CI:**
  - the upstream plugin workflow is pinned;
  - duplicate runs are cancelled;
  - `prepublishOnly` runs the full check;
  - React hooks lint rules are on;
  - the npm audit test is opt-in.

## [4.4.0] - 2026-11-10

Fleet sharing, released. This is 4.4.0-beta.1 (below) plus the fixes listed
here, which came from a review of the beta and from field testing. Fleet
sharing stays opt-in. With `fleetSharing` off on either end, the wire format is
unchanged and 4.4.0 interoperates with 4.3.0 peers in both directions. Every
node that takes part in fleet sharing, relays included, must run 4.4.0:
earlier versions drop `fleetSharing` from their configuration on save. Node.js
24 or later is required (see 4.4.0-beta.1, Changed).

### Fixed — fleet sharing (since 4.4.0-beta.1)

A beta.1 client and a 4.4.0 server, or the reverse, still work together; the
fixes below take effect when both ends are updated, except where noted.

- **Busy paths no longer starve quiet ones.** Under a saturated byte budget, a
  value updated while waiting moved to the back of the queue, so frequently
  updated paths could wait forever. A waiting value now keeps its place, and
  values deferred by the budget go back to the front.
- **Replayed HELLOs cannot evict a member.** An old HELLO without a fleet
  request, or with an unreadable identity, replayed with a member's source
  address took the member out of the fleet. A fleet session now ignores any
  HELLO not newer than the one it was accepted with (`fleet.replayedHellos`).
- **No traffic reflection.** A fleet HELLO replayed with a spoofed source
  address drew the whole fleet stream to that address. Until the client
  confirms the stream with a FLEET_ACK or FLEET_NAK, the server now keeps one
  FLEET_DATA in flight and starts a new one at most every 20 s. A current
  client confirms as soon as it adopts the stream and again on every
  keepalive, so a lost confirmation does not stall the stream; a beta.1 client
  confirms with its first regular FLEET_ACK.
- **Fleet HELLOs are ordered by epoch, then timestamp.** A vessel restarted
  with its clock set back sent HELLOs older than its previous run's and was
  refused as a replay until its old session expired. The persisted connection
  epoch, which rises on every restart, now orders HELLOs first; a replay still
  carries an epoch no higher than the client's current one.
- **The server's own vessel stays private.** A client declaring the server's
  own vessel is refused (`fleet.identityRejected`), so `includeServerVessel:
false` cannot be bypassed.
- **Scope `all` no longer echoes a member's own uplink.** AIS targets and
  relayed vessels a member uplinked came back to it, its loop guard learned
  them, and it stopped uplinking them. The server now remembers, for 24 h,
  which member uplinked each context and does not send it back.
- **Metadata is under origin authority.** METADATA for another member's
  vessel is refused like its DATA (`fleet.originDrops`), so a client's
  periodic metadata snapshot cannot overwrite the owner's.
- **Loss on slow links is recovered (client).** With the default NAK timing
  the client gave up a gap after about 0.6 s and acknowledged past it, so a
  retransmit on a link with a long round trip arrived as a duplicate and the
  value was lost. The client now NAKs a gap for 8 s and applies any packet
  its replay window has not seen, whenever it arrives. The server answers
  repeated NAKs of one packet at most once a second, so its 3 retransmits are
  not spent within a single burst of loss.
- **The rate backs off once per loss.** A lost FLEET_DATA cuts the member's
  rate once, whether a NAK names it or it times out, and however often it is
  re-NAKed or the byte budget holds its retransmit back.
- **The server's own vessel is private in scope `all` too.** With scope
  `all` it was shared even with `includeServerVessel: false`.
- **Fleet ticks do not overlap.** A tick still sending on a slow socket made
  the next one resend the same timed-out packet and spend an extra
  retransmit.
- **The server raises a requested rate of 0 or below to 256 bytes/s**
  instead of ignoring it (such a request can only come from a crafted HELLO:
  a configured client `maxBytesPerSec` must be at least 256).
- **A newer HELLO's rate request applies to the running stream.** It took
  effect only when a new stream started.
- **A fleet packet still encoding at server stop is not sent.** It could go
  out through the socket of the next start.
- **A claim on the hub's vessel made before its ID resolved is dropped.**
  With `includeServerVessel` on, HELLOs are answered while the hub's own
  vessel ID is unknown; once it resolves, a member declaring that vessel
  leaves the fleet (`fleet.identityRejected`).
- **Metadata counts as an uplink in scope `all`.** A relay that sent a
  vessel's metadata before its values got that vessel back and stopped
  uplinking it.
- **The own vessel context is bounded in bytes.** A context of multibyte
  characters within 256 characters could make the HELLO identity too large
  for an accepted `pathFilter`, so the fleet request was left out; the bound
  is now 256 bytes encoded, on both sides.
- **Fleet sharing fails closed while the hub's own vessel ID is unknown.**
  Unless `includeServerVessel` is set, the hub then leaves fleet HELLOs
  unanswered (so no client can claim the hub's vessel) and scope `all`
  shares no other context. Clients retry every minute and join once the ID
  resolves. `fleet.helloDeferred` counts the deferred HELLOs, and the server
  logs a warning naming the cause at most every ten minutes.
- **Scope never hides a member from another member.** A member whose vessel
  another member had uplinked earlier (an AIS copy, before it joined) is
  always shared with that member; only the extra contexts of scope `all` are
  subject to the relay rule.
- **Refusing the server's own vessel is answered.** The client then reports
  `declined` instead of `not-offered`.
- **The learned set is saved safely on stop.** A forced save waits for a
  periodic save in flight, and writes go through a uniquely named, synced
  temporary file.
- **`not-offered` recovers by itself (client).** A client that started while
  the server was unreachable, or whose HELLO answers were lost in an outage,
  stayed `not-offered` until the 5-minute HELLO refresh. It now asks again
  every minute, and FLEET_DATA on its stream makes it `active` at once.
- **Fleet vessels stay off the uplink after a restart (client).** The set of
  vessels learned from the fleet was lost on socket recovery and plugin
  restart, so the values snapshot replayed after a restart sent them
  upstream. The set is now carried over and saved to
  `instances/<id>/fleet-learned.json`; a vessel not received for 24 h is
  forgotten, and at most 10000 are kept. The periodic metadata snapshot
  leaves them out too.
- **Replays cost nothing (client).** A replayed or duplicate FLEET_DATA is
  recognised from its authenticated header before it is decrypted or counted
  toward the 200-per-second inbound cap, so a flood of replays cannot crowd
  out new data.
- **Staleness protection survives many paths (client).** Past 20000 tracked
  paths, every path's newest-timestamp record was cleared at once; now the
  least recently updated one is dropped.
- **Fleet card.** Client hints cover a server that was unreachable at
  start-up, and the Signal K `self` alias as a vessel ID. The server card shows
  its state, no longer flags identity conflicts (a vessel reconnecting from a
  new port counts as one) as errors, and labels refused identities as such.

### Documentation

- Every node, relays included, must run 4.4.0 or later for fleet sharing: an
  earlier version drops `fleetSharing` from its configuration on save. How
  fleet sharing behaves on a relay is described in the configuration
  reference, troubleshooting, web UI and security docs.
- The client `fleetSharing.maxBytesPerSec` has no default: unset, the server's
  limit applies.

## [4.4.0-beta.1] - 2026-11-04

Beta of 4.4.0, published under the npm `beta` dist-tag; `latest` stays at
4.3.0. Fleet sharing is new and off by default. With `fleetSharing` off on
either end, the wire format is unchanged and this release interoperates with
4.3.0 peers in both directions; the conformance vectors regenerate
byte-identical. A fleet-enabled client connected to a 4.3.0 server reports
`not-offered` and its uplink keeps working (`docs/protocol-v3-spec.md` §15.1).
Node.js 24 or later is required (see Changed).

### Added — fleet sharing (`fleetSharing`, protocol v3)

- Every client of one server connection can receive the other clients' vessel
  data over the link it already opened; a vessel never receives its own data
  and needs no inbound port. Opt-in on both ends; with either end off, HELLO
  and the uplink are byte-identical to before. Wire format:
  `docs/protocol-v3-spec.md` §15 (new packet types `0x09`-`0x0C`).
- Vessel identity travels encrypted in HELLO; answers are bound to a per-HELLO
  nonce; FLEET_DATA is always HMAC-tagged and replay-checked.
- Scope `fleet` (default) or `all`, `includeServerVessel`, server and
  client-requested path filters and byte rates.
- Origin authority on the hub and echo suppression on the vessel prevent loops,
  including with `subscription.json` `context: "*"`.
- A captured HELLO replayed from another address cannot take a vessel from its
  live owner: a takeover needs a HELLO newer than the owner's newest one.
- Metadata (units, zones, display names) is sent with each path the first time
  a vessel receives it, and again when it changes.
- Reliable delivery with NAK and timeout retransmit; a member's rate backs off
  on downlink loss and recovers when loss stops; older values never overwrite
  newer ones.
- Every FLEET_DATA send, first or retransmitted, waits until the member's byte
  budget covers it, so a large batch is paced instead of sent as one burst.
  Packets target 1400 bytes; a value too large for that travels alone. A value
  whose packet would exceed the 65,507-byte UDP limit is not shared and is
  counted in `fleet.packetsAbandoned`.
- `fleet` block in `GET /metrics`, `signalk_edge_link_fleet_*` in Prometheus,
  and a Fleet Sharing card on the client and server dashboards.
- `npm run smoke:fleet -- <signalk-server bin>` runs a hub and two vessels as
  real signalk-server processes and checks the result over REST.

Not available on bonded clients or protocol v1.

### Changed

- **Node.js 24 or later is required** (`engines.node` `>=24.0.0`, was
  `>=20.9.0`). Node 20 and 22 are no longer supported or tested. Upgrade Node
  on the Signal K server before installing this version.
- CI tests Node 24 and 26, including the signalk-server plugin CI. Coverage,
  audits and package publishing run on Node 24.

## [4.3.0] - 2026-09-03

Hot-path performance release. No protocol or wire-format change: the
conformance vectors regenerate byte-identical, and 4.3.0 interoperates with
4.2.0, 4.1.0 and 4.0.x peers in both directions. Nothing in this release needs
a configuration change or a coordinated peer upgrade. The one observable API
change is that `normalizeKey` now hands back a copy of the cached derived key
rather than the cache's own buffer (see Fixed, below).

The figures below are like-for-like micro-benchmarks of 4.2.0 against this
release on one machine (Node 22, v3 with `authenticatedHeaders`, 20-delta
batches); they are relative indications, not throughput guarantees.

### Changed — performance

- **Packet assembly writes once.** `_buildPacket` allocated the header, then
  concatenated header + payload and again with the auth tag. It now sizes one
  buffer and writes header, payload and tag into it — `buildDataPacket` 6.4 →
  5.5 µs and `buildACKPacket` 5.1 → 4.7 µs per call on a 341-byte payload.
- **Value dedup serializes only what is new.** Each comparison re-serialized
  both the incoming value and the cached baseline. The baseline's stable
  representation is now memoized on the cache entry, `stableRepr` short-circuits
  primitives, and the replacement arrays for updates and values are allocated
  only when an entry actually changes — 34.3 → 18.1 µs per 20-delta batch, on
  both the send and the receive side.
- **Retransmit-queue expiry walks the age heap.** `expireOld` — called on every
  send, ACK and timer tick — scanned the whole queue. It now pops the same
  lazy-deletion min-heap that 4.2.0 added for eviction and stops at the first
  live entry inside `maxAge`: 38.5 → 14.9 µs per send with 2000 packets
  outstanding.
- **One msgpack encoder, reused.** `encode()` allocated a fresh 2 KiB scratch
  buffer per call; a module-level `Encoder` is reused and its result copied out,
  so encoded buffers stay independent of later encodes (11.4 → 9.9 µs per
  20-delta batch).
- **Fewer copies elsewhere on the hot path.** `encryptBinary` assembles
  `[IV][ciphertext][tag]` in a single concat and `decryptBinary` skips the
  concat when GCM `final()` yields no bytes; the path dictionary passes value
  entries through by reference when the path is unchanged (the receive path
  cloned every entry even with the dictionary off);
  `normalizeDeltaSourceRefs` allocates only when a stale `$source` is actually
  stripped; and the outbound dedupe key is built by concatenation rather than an
  array join.

### Fixed

- **A mutated key buffer could break every later packet.** `normalizeKey` is
  exported, and with `stretchAsciiKey` it returned the PBKDF2 cache's own
  buffer; a caller that modified it in place would have corrupted every
  subsequent encrypt, decrypt and control-tag operation using that key. The
  cache now hands out a copy. The cache itself stays keyed by a SHA-256 digest
  of the ASCII secret, so no plaintext key is retained beyond the live
  derivation.

### Tests

- Regression coverage for the cloning and laziness the optimizations rely on:
  msgpack buffers independent of later encodes; path-dictionary value-entry
  identity (reused when unchanged, cloned only on a real transform);
  `normalizeDeltaSourceRefs` selective cloning with a mixed delta; value-dedup
  lazy replacement on send and receive, memoized object repr, and the
  missing-baseline drop; and `RetransmitQueue.expireOld` heap-walk behaviour
  (stale-node skipping, strict `maxAge` boundary, early stop, `expired`
  notifications, empty-heap fallback).

### Documentation

- `docs/security.md` and `docs/GUIDE.md` §12 describe the per-process derived-key
  cache used by `stretchAsciiKey`: what it holds, why the plaintext key is not a
  cache key, and that callers receive a copy.

### Dependencies

- `fast-uri` override moved to `^3.1.7`. Four high-severity advisories
  (GHSA-5jgf-p345-68v8, GHSA-f65p-4m7j-42xc, GHSA-fph4-wmhf-6fwf,
  GHSA-jqff-g426-hqxp) were published against `<3.1.6`, which the in-suite
  `npm audit --omit=dev` gate reported for the pinned 3.1.5.
  `@rjsf/validator-ajv8` → `ajv` → `fast-uri` is the only consumer.

## [4.2.0] - 2026-08-30

Correctness and availability release from a second full-codebase review. No wire
format change: 4.2.0 interoperates with 4.1.0 and 4.0.x peers in both directions.

### Fixed — data delivery

- **A dedup sentinel with no baseline left paths silently absent.** The client's
  value-dedup cache has no TTL, but the server's expansion cache dies with its
  session. After a server restart or a session idle-expiry/eviction, every
  stable path kept arriving as a sentinel the new session could not expand, and
  those values stayed missing from the receiving tree until they next changed —
  with `requestFullStatusOnRestart` off (the default), indefinitely. The server
  now sends one `FULL_STATUS_REQUEST` per session when a sentinel arrives
  without a baseline, regardless of `requestFullStatusOnRestart`.
- **A fast server restart under continuous traffic left the session
  unidentified.** A server that came back inside `HELLO_REHANDSHAKE_ACK_IDLE_MS`
  (30 s) re-minted the session from the first DATA packet — no client identity,
  epoch 0 — and resumed ACKing immediately, so neither idle re-handshake trigger
  ever fired: telemetry stayed unattributed and anti-replay stayed disarmed for
  the life of the connection. The heartbeat now re-sends HELLO (idempotent
  server-side) once `HELLO_REFRESH_INTERVAL_MS` (5 min) has passed since the
  last one.
- **An undelivered value could suppress every later value in its deadband.**
  The path-throttle deadband recorded values as sent at the same point as the
  dedup baseline but was reset only on `FULL_STATUS_REQUEST`. It now resets
  alongside the dedup state on send failure and on retransmit-queue drop.
- **One malformed entry dropped the rest of its packet.** `transformDelta` and
  `(un)dedupDelta` dereferenced `update.values` on null or non-object update
  entries, so a single malformed entry in a decrypted DATA payload threw
  mid-batch and silently discarded every already-ACKed delta after it. Malformed
  shapes now pass through to the sanitize stage that rejects them.
- **A nested `NaN` or `Infinity` collapsed distinct values into one baseline.**
  `stableRepr` special-cased only a top-level non-finite number; deeper ones
  serialized to `"null"`, so dedup suppressed a genuine change and the receiver
  kept the stale cached value. Non-finite numbers are now tagged at any depth.
- **A resubscribe after a subscription error left the connection paused.** The
  successful resubscribe cancelled the pending error retry — the only path that
  reopened `readyToSend` — so the connection stayed paused until a plugin
  restart. The success path now reopens the send gate when a subscription error
  closed it.

### Fixed — availability

- **One connection's start failure took down every other connection.** A single
  failed `start()` cascade-stopped all instances in the plugin, with no retry —
  a bad server port also killed an unrelated shore uplink, and the
  socket-recovery machinery only covers errors after Ready. Now only the failed
  instances are stopped (still registered, so the UI shows them unhealthy and
  the plugin status reports `N/M active — <name>: <error>`), the healthy ones
  keep running, and the failed ones are retried with 30 s → 300 s backoff. An
  `EADDRINUSE` that clears brings the connection up without operator action.
  Total failure keeps the existing `Startup failed` plugin error.
- **Teardown is failure-isolated at every level.** One throwing unsubscribe,
  pipeline stop, or instance `stop()` no longer aborts the remaining teardown
  phases or the teardown of sibling connections, which leaked sockets, timers
  and watchers. `teardownPipelines` clears each handle before its `stop()` and
  contains each `stop()` individually.
- **Startup edges.** The lazy `require` in `plugin.start` moved inside its own
  catch (signalk-server never awaits `start()`, so a module-load failure
  surfaced as an unhandled rejection); a client socket error during Starting is
  recorded and rethrown by `start()` instead of yielding a Ready connection on a
  dead socket; `bindAndAwaitListening` settles when `stop()` closes the socket
  mid-bind; the config watcher retries a failed initial creation with the same
  backoff as every later recreate, and re-reads once after a recreate so a save
  landing in the watcherless window is not silently dropped.
- **Timers are owned by `stop()`.** `startHeartbeat` is idempotent and
  `pipeline.stop()` clears the interval even when the caller discarded the
  returned handle; pending start-retry timers are cancelled by `stop()` and by a
  replacement `start()`; an in-flight heartbeat tick that lost ownership no
  longer runs the HELLO refresh and cannot re-arm the retry chain.
- **`/sources` could grow without bound.** `mergeSourceSnapshot` enforced its
  provider cap per merge call only, so rotating provider names accumulated in
  the live tree. The cap now also holds against the target, while merges into
  existing providers stay allowed.
- **A failed default-config write is reported.** `initializePersistentStorage`
  checks `saveConfigFile`'s return value instead of proceeding without the file.

### Fixed — security

- The anti-replay guard now covers the METADATA channel. The H3 guard covered
  DATA only, and METADATA/source-snapshot dedup lives in the evictable,
  idle-expiring session — so a captured authentic METADATA datagram replayed
  after session expiry re-injected stale metadata or a stale source snapshot,
  and a replayed seq-0 chunk also reset restart detection. A second
  `ReplayWindow` over the META header sequence is enforced under the same rules
  as DATA: epoch-armed peers only, reset on a legitimate epoch increase,
  fail-closed for unhandshaked ports of handshaked addresses. No wire change.
- METADATA entries get the structural bounds the sibling source-snapshot channel
  already enforced (`meta-bounds.ts`): context and path length caps, depth,
  width and string limits, and prototype-pollution key rejection, applied before
  entries reach `app.handleMessage`.
- Management 500 responses no longer carry server detail. `POST /plugin-config`,
  `POST/PUT/DELETE /instances`, and every handler wrapped by `wrap()` return a
  fixed generic message with the detail logged server-side; the module-load
  failure status no longer includes loader filesystem paths.
- The rate-limit map is bounded. `checkRateLimit` evicts expired and oldest
  entries past `RATE_LIMIT_MAX_KEYS` (10 000): the cleanup interval runs only
  between `start()` and `stop()`, but the routes keep serving while the plugin
  is stopped, so every distinct client key seen in that state stayed in the map
  forever.
- A genuine string value cannot impersonate a value-dedup control tag. Real
  NUL-prefixed strings are escaped into a disjoint namespace, so no string can
  collide with the non-finite tags and suppress a real update.

### Fixed — management API and CLI

- `edge-link-cli` reached the wrong URL for every command.
  `new URL(endpoint, baseUrl)` resolves an absolute-path endpoint against the
  origin only, so requests went to `http://host/instances` instead of
  `http://host/plugins/signalk-edge-link/instances`, and no `--baseUrl` value
  could work around it.
- `POST/PUT/DELETE /instances` are async and await `restartWithConnections`.
  Returning the promise from a synchronous handler let a rejection escape both
  the handler's `try/catch` and Express, hanging the request and surfacing as an
  unhandled rejection.
- `GET /connections/:id/monitoring/retransmissions` clamps `limit` to a positive,
  capped value, matching its singleton twin.
- `/paths`, `/plugin-schema` and `GET /connections/:id/metrics` gain error
  containment: a sync throw or rejected promise becomes a 500 JSON response
  instead of an unhandled rejection or a hung request.

### Changed — metrics

- An in-window duplicate rejected by the replay guard now counts against
  `duplicatePackets`, not `replayedPackets`. A retransmit crossing an ACK is
  still in the live session's seen-set and is an ordinary duplicate;
  `replayedPackets` is left to sequences the session has no record of, which
  keeps it usable as replay evidence.
- The source-snapshot debug drop count reports `N+` when the provider inspection
  cap cut the scan short, instead of scanning every remaining key to make the
  total exact — the scan the cap exists to avoid.

### Changed — performance

- Retransmit-queue eviction is O(log n) amortised. `_evictOldest` ran a full
  5 000-entry scan on every `add()` once the queue hit `maxSize` — i.e. per
  outbound DATA packet during sustained loss, exactly when the link is already
  saturated. A lazy-deletion min-heap over the immutable `originalTimestamp`
  (stale nodes skipped on pop, compacted at a 2:1 stale-to-live ratio) brings a
  full-queue `add` from 41.3 µs to 0.79 µs in a like-for-like benchmark, with
  the old scan kept as an unreachable-path fallback.
- `mergeSourceSnapshot` caps providers _inspected_, not just accepted, so a wide
  snapshot against a full target no longer deep-validates every entry.
- Server metrics publishing no longer allocates a throwaway `SequenceTracker`
  per tick.

### Changed — internal

- `sanitize`, `filter`, `quantize`, `throttle` and `dedup` each re-implemented
  the `Delta | Delta[] | Record<string, Delta>` dispatch with diverging
  reference-preservation and null semantics (~120 lines). One `mapDeltaPayload`
  now carries it for all five, making drop-vs-unchanged behaviour uniform.
- The per-connection monitoring and failover route bodies were byte-for-byte
  copies of their singleton twins except for bundle resolution, and the drift
  had already produced a real bug (the lost retransmissions clamp). The four
  view bodies live once in `routes/monitoring-views.ts`.
- Six hand-rolled RFC-1982 half-space comparisons (sequence tracker, replay
  window, retransmit queue, client reliability, server data handler, value
  dedup) share `foundation/serial.ts`.
- The per-session pre-auth UDP rate limiter that the data handler and the
  METADATA dispatch each implemented lives once in `sessions.ts`; the manager's
  weaker `findDuplicateServerPorts` is replaced by the normalization-aware
  `validateUniqueServerPorts` the routes already use.
- Dead code removed: `MetaCache.diff` (the send pipeline uses
  `computeDiff` + `commit`), `teardownPipelines`' unreachable fallbacks for
  `stop()`-less pipelines, the `isShuttingDown` check after
  `validateStartPreconditions`, the unread `state.pingTimeout`, the no-op
  `warnIfOpenAccess`, and the unused `NetworkQualityResponse` and duplicated
  `ManagementAuthSnapshot`.

### Documentation

- `{"$": "dup"}` is documented as a reserved value shape in the v3 dedup
  encoding. A receiver cannot distinguish a genuine value of exactly that shape
  from the marker, and an escaping representation would change what existing
  receivers decode — a wire change the compatibility policy forbids. The sender
  transmits such a value verbatim and does not cache it, keeping both caches in
  agreement.
- The periodic HELLO refresh, the dedup-triggered `FULL_STATUS_REQUEST` and the
  METADATA anti-replay window are described in `docs/protocol-v3-spec.md`, and
  the METADATA window also in `docs/security.md`.
- Start-failure isolation and the start-retry backoff are documented in
  `docs/GUIDE.md` §11, `docs/troubleshooting.md` and `docs/web-ui.md`.
- `docs/metrics.md` and `docs/GUIDE.md` §13.2 state which rejections land in
  `duplicatePackets` and which in `replayedPackets`.

### Dependencies

- `@typescript-eslint/parser` and `@typescript-eslint/eslint-plugin` both moved
  to `^8.66.0`. The parser alone was bumped first, which broke `npm install`
  with an `ERESOLVE` conflict against the plugin's `^7.0.0` peer requirement.
- Dev dependencies: `webpack` 5.109.2, `@testing-library/jest-dom` 7.0.0,
  `ts-jest` 29.4.12, `html-webpack-plugin` 5.6.8.

## [4.1.0] - 2026-08-09

Correctness release from a full-codebase review. Three independent defects
could each stop a running link delivering data while the plugin still reported
healthy; all are fixed, with regression coverage.

### Fixed — data delivery

- **A client never re-handshook after the peer lost its session.** The HELLO
  handshake latched on first acknowledgement and nothing re-armed it. After a
  server restart (its epoch and replay-guard state gone) or a NAT/CGNAT source-
  port rebind, the server refused every DATA packet and therefore never sent the
  ACK that would have signalled trouble — so the link stayed dead until the
  client process restarted. The client now re-runs the handshake after
  `HELLO_REHANDSHAKE_ACK_IDLE_MS` (30 s) of ACK silence with packets
  outstanding.
- **A full-status replay delivered nothing for the paths it exists to restore.**
  The client's value-dedup and path-throttle state was never cleared, so a
  restarted server asking for a full replay received sentinels it had no
  baseline to expand (and dropped them) plus values the throttle discarded.
  Both are now reset on `FULL_STATUS_REQUEST`.
- **A lost packet could pin the receiver to a stale value indefinitely.**
  Value-dedup marked a value delivered at send time, so any packet that never
  arrived left the two caches disagreeing — and the sender had no reason to send
  an absolute again. The sender now resyncs whenever a queued packet leaves the
  retransmit queue unacknowledged (eviction, abandonment, age expiry) or a send
  throws after dedup, and the receiver ignores absolute values from a sequence
  older than the one that last wrote the path, so reordering cannot roll its
  cache backwards.
- **Server socket recovery built a second pipeline.** A transient interface
  fault left the original pipeline stranded with its sessions, epochs, replay
  guards and armed NAK timers, while its replacement started empty — dropping
  every existing peer back to the un-enforced anti-replay path. Recovery now
  re-attaches the existing pipeline to the new socket.

### Fixed — packaging

- `npm audit` now also covers devDependencies that webpack bundles into the
  published `public/` directory — `@rjsf/validator-ajv8` pulls `ajv` and
  `fast-uri` into the shipped browser bundle, where `--omit=dev` could not see
  them. `fast-uri` is pinned to `^3.1.5` to clear three high-severity
  host-confusion advisories that were reaching operators' browsers.

### Fixed — security

- Rate limiting no longer trusts `req.ip` under an unbounded `trust proxy: true`.
  Express resolves `req.ip` from the _leftmost_ `X-Forwarded-For` entry in that
  configuration — the one the client supplies — so the bucket key stayed
  attacker-chosen. `req.ip` is now used only when `trust proxy` is bounded (a
  hop count, CIDR, list or predicate), where Express walks the header
  right-to-left; otherwise the connecting address is used and the operator is
  warned once.
- An unrecognised value for `requireManagementApiToken` (or its environment
  variable) now fails closed instead of reading as "off". Absent still means
  "use the compatibility default"; explicit `false`/`0`/`no`/`off` still means
  off, so a deliberate opt-out cannot lock an operator out.
- `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN` now takes precedence over the stored
  `managementApiToken`, as the docs and the configuration panel have always
  stated. Previously the stored option won, so the documented rotation
  procedure kept a leaked token live while rejecting its replacement.
- The rate limiter no longer keys on the client-supplied leftmost
  `X-Forwarded-For` entry. Behind a trusted proxy a caller could mint a fresh
  bucket per request, removing the only brake on management-token guessing and
  growing the rate-limit map without bound.
- Management authorization resolves the plugin config once per request. Three
  separate reads meant a config rewrite landing mid-request could satisfy the
  fail-closed probe and then degrade to open access.
- `requireManagementApiToken` now accepts the common truthy spellings
  (`"true"`, `"1"`, `"yes"`, `"on"`) instead of silently reading a hand-written
  string as "off".
- Control-packet source validation works on bonded links again: the real
  datagram source is forwarded instead of a synthesised one, which had made the
  off-path spoofing check pass unconditionally.

### Fixed — observability

- Alert _state_ and alert _notifications_ are now separate. Rate-limiting the
  notification previously also suppressed the state, so a metric that cleared
  and re-crossed its threshold inside the cooldown was reported as "ok" by
  `/monitoring/alerts` and published `alert_<metric> 0` while the breach was
  ongoing. State follows the live condition; only notifications are throttled.
- Bandwidth rate gauges no longer read ~0 B/s on a loaded link. Sampling is
  destructive, and both the 1 s pipeline timer and every HTTP scrape called it,
  so a scrape shortly after a tick divided a few milliseconds of traffic. Rates
  are now recomputed at most every 500 ms, and history points are appended on a
  fixed 5 s cadence so the 60-slot buffer really spans the documented 5 minutes.
- Alerts no longer flap. A metric hovering at its threshold produced a
  raise/clear pair every second because an absent active alert bypassed the
  cooldown; escalation to a higher severity is still reported immediately.
- `alert_<metric>` is published for every configured threshold metric, including
  0 when not alerting, so a cleared alert reads as green instead of "No data".
- Source-registry no-op detection works: the per-sample timestamp is excluded
  from the merge hash, so `noops` is no longer permanently 0 and the receive
  path stops reallocating a record per update.
- `updatesPerMinute` is computed over the window a path has actually been
  tracked, not process uptime — a path started a minute ago on a node up for a
  month no longer reports 0.
- `PathLatencyTracker` evicts least-recently-used rather than first-inserted, so
  the busiest paths keep their latency windows.

### Fixed — configuration and UI

- `epochBoundAuth` and `requestFullStatusOnRestart` are recognised as advanced
  settings, so a connection using them opens with the Advanced section expanded
  instead of claiming it is at defaults.
- `connectionId` is part of the connection schema, and is now also minted
  server-side on any save that omits one and stamped onto migrated configs — so
  connections authored in Signal K's built-in plugin UI, via REST, or by
  `migrate:config` all get one. Renaming such a connection no longer fails
  redacted-secret restore.
- `schemaVersion` supplied by a client is validated as a supported integer
  rather than persisted verbatim.
- The delta-timer file watcher reports every out-of-range value, including `0`,
  instead of silently ignoring finite values outside the accepted range.
- A 403 lockout now carries the server's recovery instructions all the way into
  the card notifications, not just the panel.
- `schemaVersion` survives a save and is stamped by `migrate:config`, instead of
  being declared in the schema and dropped by every write.
- A 403 lockout surfaces the server's recovery instructions rather than
  "HTTP 403: Forbidden", and the delta-timer, sentence-filter and subscription
  cards surface the server's error message instead of a generic failure.
- An empty connection list is rendered as "no connections" instead of leaving
  stale tabs on screen polling dead instance IDs.
- `deltaTimer` is range-checked identically at startup, on file change and via
  the API; a hand-edited out-of-range value is rejected at boot rather than
  accepted and then reverted.

### Fixed — robustness

- A `stop()` landing while a bonding link is mid-`bind()` no longer hangs
  startup. The bind promise settled only on `listening` or `error`, and a closed
  socket emits neither, so `initialize()` — and the client start awaiting it —
  stayed pending for the life of the process.
- The per-IP session eviction now runs before the global one. With both limits
  reached, a single new source port evicted an unrelated peer _and_ this
  address's own LRU session, when freeing the per-IP slot alone was enough.
- `stop()` during client startup can no longer orphan a source-snapshot
  interval, and a stop during bonding initialisation no longer leaks sockets and
  a health-check timer.
- Per-IP session limit evicts that address's least-recently-used session instead
  of refusing the new one, so a client rotating source ports can handshake again
  immediately rather than waiting out the 5-minute idle TTL.
- Anti-replay window pruning is genuinely amortised; it previously scanned the
  whole window on every packet in the steady state.
- Path lookups on the dictionary, precision and throttle maps use own-property
  checks, so a Signal K path named after an `Object.prototype` member cannot
  produce a function or `NaN` on the wire.
- `MetaCache` is bounded like every sibling cache.

### Changed

- Coverage thresholds raised from 60–65% to 72–83%, matching what the suite
  actually delivers, so a real regression fails CI.
- `maxWorkers: 1` moved into the Jest config, so `test:watch` and a bare
  `npx jest` get the same serialisation as `npm test` instead of colliding on
  fixed UDP ports.
- The armv7 (Cerbo GX) CI leg no longer runs on every push and pull request. It
  emulates under QEMU and took ~13 minutes, setting the floor for how long a
  push took to go green while the rest of the matrix finished in ~2. It remains
  available on demand via `workflow_dispatch`.

### Documentation

- Prometheus scrape config now shows the required bearer token, and the README
  states plainly that every route is protected — there is no open read-only
  subset once a token is set.
- `pathPrecision` and `pathThrottle` documented as exact-path maps, not globs,
  and `pathThrottle`'s example corrected to the rule-object shape the validator
  actually accepts.
- `useValueDedup`, `useCompactDeltas`, `POST /connections/:id/bonding/failover`
  and `GET /monitoring/simulation` documented; `retransmitRate` and
  `alert_<metric>` added to the metrics reference.
- Stale module paths in `AGENTS.md` and `docs/GUIDE.md` updated to the current
  layout.

## [4.0.5] - 2026-08-08

Packaging only. No runtime, protocol, schema or UI change.

### Changed

- Version bump. **Note:** this release also changed `signalk.appIcon` back to
  `./icons/icon-72x72.png`. That is the correct form: `appIcon` resolves
  against the served webroot, which is the package's `public/` directory, so
  `./icons/icon-72x72.png` finds `public/icons/icon-72x72.png`. This undid
  4.0.3 in the right direction, just silently.

## [4.0.4] - 2026-08-08

Packaging only. No runtime, protocol, schema or UI change.

### Changed

- Version bump. **Note:** this release changed `signalk.appIcon` to a malformed
  `.icons/icon-72x72.png` (missing the leading slash). Fixed in 4.0.5.

## [4.0.3] - 2026-08-02

Packaging only. **No runtime, protocol, schema or UI change** — `lib/` and
`public/` are byte-for-byte what 4.0.2 shipped.

### Fixed

- `signalk.appIcon` pointed at `./icons/icon-72x72.png`, a path that has never
  existed in the published tarball (the icon ships at `./public/icons/`). The
  Signal K App Store fetches it from the tarball directly, so the listing
  fell back to the monogram icon. Corrected the path to
  `./public/icons/icon-72x72.png`.
- `signalk.screenshots[0]` referenced a `raw.githubusercontent.com` URL
  instead of a path inside the published package, and the file it pointed at
  (`docs/`) isn't part of the tarball (`files` in `package.json`) anyway.
  Added `docs/assets/edge-plugin-config.jpg` to `files` and changed the entry
  to the relative path `./docs/assets/edge-plugin-config.jpg`, matching how
  the App Store resolves plugin assets.

## [4.0.2] - 2026-08-02

Packaging only. **No runtime, protocol, schema or UI change** — `lib/` and
`public/` are byte-for-byte what 4.0.1 shipped.

### Changed

- `CHANGELOG.md` is now included in the published npm tarball (`files` in
  `package.json`), so it ships alongside the installed plugin instead of only
  being visible on GitHub.
- Added a `signalk.screenshots` entry to `package.json` so the Signal K App
  Store can show a configuration screenshot on the plugin's listing page.

## [4.0.1] - 2026-08-02

Test-suite and documentation only. **No runtime, protocol, schema or UI change**
— `lib/` and `public/` are byte-for-byte what 4.0.0 shipped, so upgrading is
optional and changes nothing on a running link.

The Signal K App Store's "Plugin test suite" indicator reported FAIL for 4.0.0.
The plugin registry runs a plugin's own suite in a network-isolated sandbox,
and two tests could not survive that environment. Both are fixed here.

### Fixed

- **`npm audit` test failed with no network.** The suite audits its runtime
  dependency tree, which needs the npm registry. Offline, `npm audit --json`
  exits non-zero but still prints JSON on stdout — an error envelope rather
  than a report — so it parsed cleanly and then failed the assertion on
  `metadata.vulnerabilities`. A payload without that field is now classified as
  "report unavailable" (warn, don't fail), matching how the suite already
  treated a missing or unparseable report. The audit is also skipped outright
  when the harness marks the run as sandboxed, rather than paying for a lookup
  that cannot succeed.
- **Link-flapping test was timing-fragile.** It sampled link state at fixed
  offsets against a 50 ms/50 ms flap, leaving milliseconds of slack against
  `setTimeout` drift, and failed on a loaded runner. It now polls for each
  transition, treating the timeout as a ceiling on a stall rather than a
  schedule the link must keep.

### Documentation

- `.github/workflows/plugin-test.yml` records that the plugin registry reads
  the `test-command` declared there and runs it sandboxed, so the constraint is
  visible where the command is chosen.
- `.planning/codebase/TESTING.md` gains a section on keeping `npm test`
  hermetic: loopback-only networking, bounded runtime, no wall-clock schedules,
  and self-skipping for tests that genuinely need the network.

## [4.0.0] - 2026-07-31

Fixes every finding from the multi-aspect review in
`.planning/reviews/2026-07-26-code-review.md` (security, protocol reliability,
lifecycle, web UI, test quality, configuration parity, hot-path performance),
plus a series of defects found by running the plugin on a real
client → proxy → server link. Those were almost all in the observability
layer — figures the UI invented rather than measured, and error messages that
named the wrong cause — and they are called out individually below.

**The wire format is unchanged** — the conformance vectors regenerate
byte-identical, so a 4.0.0 peer interoperates with a 3.x peer on the UDP link.
The major bump reflects the behaviour changes below, not a protocol break.

### Breaking changes

Each corrects behaviour that was documented or implied but never actually
implemented. None removes a working feature, and none requires a coordinated
upgrade of both peers.

- **Sender-only options are stripped from SERVER connections on load.**
  `pathFilter`, `pathPrecision`, `pathThrottle`, `brotliQuality`,
  `useValueDedup`, `useCompactDeltas` and `heartbeatInterval` were accepted,
  persisted and rendered in the UI for server connections, but no server code
  path has ever read them — the receiver auto-detects the wire encoding. A
  server that carried them behaves identically after upgrading; they simply
  stop appearing in the configuration form.

  _Why this is breaking:_ an operator who set `pathFilter` on a server
  connection believing it filtered inbound data will now see that setting
  disappear rather than silently do nothing. If you were relying on any of
  these, set them on the **client** (sending) side, which is where they take
  effect.

- **DATA arriving on an unhandshaked source port of an already-handshaked peer
  address is rejected.** This closes a replay bypass (see Security below). A
  conforming client always completes a HELLO handshake before sending DATA, and
  HELLO is now retried with backoff until confirmed, so only replayed or
  spoofed traffic is affected.

  _Why this is breaking:_ a non-conforming sender that transmits DATA without
  ever completing a handshake — or that changes source port mid-stream without
  re-announcing — will now have those packets dropped instead of accepted.
  No first-party client does this.

- **Network-quality fields may be absent, not zero.** `packetLoss`,
  `retransmissions`, `queueDepth`, `retransmitRate` and `activeLink` join
  `rtt`, `jitter` and `linkQuality` in being **omitted** rather than reported
  as `0` (or `"primary"`) when the peer never reported them. A server derives
  these from client telemetry, and a peer that reports some fields and not
  others — an older build, or a value the ingest validator rejected — must not
  have its silence rendered as a measurement. Consumers should treat absence as
  "no data"; a `0` now means a measured zero. `linkQuality` is withheld unless
  all four of its scoring inputs are present, since a substituted zero can only
  inflate the score.
- **`maxNakRounds` moved from the client to the server reliability schema.** It
  is receiver-side, connection validation only ever accepted it in server mode,
  and no client code path read it — so setting it on a client saved
  successfully and did nothing. Existing server configurations are unaffected.

### Added

- **Epoch-bound packet authentication (`epochBoundAuth`, opt-in, default off).**
  Binds each packet's HMAC tag to the connection epoch established in the HELLO
  handshake, so a captured packet only authenticates inside the epoch it was
  sent in.

  This closes the last replay residual. Anti-replay enforcement arms only once
  a peer completes a handshake, so a packet replayed from a source address the
  receiver has never seen lands on a freshly-created guard with epoch 0 — there
  is nothing to enforce against. Keying guards per address closes source-port
  rotation but cannot close source-IP spoofing; epoch binding does, because the
  receiver has no valid epoch to verify such a packet against. It also expires
  captures across a peer restart, since the epoch advances.

  Uses flag bit 5 (`EPOCH_BOUND_AUTH`) and adds no bytes on the wire. The flag
  sits inside the HMAC-covered header, so it cannot be stripped to force a
  downgrade. HELLO is exempt — it is the packet that establishes the epoch.

  **Both ends must enable it and both must run 4.0.0 or later**; an older peer
  computes the tag without the epoch, so every packet would fail
  authentication. Left off by default so mixed fleets keep working during a
  rolling upgrade — enable it once every vessel is on 4.x. Requires
  `authenticatedHeaders` and protocol v3, both enforced by config validation.
  See `docs/protocol-v3-spec.md` §5.1.

- **Observability counters.** `GET /metrics` now exposes, under `stats`:
  `replayedPackets` (datagrams the anti-replay guard refused — the only
  external evidence the mechanism fired), `epochAuthMismatches` and
  `epochAuthPending` (see Security), `fullStatusCascadeFired`,
  `snapshotReplayDeltas`, `processDeltaCalls` and `deltasBufferHighWaterMark`
  (peak outbound buffer depth — the backpressure signal that precedes
  `droppedDeltaBatches`). Several were counted since the beginning and read by
  nothing, which made the conditions they record undiagnosable from outside the
  process.

### Security

- **Anti-replay could be bypassed by rotating the source port.** The per-peer
  replay guard was keyed on `address:port`, so a datagram from an unseen port
  got a fresh guard whose empty window accepted every sequence and whose epoch
  of 0 disabled enforcement outright. A captured DATA datagram could therefore
  be replayed verbatim from any other port — while the legitimate session was
  still live — re-injecting a stale position or depth into the Signal K tree.
  Handshaked source addresses are now tracked, and DATA arriving on an
  unhandshaked port of a known address fails closed. Guards remain per-port so
  multiple clients behind one NAT keep independent sequence windows.
- **With bonding enabled, anti-replay was inert and client telemetry was
  silently dropped.** Bonding was initialised _after_ the first HELLO, so HELLO
  left on the plain socket while all DATA left on the bonding link's port; the
  data-carrying session never handshaked. Bonding is now initialised first, and
  HELLO is re-sent on failover/failback, which move the source port again.
- **Control packets were accepted from any source address, and the NAK source
  doubled as the retransmit destination.** A spoofed NAK naming 256 sequences
  turned a client into a ~290x reflector, and a replayed ACK could suppress
  loss recovery indefinitely. Control packets are now restricted to configured
  peer addresses and always sent to the configured destination.
- **HELLO is retried with exponential backoff** until a control packet confirms
  the handshake. Previously a single lost datagram left the session
  unhandshaked for its lifetime.
- **Bodyless mutating POSTs** (`/capture/start`, `/capture/stop`,
  `/bonding/failover`, `/connections/:id/bonding/failover`) now reject
  cross-site form submissions. Under the documented open-access default, any
  page an operator visited could previously trigger them.
- **An `epochBoundAuth` mismatch reported itself as a key problem.** A receiver
  that requires epoch binding refuses packets from a sender that does not bind,
  and refused them as `"v2 authentication failed: packet tampered or wrong
key"` — sending an operator after a key mismatch that did not exist. The two
  distinct causes are now reported separately, because they point at different
  machines: `EPOCH_BOUND_AUTH flag not set` is a real configuration mismatch
  (counted in `stats.epochAuthMismatches`, logged naming the setting), while
  `requires an established peer epoch` means the sender **is** binding but no
  HELLO has established its epoch yet — the ordinary startup window, which
  clears itself (counted in `stats.epochAuthPending`, logged at debug).
- **The interop direction reported the same condition as a key-format
  mismatch.** When the sender bound an epoch, the receiver did not require
  binding, and the receiver held no epoch for that source, the tag was verified
  against a value the sender never used. That can never match, so it surfaced
  as `"(possible stretchAsciiKey or key-format mismatch between peers)"`. Both
  directions now raise the same specific error; behaviour is unchanged, the
  reported reason is now the real one.
- **`epochBoundAuth` is asymmetric, and this is now documented.** Enforcement
  lives in the receiver: with it on at the sender and off at the receiver the
  link keeps working while providing none of the protection it was enabled for.
  `docs/security.md` carries the four-way table.

### Reliability

- A permanently lost sequence pinned `expectedSeq` for up to 1025 packets:
  frozen cumulative ACK, endless NAK re-emission, and no further RTT samples.
  NAK rounds per sequence are now bounded and the window advances past a gap
  the sender can no longer fill.
- A failed UDP send consumed the sequence number without queueing the packet,
  creating a hole the client could never fill. Packets are now enqueued before
  sending.
- The retransmit queue assumed Map insertion order equals sequence order, which
  concurrent sends and UDP retries violate.
- Loss accounting recorded one sample per retransmitted packet into a 50-slot
  window, so a single burst reported 100% loss and walked the delta timer to
  its 5s ceiling for minutes. One sample per loss event is now recorded.
- The recovery burst defaulted to 500 packets/s against a receiver budget of
  200/s; it is now clamped to half the receiver's budget.
- Retransmit abandonment and receive-side gap abandonment are now counted and
  logged instead of being silent.
- **Jitter was reported as a hard 0 ms on every stable link.** RTT was sampled
  as a `Date.now()` difference, which has whole-millisecond resolution, so on a
  stable link every sample was the same integer, the variance across them was
  exactly 0, and no amount of rounding could recover it. Samples now come from
  a monotonic high-resolution clock (`performance.now()`, stored as `sentAtHr`
  on the queue entry). `originalTimestamp` stays on `Date.now()`, since
  age-based eviction wants wall-clock time.
- **`skipOwnData` stripped everything but RTT from client telemetry.** A server
  therefore saw a real round trip from its client and 0 ms jitter beside it —
  the jitter was never sent, and the receiver substituted 0 for it. The setting
  means "do not forward my own `networking.edgeLink.*` paths as ordinary data",
  which is not what this dedicated, source-labelled telemetry is; the receiver
  consumes it rather than dispatching it, so there is no loop to prevent. The
  whole quality set is now sent.
- **Client telemetry published a seeded `rtt: 0` before any ACK was timed.**
  `metrics.rtt` is seeded to `0`, not undefined, so the peer received a 0 ms
  round trip it could not distinguish from a measured one. `rtt` and `jitter`
  are now omitted until `rttSamples` shows a real sample; a measured zero is
  still sent.
- **Instance-scoped telemetry paths were discarded.** A multi-connection or
  proxy deployment publishes link telemetry under
  `networking.edgeLink.<instanceId>.*`, and the receiver matched only the bare
  prefix — so a proxy's server showed N/A for every network-quality field while
  its client looked healthy. The instance segment is now resolved, and the
  unscoped form still works.
- Late retransmissions arriving after the window advanced were dispatched a
  second time, re-injecting a stale delta.
- Metadata/source-snapshot chunk dedup tracked only the newest envelope, so one
  ordinary UDP reordering permanently dropped a straggling chunk.
- Server-mode socket errors were terminal; a transient interface flap killed
  the listener for the process lifetime. Server mode now recovers with backoff,
  keeping `EADDRINUSE`/`EACCES` fatal.
- **A restarted peer's new sequence stream could be silently dropped.** An
  epoch increase re-baselined the anti-replay window but not the session's
  sequence tracker, so when the peer's fresh random initial sequence landed
  below the previous stream (and within the resync threshold) every packet was
  classified as a late arrival — correctly not re-dispatched, and therefore
  lost. Peer-restart detection now resets the session's sequence and loss state
  too.

### Lifecycle

- `stop()` during an in-flight `start()` could start the remaining instance
  group _after_ teardown, leaving live sockets and timers with no registry
  entry and no way to stop them.
- `start()` ignored an invalid FSM transition and leaked a dedupe-cleanup
  interval on every repeated start.
- `startClient()` allocated timers and sockets after awaits with no shutdown
  guard; keepalive and heartbeat intervals now self-clear if they observe a
  stopped instance.
- The delta timer only set a flag and never flushed, so the tail of a burst sat
  in the buffer until the next inbound delta — indefinitely if the source went
  quiet. This now matches documented behaviour.
- A dead send path reported as _healthy_, because health was inferred from
  status text and "UDP socket not initialized - cannot send data" matched none
  of error/fail/stopped.
- A subscription retry succeeding during socket recovery re-opened the send
  gate, overflowing a buffer that could not drain (50% discarded per overflow).
- A transient read error on `subscription.json` fell back to
  `subscribe: [{path: "*"}]`, which could silently switch a metered link to the
  full Signal K firehose. The fallback now applies only to a genuine ENOENT.

### Web UI

- **Absent network-quality values render as `N/A`, not `0`.** `?? 0` at the
  display layer would have put the invented number straight back on screen one
  layer below the API fix. A reported zero still renders as zero.
- **Monitoring & Alerts showed permanent zeros.** The card read `lossRate` and
  the retransmission counters from the top level of the response, while the
  producers emit `overallLossRate` and place the counters under `summary`. Every
  read resolved to `undefined` and rendered as `0` — a stalled panel rather than
  a visibly broken one. Because every field is optional, TypeScript could not
  catch it; the `MonitoringData` type described the card's assumption rather
  than the API.
- **Rejected control packets are always shown on a client, and count as an
  error.** The counter is the explanation for a client that sends into a void:
  no RTT timed, cumulative ACK frozen, queue depth climbing. It previously had
  no reader at all, and once shown did not feed the card's own verdict, so the
  card could display a red row and "No errors detected" together.
- Switching connection tabs could display the previous connection's config and
  **save those values to the newly-selected connection's file**.
- v3 monitoring, congestion and bonding cards were fetched once and never
  refreshed, so bonding "Active Link", per-link RTT/loss and Active Alerts sat
  frozen while the metrics card advertised a 15s refresh.
- Metrics polling swallowed every failure including 401, leaving a dashboard
  stuck on "Loading metrics…" with no notification.
- Server connections never fetched monitoring data at all, so the alerts card
  could not render.
- `SubscriptionCard` silently discarded per-path `period`/`minPeriod`/`policy`/
  `format` on save, and the JSON editor re-serialized the textarea mid-edit.
- The "Advanced settings" disclosure never engaged, because a materialized
  schema default (`authenticatedHeaders: true`) was read as operator intent.
- Toggling server↔client dropped six common settings.
- Accessibility: connection card headers are keyboard-operable, notifications
  are announced, tabs expose `tablist`/`tab`/`aria-selected`, JSON textareas
  are labelled.

### Configuration and documentation

- **`udpMetaPort` was documented across six files but does not exist in the
  code**, so v1 metadata transport was documented as available while being
  permanently unreachable. Removed; metadata requires v3.
- **`protocolVersion` was documented as defaulting to 3** in `docs/GUIDE.md`
  and in the TypeScript JSDoc, while the schema and runtime use 1 — a user
  following the guide silently got basic v1.
- `heartbeatInterval`'s documented range contradicted the enforced minimum, so
  a doc-following config was rejected on save.
- Seven sender-only options (`pathFilter`, `pathPrecision`, `pathThrottle`,
  `brotliQuality`, `useValueDedup`, `useCompactDeltas`, `heartbeatInterval`)
  were accepted and persisted on server connections that never read them — an
  operator could set `pathFilter` on a server and reasonably believe inbound
  data was filtered. They are now client-only in both schema builders and are
  stripped from server configs on load.
- `brotliQuality` was schema type `number` but validated as an integer, so the
  UI accepted `6.5` and the save failed.
- Documented `brotliQuality`, `pathFilter`, `pathPrecision` and `pathThrottle`,
  which were implemented and rendered in both UIs but documented nowhere.
  `pathPrecision` is lossy and now says so.
- Config migration validated before sanitizing — the inverse of startup order —
  so a legacy `protocolVersion: 2` config carrying v1-only ping fields threw in
  `npm run migrate:config` while loading fine at runtime.
- Removed `samples/v2-with-bonding.json` (removed protocol v2, superseded by
  the v3 equivalent).

### Performance

- The source registry ran a recursive canonicalization, a `JSON.stringify` and
  a SHA-256 per _received update_ — roughly 10us each, ~8% of an ARM gateway
  core at 1000 deltas/s — and discarded essentially all of it.
- The delta sanitizer allocated arrays before its unchanged early-return, on a
  path that runs twice per outbound delta.
- `extractLiveMeta` compiled a RegExp per delta, and `resolveSelfContext` was
  re-resolved (and could log) per delta.

### Tooling

- **`npm audit` now covers runtime dependencies only** (`--omit=dev`). Build and
  test tooling never reaches an operator — the package publishes `lib/` and
  `public/` only — so a dev-tree advisory no longer fails `npm test`. Dev
  advisories remain visible in the non-blocking CI audit job. Also fixed a
  double-count that summed `metadata.total` alongside the severity buckets, and
  an unreachable registry that read as zero vulnerabilities instead of being
  reported.
- Bumped the `js-yaml` override 4.2.0 → 4.3.0; the pin had become the advisory
  it was meant to avoid.

### CLI

- Added a 30s request timeout; a host that accepted but never answered blocked
  the CLI forever.
- `instances show --format=json` printed a one-element array despite
  documenting "print one instance".
- `--limit`/`--page` accepted `12abc` as `12`.

### Tests

- Added a route auth-coverage gate running every registered route's full
  middleware chain: 37 of 43 routes were guarded only by middleware that every
  route-module test stubbed to a pass-through, so removing a guard left the
  suite green.
- Added a real DATA round-trip through the shipped pipelines across six codec
  combinations; the pre-existing "e2e" suites reimplement the wire path.
- Fuzz tests asserted inside `catch` blocks — including the AES-GCM bit-flip
  test — so they passed when the parser stopped throwing at all.
- Added direct coverage for client socket recovery, client control-request
  dispatch, server packet-loss aggregation (including uint32 wraparound), and
  real heartbeat timer behaviour.
- Converted the NAK-timing tests from real sleeps with ~20ms margins to fake
  timers.
- Added a real-socket configuration matrix. Every defect reported from a
  running link was invisible to this suite for one of two reasons: the harness
  erased what broke (in-process suites pipe bytes between pipelines and hand
  the receiver a synthetic `rinfo`, removing DNS and the kernel's view of a
  datagram's source — where the hostname peer check lives), or the assertion
  checked shape rather than justification (`linkQuality` is a number, while the
  number was invented). The new suite binds real UDP sockets, configures peers
  by hostname, varies the options that ship, and asserts `GET /metrics` — the
  JSON the web UI renders — across seven single-hop configurations, the
  telemetry round trip including the cold state where absent must stay absent,
  instance-scoped telemetry as an interop contract, a two-hop proxy chain, and
  an `epochBoundAuth` mismatch asserted on the diagnosis rather than the
  refusal.
- Added a counter-reachability sweep: every numeric counter the registry
  defines must be readable from some endpoint or named as deliberately
  internal. It found eight counters that were defined, incremented, and exposed
  by nothing.
- Added a telemetry contract test pinning that every path the publisher emits
  is either ingested by the receiver or listed as deliberately local, so a new
  metric cannot be silently dropped on the wire.
- Two existing tests had pinned defects as intended behaviour and were
  corrected: one asserted that `skipOwnData` leaves only RTT in client
  telemetry, and one asserted `rtt: 0` for an unmeasured link, contradicting
  the documented response shape.

## [3.1.0] - 2026-07-02

### Fixed

- **Self-context resolution.** `resolveSelfContext` no longer produces a
  double-prefixed `vessels.vessels.urn:...` context on a real server, which
  had caused live `vessels.self` meta to be shipped under a context that
  never matched snapshot cache keys.
- **Async subscription errors no longer pause an instance forever.** The
  `errorCallback` passed to `app.subscriptionmanager.subscribe()` can fire
  asynchronously after `subscribe()` returns; both subscribe call sites now
  share a generation-guarded handler that arms the existing retry loop, with
  escalating backoff (5s → ... → 5min) for persistently erroring
  subscriptions and no interference from torn-down generations.
- **`plugin.start()` rejections are now caught and reported** via
  `app.error` + `setPluginError` instead of surfacing as an unhandled
  promise rejection in the server process.
- Hard failure states (config validation, duplicate ports, no connections,
  startup failure, all-connections-down aggregation) now route through
  `setPluginError`/`setProviderError` so the admin UI reflects plugin
  errors, falling back to `setPluginStatus` on older servers.
- `handleMessage` receiver dispatch now passes `"signalk-edge-link"` as the
  `providerId` instead of `""`, fixing unattributed `skserver-raw` data-log
  lines.
- `reportOutputMessages` now receives the real coalesced delta count so the
  server Dashboard write rate is accurate.
- The v1 pipeline is now constructed with the per-instance `appProxy`,
  matching v2/v3, so its status writes update instance status instead of
  overwriting the plugin-level status line.
- `mergeSourceSnapshot` now detects (once) when `app.signalk.retrieve()`
  stops returning a live tree reference and logs an explicit error instead
  of silently losing `/sources` merges.

## [3.0.0] - 2026-06-26

### Security

- **DATA anti-replay window (v3).** The server now keeps a per-peer sliding
  replay window (high-water mark + recently-seen sequences) that **survives
  session idle expiry and eviction**, closing the replay vector where a captured
  DATA datagram could be re-injected after the live session state was gone. The
  window is reset only on a strictly higher **connection epoch** advertised in
  the client's HMAC-authenticated HELLO, distinguishing a legitimate restart
  from a replayed HELLO. No per-packet wire change (the epoch is an optional
  HELLO field); pre-H3 peers are unaffected. Rejections are counted as
  `replayedPackets`. Cross-epoch replay (~1e-6) and the post-server-restart race
  remain documented residuals — see `docs/security.md`.

### Breaking changes

- **Protocol version 3 is now the default wire format.** v2 peers (running
  signalk-edge-link < 3.0.0) can no longer exchange data with v3 peers unless
  both sides are upgraded. Mixed v1/v3 networks are not supported on the same
  connection — upgrade both ends together.

- **Automatic config coercion:** existing `protocolVersion: 2` connection
  configs are silently coerced to `3` on first start. No manual migration is
  required, but downgrading a peer back to 2.x will require setting
  `protocolVersion: 2` explicitly.

- **`authenticatedHeaders` now defaults to `true` (v3).** DATA/METADATA packet
  headers are authenticated with an HMAC tag by default, preventing on-path
  header tampering (e.g. sequence-number forgery). Two default-configured v3
  peers interoperate automatically. **Both ends must use the same setting** — to
  pair with a peer that cannot enable it, set `authenticatedHeaders: false` on
  both ends (restores the legacy CRC-only header). Adds 16 bytes/packet. See
  `docs/security.md`.

### Architecture

- **React 19 webapp rewrite.** The plugin configuration UI is now a modular
  React component tree (~3 000 lines added, 2 342-line vanilla-TS string
  engine removed). Features: multi-connection tab navigation, live metrics
  polling, subscription / delta-timer / sentence-filter editors, metadata
  streaming controls, bandwidth sparklines, path analytics, congestion-control
  and bonding dashboards.

- **Simplified connection configurator (progressive disclosure).** Each
  connection card now shows only the essential fields (name, mode, address,
  port, encryption key, protocol) by default; compression, reliability,
  bonding, congestion-control and per-path tuning are tucked behind a per-card
  "Advanced settings" toggle. The advanced section auto-expands for connections
  that already use those options, and collapsing it never discards configured
  values. Added an intro guidance line explaining the server/client choice and
  the must-match key/protocol requirement.

- **Layered source tree cutover.** All temporary re-export shims at
  `src/CircularBuffer.ts`, `src/config-io.ts`, `src/constants.ts`,
  `src/config-watcher.ts`, and `src/shared/crypto-constants.ts` have been
  deleted. Callers now import directly from the canonical foundation and
  application layers.

- **Security hardening (phase 6).** Explicit string aliases for protocol
  values, `DecryptError` typed exception, and key-mismatch diagnostics.

### Maintenance

- Fixed stale `publish-packages.yml` comment that incorrectly described the
  trigger as "on every push to main or dev" (actual trigger: `workflow_dispatch`).

### Security hardening

- **Management API:** logs an explicit open-access warning at startup when no
  `managementApiToken` is configured; `POST /plugin-config` now preserves the
  configured token / `requireManagementApiToken` when those fields are omitted
  from a request body (an incomplete write can no longer silently disable auth);
  auth telemetry is no longer exposed on `/status` and `/metrics` in open-access
  mode; config-file route errors no longer disclose absolute filesystem paths.
- **Authenticated packet headers (`authenticatedHeaders`, v3):** binds each
  DATA/METADATA header (type/flags/sequence/length) to the encrypted payload
  with a 16-byte HMAC tag, closing the unauthenticated-header tampering gap.
  Enabled by default (see Breaking changes above); both peers must use the same
  setting. Includes downgrade rejection and end-to-end + proxy relay tests.
- **DATA anti-replay window (v3):** the server keeps a per-peer sliding replay
  window (high-water mark + recently-seen sequences) that **survives session
  idle expiry and eviction**, closing the replay vector where a captured DATA
  datagram could be re-injected after the live session state was gone. The
  window resets only on a strictly higher **connection epoch** advertised in the
  client's HMAC-authenticated HELLO, distinguishing a legitimate restart from a
  replayed HELLO. No per-packet wire change (the epoch is an optional HELLO
  field); pre-H3 peers are unaffected. Rejections are counted as
  `replayedPackets`. Cross-epoch replay (~1e-6) and the post-server-restart race
  remain documented residuals — see `docs/security.md`.
- **Keys:** URL-safe base64 (`base64url`) secret keys are now accepted.

### Reliability

- Reliable server now has a full `stop()` teardown that resets every per-session
  sequence tracker (fixes a NAK-timer/memory leak across restarts).
- Bonding: a minimum dwell on the primary before _soft_ (degradation-driven)
  failover prevents flapping; hard link-down still fails over immediately.
- Client UDP socket recovery retries with exponential backoff instead of giving
  up permanently after a single failure.
- Source-snapshot chunking is O(n) instead of O(n²) on the reconnect path.
- CLI warns when a management token would be sent in cleartext over `http://`.

### Tooling

- CI now enforces the configured Jest coverage threshold; the networked
  `npm audit` check moved out of the blocking unit-test gate into its own job.
- React error boundary around the app and federated config panel; production
  source maps are no longer published; Dependabot now covers GitHub Actions.

## [2.9.0] - 2026-05-29

### Added — Outbound bandwidth optimizations (v2/v3)

Six new opt-in connection fields reduce outbound UDP bandwidth on v2/v3
connections. All are backward-compatible — when unset, behaviour is unchanged.
See the connection schema for field definitions, defaults, and valid ranges.

- **`pathFilter`** — Drop unwanted paths before any other processing
- **`pathThrottle`** — Per-path rate limit and deadband filter
- **`pathPrecision`** — Per-path numeric rounding (lossy)
- **`useValueDedup`** — Skip values unchanged since the last sent packet (peer-matching required)
- **`useCompactDeltas`** — Positional msgpack encoding; eliminates repeated field-name overhead (requires `useMsgpack: true`; peer-matching required)
- **`brotliQuality`** — Tune Brotli compression effort (0–11)

Compounding effects on a high-rate vessel feed (50 paths × 10 Hz): ~30–40%
wire-byte reduction when all six are configured appropriately.

### Notes

- Node.js's zlib does not expose `BROTLI_PARAM_DICTIONARY`, so a shared static Brotli dictionary is not used; per-packet Brotli compression applies only.
- `$source` is attached to the update, not per value, in the Signal K data model.

## [2.8.0] - 2026-05-21

### Fixed

- **Duplicate outbound deltas in proxy chains** (`pipeline.ts`,
  `pipeline-v2-client.ts`, `pipeline-v2-server.ts`, `instance.ts`): When
  edge-link instances were chained (boat → relay → shore), a delta could
  fan out twice because both the live processDelta path and the cache
  replay path emitted the same value. Outbound dedupe now keys on
  `(context, path, $source, timestamp, value-hash)` and drops repeats
  before they hit the UDP send queue.
- **Synchronous cache replay during `subscribe()`** (`pipeline.ts`):
  signalk-server's subscriptionmanager flushes its current cache
  synchronously inside `subscribe()`, which raced with our own snapshot
  replay and produced doubled deltas for every cached path on plugin
  start. The synchronous flush is now suppressed so only our deterministic
  replay path runs.
- **Doubled `processDelta` delivery after restart** (`pipeline.ts`,
  `instance.ts`): Two independent races could each rebind the
  `processDelta` listener twice — once during start/stop overlap, once
  when the flow-diagnostic timer started before the listener was
  attached. Both are now ordered so a failed start cannot leak a timer
  or a second listener.
- **`isServerMode()` startup-ordering bug** (`instance.ts`): The helper
  read from runtime state that was not yet populated when
  signalk-server started the plugin before its own server bind
  completed. It now derives directly from the plugin options so
  server/client mode is correct from the first delta.
- **Boat-side `$source` lost across hops** (`pipeline.ts`,
  `pipeline-v2-server.ts`): Multi-hop chains were rewriting `$source` on
  each hop, hiding the original device. The original boat-side `$source`
  is now preserved verbatim end-to-end.
- **Edge-link-injected values leaked into outbound snapshots**
  (`pipeline-v2-server.ts`): Values the plugin itself wrote back into
  signalk-server (e.g. RTT, link state) were being re-sent in the next
  full snapshot, creating a feedback loop. Those paths are now excluded
  from the outbound snapshot.
- **`FULL_STATUS_REQUEST` not cascading across multi-hop chains**
  (`pipeline-v2-server.ts`, `pipeline-v2-client.ts`): A server restart
  in the middle of a chain only requested a snapshot from its immediate
  upstream peer; downstream peers stayed stale. The request now cascades
  end-to-end and the drain runs again after each hop's snapshot
  arrives.
- **Source attribution + timestamps lost during snapshot replay**
  (`pipeline-v2-server.ts`): FullStatus replay was synthesizing a fresh
  timestamp and a generic `$source`, which broke downstream consumers
  relying on the original metadata. Both are now preserved.
- **Spurious v1-field rejection in HTTP route handlers** (`routes/connections.ts`):
  The connection POST/PUT handlers were validating raw request bodies before
  sanitization, so when the webapp re-submitted a config that still carried
  v1-only fields (`testAddress`, `testPort`, `pingIntervalTime`) on a v2/v3
  connection — the very rejection rule added in 2.5.1 — the request failed
  even though those fields would have been stripped by the sanitizer a step
  later. The route handlers now sanitize before validate, so v1-only fields
  on a v2/v3 body are silently dropped on the HTTP path. The 2.5.1 rejection
  rule in `validateConnectionConfig` is unchanged; it still fires for any
  caller that validates without sanitizing first.

### Security

- **Peer-supplied data hardening** (`pipeline-v2-server.ts`, `packet.ts`,
  `crypto.ts`, schema): Tightened bounds on every field a peer can
  influence — snapshot chunk count, METADATA path lists, source
  registry size, dedupe LRU cap — to prevent a hostile or
  malfunctioning peer from inflating local memory. All limits are
  configurable but default to safe values.
- **v2 CRC-only control frames flagged** (`packet.ts`, schema): v2
  control frames are still CRC-protected rather than HMAC-protected
  (v3 fixed this). The schema now surfaces a deprecation warning when
  a connection is configured for v2, and `parseHeader()` records the
  weaker auth posture in metrics so operators can see the exposure.

### Added

- **CI gate on every PR + push** (`.github/workflows/`): A new workflow
  runs `lint`, `check:ts`, webapp typecheck, `build`, and `test` on
  every PR and on direct pushes. Release-doc drift continues to be
  checked by `check:release-docs` inside the publish workflow.
- **Chunked snapshot replay** (`pipeline-v2-server.ts`): Snapshot
  replay now chunks large state trees so a fresh subscribe on a busy
  boat does not block the event loop or exceed UDP MTU.
- **Per-path `processDelta` counter (opt-in)** (`instance.ts`): When
  `SIGNALK_EDGE_LINK_PROCESS_DELTA_TRACE` is set, the plugin records
  per-path call counts to make hop-inflation issues observable
  without leaving the diagnostic on in production builds.

### Changed

- **Cheaper outbound dedupe** (`pipeline.ts`): The dedupe LRU now uses
  a fixed-size ring + content hash instead of a growing Map keyed on
  full delta JSON. Steady-state memory is bounded and dedupe lookup
  is O(1).

## [2.6.0] - 2026-05-11

### Added

- **Full-values snapshot request on server restart** (`packet.ts`,
  `pipeline-v2-client.ts`, `pipeline-v2-server.ts`): When a v2/v3
  server restarts mid-session, it now emits a `FULL_STATUS_REQUEST`
  control frame and the client responds with a snapshot of every
  currently-known path. This eliminates the "ghost values" window where
  a restarted server reported stale or missing data until each path
  happened to update again.
- **State replay on subscribe and recovery** (`pipeline.ts`): The
  pipeline now replays the current Signal K tree state at subscribe
  time and after socket recovery, so receivers see a consistent
  starting point without waiting for the next live update.

## [2.5.1] - 2026-05-10

### Fixed

- **Lost startup deltas while subscription is pending** (`pipeline.ts`):
  Signal K deltas that arrived between plugin start and the
  subscriptionmanager finishing its first subscribe were being
  silently dropped. They are now buffered and dispatched once the
  subscription is active.
- **Stale `connections` key in flat-config sync** (`config-io.ts`): The
  legacy flat-config `_currentOptions` sync path retained a stale
  `connections` key when a connection was deleted, causing the deleted
  connection to resurrect on next reload.
- **`testAddress` / `testPort` / `pingIntervalTime` accepted on v2/v3
  clients** (`schema`, `routes.ts`): These v1-only fields are now
  rejected on v2/v3 clients with a clear validation error instead of
  silently being ignored.
- **Connections not sanitized before validation at startup**
  (`instance.ts`): A startup config with leftover v1 fields on a v2
  connection failed validation; sanitization now runs first so the
  config loads cleanly.
- **Persistence fallback + stale-version regex** (`config-io.ts`,
  `scripts/check-release-truth.js`): The release-truth check missed
  prerelease suffixes (`-rc.1`, `-beta.0`) and the persistence
  fallback path could write a corrupted file on disk-full conditions.
- **Redacted secret restoration hardening** (`config-io.ts`): When a
  redacted secret round-tripped through the UI, edge cases could
  restore the wrong original value. The restore path now requires
  byte-exact placeholder matching.

### Added

- **Phase 4 + Phase 5 documentation** (`.planning/`, `docs/`): Schema
  parity, webapp type-safety, configuration parity, and the future
  security roadmap are now captured in versioned planning docs and
  linked from `docs/README.md`.
- **Webapp `noImplicitAny`** (`tsconfig.webapp.json`,
  `src/webapp/`): The webapp build now enforces `noImplicitAny`;
  configuration-form change handlers and the configuration panel are
  fully typed.
- **UDP metadata port schema + route + tests** (`schema`, `routes.ts`,
  `__tests__/`): The previously implicit `udpMetaPort` option is now
  schema-validated, exposed via the management routes, and covered by
  parity tests.

## [2.5.0] - 2026-04-28

### Added

- **Source replication over UDP** (`source-registry.ts`,
  `source-replication.ts`, `pipeline-v2-client.ts`,
  `pipeline-v2-server.ts`, `packet.ts`): Client-side `$source`
  identities are now replicated to the server so the receiver sees the
  same provenance (`vessels.self.navigation.position` from
  `gps.0`, `ais.1`, etc.) as the sender, instead of every value
  collapsing into `edge-link`. Snapshot at startup, live diffs after,
  with a debounced registry-size log and a deterministic identity
  hash so re-registrations do not cause spurious updates.
- **Metadata contract alignment**: Source-replication metadata uses an
  empty object (`{}`) for "no metadata" instead of `null`, matching the
  metadata streaming contract from 2.3.0.

### Fixed

- **Source-replication merge timing + no-op hash + API exposure**
  (`source-registry.ts`): A racy merge could overwrite a freshly
  registered source with stale data; the no-op detector now uses a
  content hash so identical re-registrations are skipped; the
  registry API is exposed for tests and the receiver side.
- **Missing source metadata updates** (`pipeline-v2-server.ts`):
  Regression test added — a metadata-only update on an
  already-known source was being dropped.

### Security

- **Harden redacted secret restoration** (`config-io.ts`): Round-tripped
  secrets that did not match the exact redaction placeholder are now
  rejected rather than silently passed through.

## [2.4.1] - 2026-04-27

### Fixed

- **Null/empty placeholder metadata fields** (`metadata.ts`): A
  Signal K source emitting `meta: { units: null, description: "" }`
  was being treated as a metadata change on every delta, causing
  unnecessary METADATA packets. Null and empty placeholders are now
  preserved as explicit clears (renamed sanitizer) but no longer
  trigger spurious diff packets.

## [2.4.0] - 2026-04-25

### Fixed

- **RTT path always forwarded under `skipOwnData`** (`pipeline.ts`):
  When `skipOwnData` was enabled to suppress echoing local writes back
  upstream, it was also suppressing the plugin's own RTT measurement
  path. RTT now always forwards regardless of `skipOwnData`.
- **Plugin selection bug** (`instance.ts`): A config with multiple
  connections could pick the wrong pipeline implementation when the
  first connection was v1 and later ones were v2/v3.

## [2.3.0] - 2026-04-24

### Added

- **Optional metadata streaming** (`metadata.ts`, `packet.ts`, `pipeline.ts`,
  `pipeline-v2-client.ts`, `pipeline-v2-server.ts`, `instance.ts`, schema):
  Signal K path metadata (units, descriptions, zones, display names, ...) can
  now be forwarded to the remote receiver alongside deltas by adding a `meta`
  block to `subscription.json`. Default off, so existing deployments are
  unchanged.
  - Two new packet types: `METADATA` (0x06) on v2/v3 and `META_REQUEST` (0x07)
    so a receiver can demand a fresh snapshot on startup without waiting for
    the next periodic resend.
  - v1 clients transmit meta on a separate `udpMetaPort` with an `"SKM1"`
    magic prefix inside the encrypted payload; existing v1 receivers that
    have not been upgraded ignore the packets.
  - Full snapshot at startup and on socket recovery; live meta changes
    pulled from `updates[].meta[]` and coalesced into a debounced diff
    packet; periodic full resend (default 300 s, configurable 30–86400 s).
  - Diffs computed against a sha1 cache so unchanged meta is never resent;
    `includePathsMatching` regex and `maxPathsPerPacket` chunking for
    bandwidth control.
  - Web UI: new fieldset in the subscription card exposes the meta toggle,
    interval, regex, and packet-size controls.
  - Receiver side: `pipeline-v2-server.ts` decodes METADATA packets and
    re-emits each entry as a Signal K delta with `updates[].meta[]` so the
    local Signal K server picks it up via `app.handleMessage`.

## [2.2.0] - 2026-04-17

### Breaking

- **`parseHeader({ allowUnauthenticatedControl })` removed** (`packet.ts`):
  The option was never used in production code paths and allowed v3 control
  frames to bypass HMAC verification. V3 control packets are now always
  HMAC-verified.

### Added

- **Opt-in ASCII-key stretching with `stretchAsciiKey`** (`crypto.ts`,
  `packet.ts`, `bonding.ts`, `pipeline-v2-*.ts`, schema): A new per-connection
  boolean option `stretchAsciiKey` (default `false`) routes 32-character
  ASCII keys through PBKDF2-SHA256 (600,000 iterations, salt
  `signalk-edge-link-v1`) before they are used as the AES-256-GCM / HMAC key.
  Hex (64-char) and base64 (44-char) keys are unaffected. The derivation is
  deterministic and cached per-process. **Both peers must use the same
  setting** — enabling it on one end and not the other will fail AES-GCM
  authentication on every packet. Treat the flag as part of the key. Default
  is `false` for backwards compatibility; existing deployments are unchanged.

### Security

- **Protocol version pinning** (`pipeline-v2-server.ts`): A v3-configured
  server now rejects any packet whose header advertises a different protocol
  version; a v2-configured server likewise rejects v3 packets. This closes a
  downgrade surface where a MITM could inject forged v2 control frames
  (ACK/NAK/HEARTBEAT/HELLO) — which carry no HMAC tag — at a server that had
  negotiated v3.
- **PBKDF2 stretching available for ASCII keys** (see Added above): when
  enabled, lifts the effective entropy of a 32-char human-typeable ASCII key
  from ~208 bits to the full 256-bit AES strength and makes offline brute-
  force attacks on leaked passphrases significantly more expensive.

### Tests

- New `__tests__/config-watcher.test.js` cases covering the hash-dedupe fast
  path, `readFallback` branch, `state.stopped` guards, watcher-handle
  lifecycle, legacy-file migration, and persistent-storage initialization.
- New `receivePacket – protocol version pin` regression tests in
  `__tests__/pipeline-v2-server.test.js`.
- New `normalizeKey ASCII path` and `encryptBinary / decryptBinary
stretchAsciiKey round-trip` regression tests in `__tests__/crypto.test.js`
  covering the default raw-bytes path, the opt-in PBKDF2 path, and the
  mismatched-flag failure mode.

### Documentation

- `docs/code-quality-report.md` summarises the repository's quality model,
  headline signals (coverage, typing, lint), and open improvement
  opportunities.

---

## [2.1.1]

### Fixed

- **RTT measurement accuracy** (`pipeline-v2-client.ts`): Improved RTT
  measurement with Karn's algorithm — retransmitted packets are now excluded
  from RTT samples to prevent inflated estimates. Added smoothed RTO
  calculation for more stable timeout behaviour on lossy links (PR #106).
- **Stale RTT in congestion control** (`pipeline-v2-client.ts`): Prevented
  stale RTT values from being fed to the congestion control EMA, which could
  cause unnecessary delta timer increases after idle periods (PR #106).
- **Bonding link validation** (`connection-config.ts`): Added validation that
  bonding primary and backup links use different address:port combinations,
  preventing misconfiguration where the same link is used for both.
- **Stop-race in delta flush** (`instance.ts`): Added `state.stopped` guard
  in the `flushDeltaBatch` finally block to prevent scheduling an extra flush
  via `setImmediate` after `stop()` is called.

### Removed

- **Dead `networkSimulator` code** (`types.ts`, `instance.ts`,
  `routes/monitoring.ts`): Removed the `networkSimulator` field from
  `InstanceState` and all references — it was declared but never instantiated.
  The `/monitoring/simulation` endpoint is preserved for API compatibility and
  returns `{ enabled: false }`.

### Tests

- Added `connection-config.test.js` with unit tests for bonding primary/backup
  validation and basic connection config validation.

---

## [2.1.0]

### Highlights

Reliability and UI modernisation release. Fixes an oversized-packet bug in the
sender pipeline, rewrites the plugin configuration panel for broader React
compatibility, and adds comprehensive failover/recovery test coverage.

### Changed

- **PluginConfigurationPanel rewrite**: Rewrote the RJSF-based configuration
  panel for React 19 compatibility; also compatible with React 16. Replaced
  `@signalk/server-admin-ui-dependencies` with standalone `@rjsf/core`,
  `@rjsf/utils`, and `@rjsf/validator-ajv8` (PR #101).
- **React 16 dev dependency**: Development and testing now use React 16 to
  match the Signal K reference plugin environment (PR #101).

### Fixed

- **Oversized UDP packets** (`instance.ts`, `pipeline-v2-server.ts`,
  `pipeline.ts`): The sender now caps each flush batch at
  `state.maxDeltasPerBatch`, and the receiver enforces `MAX_DELTAS_PER_PACKET`
  (500) on inbound packets, truncating and logging excess deltas. This prevents
  MTU-exceeding packets that could be silently dropped by the network (PR #103).

### Tests

- Added 31 component tests for `PluginConfigurationPanel` covering CRUD, mode
  switching, validation, save/load, and error states (PR #101).
- Added comprehensive failover-recovery lifecycle tests for `BondingManager`,
  including 15 additional gap-coverage tests for edge cases (PR #104).
- Added flush batch cap, drain loop, and buffer overflow tests for the sender
  pipeline (PR #103).

---

## [2.0.0]

### Highlights

First stable release of the v2 series. This release promotes the 2.0.0-beta
series (twelve beta iterations) to stable and closes all known reliability,
type-safety, and documentation gaps identified during the pre-release audit.

### Added

- **Protocol v3**: Control-plane authentication with HMAC-SHA256 over the hello
  handshake, preventing unauthenticated nodes from injecting control packets.
- **Connection bonding**: Primary/backup link management with automatic failover,
  health scoring, and configurable RTT/loss thresholds (`src/bonding.ts`).
- **AIMD congestion control**: Additive-increase / multiplicative-decrease delta
  timer adjustment with RTT feedback loop (`src/congestion.ts`).
- **Recovery burst**: Automatic retransmission burst when ACK silence exceeds
  `recoveryAckGapMs` (default 4 s), recovering from extended network outages
  without waiting for explicit NAKs.
- **Comprehensive observability**: Prometheus metrics endpoint, per-path
  statistics, packet-loss heatmaps, alert thresholds, and packet capture
  (`src/monitoring.ts`, `src/packet-capture.ts`).
- **Path dictionary**: Dictionary-based path compression for up to 40 % payload
  reduction on typical Signal K delta streams (`src/pathDictionary.ts`).
- **Smart batching**: Adaptive delta coalescing that learns average delta size
  and maximises UDP frame utilisation without exceeding `MAX_SAFE_UDP_PAYLOAD`.
- **Management REST API**: Token-authenticated endpoints for instance CRUD,
  live metrics, monitoring alerts, and connection health.
- **Brotli + MessagePack**: Optional binary encoding alongside existing zlib
  compression; negotiated per-packet via packet flags.
- **Socket recovery**: Automatic UDP socket recreation on error, with per-worker
  restart and subscription handover to keep data flowing during recovery.
- **Retransmit deduplication**: `getOldestSequences(limit, minRetransmitAge)`
  filter prevents the recovery burst and a concurrent NAK handler from
  double-sending the same sequence within one burst interval.

### Changed

- **Default protocol**: New connections default to v2 (reliable ACK/NAK). v1
  remains available for legacy interop via `protocolVersion: 1`.
- **Configuration schema**: `connections` is now an array of objects; the old
  single-connection flat schema is auto-migrated on first load.
- **Sequence numbers**: 32-bit unsigned with correct wraparound arithmetic
  throughout (serial-space comparisons replace naive subtraction).
- **Error handling**: All `catch` clauses now type `err: unknown` and narrow via
  `instanceof Error`; `as any` casts reduced from ~340 to zero in hot paths.
- **Key validation**: `validateSecretKey` rejects malformed base64 inputs with
  an explicit error instead of silently falling through to the ASCII key path.
- **Rate limiting**: Management API routes enforce per-IP request limits to
  prevent log-flooding and resource exhaustion from misbehaving clients.

### Fixed

- **Timer leak** (`instance.ts`): `clearInterval(state.helloMessageSender)` is
  now called unconditionally before creating a replacement interval, preventing
  timer accumulation if `start()` is ever called more than once on an instance.
- **Telemetry flag** (`pipeline-v2-client.ts`): `telemetrySendInFlight` is now
  reset inside a `try/catch` that also covers the `sendDelta()` call, so a
  synchronous throw can never leave the flag permanently `true`.
- **Socket recovery race** (`instance.ts`): `socketRecoveryInProgress` is set
  atomically at the start of the error handler; `state.stopped` is checked
  inside the recovery `setTimeout` callback before recreating the socket.
- **recoveryDrainTimer teardown** (`pipeline-v2-client.ts`): Timer is cleared
  in `stopMetricsPublishing()` before any other state is torn down, ensuring
  `_runRecoveryBurst()` cannot fire against partially cleaned-up state.
- **Subscription leak** (`instance.ts`): Old unsubscribe handlers are preserved
  in a local variable during re-subscription; they are released only after the
  new subscription is confirmed, and restored on failure so `stop()` can always
  clean up.
- **NaN/Infinity in congestion control**: `_calculatePacketLoss()` result is
  clamped to `[0, 1]` before being passed to `congestionControl.updateMetrics()`.
- **Webpack vulnerability**: Upgraded `copy-webpack-plugin` and
  `jest-environment-jsdom` to resolve two high-severity CVEs (PR #95).
- **API warning noise**: Removed misleading management-API token warning that
  fired even when authentication was correctly configured (PR #94).

### Security

- Protocol v3 hello authentication prevents unauthenticated control packets.
- AES-256-GCM with a 12-byte random IV per packet; no IV reuse across sessions.
- Timing-safe comparison for HMAC verification tags.
- Base64 key decoding validates decoded length and throws on mismatch rather
  than silently using a truncated key.
- Management API enforces token authentication and per-route rate limiting.
