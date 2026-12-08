---
last_mapped_commit: de6aa24a9154d5f95cf9918433aa360df0be6cf4
mapped_at: 2026-07-26
scope: full repo
---

# Codebase Concerns

## Tech Debt

**Lifecycle orchestration in `src/app/connection.ts` and `src/app/connection/`:**

- Issue: plugin-instance lifecycle, sockets, timers, config watchers, Signal K subscriptions, metadata/source snapshot dispatch, and pipeline startup/teardown are coordinated by `src/app/connection.ts` and its helpers in `src/app/connection/` (`start-client.ts`, `start-server.ts`, `lifecycle-ops.ts`, `socket-recovery.ts`, …), which share one mutable instance context.
- Why: The module is the natural point where Signal K app state, connection options, and runtime resources meet.
- Impact: Changes to one feature can accidentally affect stop/start ordering, cleanup, or recovery behavior for unrelated features.
- Fix approach: Extract focused lifecycle helpers only when changing that area, and keep regression tests around socket recovery, timer cleanup, and watcher cleanup.

**Reliable transport complexity in `src/transport/pipeline/reliable-client{,/*}.ts` and `src/transport/pipeline/reliable-server{,/*}.ts`:**

- Issue: Reliability, retransmission, telemetry, metadata/source snapshots, fleet sharing, congestion, and bonding behavior interact across the pipeline modules and their per-concern helpers, which share one pipeline context per side.
- Why: v2/v3 behavior evolved from an initially simpler UDP pipeline.
- Impact: Packet-order, stale session, and reconnect edge cases are easy to miss without targeted tests.
- Fix approach: Prefer small helper extraction plus tests in `__tests__/v2/` and `__tests__/integration/` when touching these modules.

**Documentation drift between docs and source layout:**

- Issue: Architecture docs and per-release version markers describe module paths and versions that source refactors can move out from under them.
- Why: Docs and code change in separate passes.
- Impact: Contributors search for files that no longer exist, or doubt whether endpoint docs match the installed package.
- Fix approach: `scripts/check-release-truth.js` (`npm run check:release-docs`) gates the known drift cases; extend it when a new class of drift appears rather than relying on review to catch it.

## Known Bugs

_Runtime defects are tracked as issues and fixed in the commit that finds them; this file records enduring risk, not defect status._

## Security Considerations

**DATA replay protection depends on the HELLO handshake:**

- Risk: Anti-replay enforcement arms only once a peer completes an epoch handshake. A peer that never handshakes is not strictly enforced (retained for pre-H3 compatibility).
- Current mitigation: HELLO is retried with exponential backoff until a control packet confirms it; DATA arriving on an unhandshaked source port of an already-handshaked address fails closed, so rotating the source port cannot bypass the window.
- Residual: an attacker able to spoof a source IP that has never been seen by this server lands in the unenforced path. Closed by `epochBoundAuth` (4.0.0), which binds the connection epoch into the packet auth tag so a captured packet only authenticates inside the epoch it was sent in. It is **opt-in and off by default** — both peers must enable it and both must run 4.0.0+ — so the residual still applies to any deployment that has not turned it on.

**Management API can remain open by default for backward compatibility:**

- Risk: If no `managementApiToken` is configured and `requireManagementApiToken` is not enabled, management routes allow access.
- Current mitigation: `requireManagementApiToken` and `SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN` can force fail-closed behavior; docs recommend configuring a token and trusted network controls.
- Recommendations: Treat token configuration as mandatory in production deployments and keep auth coverage tests in `__tests__/routes.auth-guard.test.js` and `__tests__/routes.rate-limit.test.js` updated.

**Shared-secret transport has no forward secrecy:**

- Risk: Compromise of a long-lived `secretKey` allows decryption of captured traffic encrypted with that key.
- Current mitigation: AES-256-GCM with random IVs and operational key-rotation guidance in `docs/security.md`.
- Recommendations: Rotate keys regularly and document any future online rotation or key agreement design before implementation.

**Compression-before-encryption leaks packet-size information:**

- Risk: Brotli before AES-GCM can leak limited information through ciphertext size differences.
- Current mitigation: The documented risk is considered low for maritime telemetry, and payload contents remain authenticated/encrypted.
- Recommendations: Be cautious before transmitting sensitive non-telemetry payloads over the same channel.

**Browser token handling requires operator care:**

- Risk: Management tokens stored in `localStorage` can be exposed by browser-side compromise; query tokens can leak through history/logs if explicitly enabled. The web UI writes the token to `localStorage` itself: from the token form shown after a 401/403 and when a new `managementApiToken` is saved in the configuration panel (`src/webapp/utils/authToken.ts`, `src/webapp/components/TokenPrompt.tsx`).
- Current mitigation: `src/webapp/utils/apiFetch.ts` disables query-token use by default and supports injected runtime token configuration; the UI offers "Forget stored token" to remove the stored copy.
- Recommendations: Prefer `window.__EDGE_LINK_AUTH__.token` injection or trusted network access for production UI usage.

## Performance Bottlenecks

**Ordering cost on the retransmit-queue oldest-N path:**

- Problem: `getOldestSequences()` in `src/transport/reliability/retransmit-queue.ts` sorts the eligible entries on every recovery-burst tick.
- Why it cannot be free: ordering by true send time rather than Map insertion order is required for correctness — concurrent sends and UDP retries reorder insertion relative to send time.
- Evidence: the sort runs at the burst-tick cadence (a few times per second), not per outbound packet, and is bounded by `maxSize`.
- Improvement path: benchmark before changing anything here; any auxiliary index must stay in sync with add, acknowledge, and eviction, which carries real correctness risk in the retransmit path.

**Brotli, MessagePack, path dictionary, and reliable transport overhead tradeoffs:**

- Problem: Protocol v2/v3 and optional compression/encoding features improve WAN behavior but can increase CPU and memory load on constrained devices.
- Evidence: Operator guidance exists in `docs/performance-tuning.md` and benchmark reports under `docs/performance/`.
- Improvement path: Run relevant benchmark scripts under `__tests__/benchmarks/` when changing packet size, batching, compression, or retransmit behavior.

## Fragile Areas

**Timer and socket cleanup:**

- Why fragile: `src/app/connection.ts` and `src/app/connection/`, the reliable pipelines (`src/transport/pipeline/reliable-client{,/*}.ts`, `src/transport/pipeline/reliable-server{,/*}.ts`), `src/transport/bonding.ts`, and `src/transport/reliability/sequence.ts` create timers, intervals, sockets, and listener callbacks.
- Common failures: Leaked timers after stop, duplicate socket listeners after recovery, stale pipeline workers, or cleanup order regressions.
- Safe modification: Pair every new timer/listener/resource with explicit cleanup and add tests around stop/restart/recovery.
- Test coverage: `__tests__/app/socket-recovery.test.js` covers client socket recovery and `__tests__/app/server-socket-recovery.test.js` covers server-mode re-bind (backoff, listening-gated success, fatal-code handling, shutdown guards).

**Shared schema and validation parity:**

- Why fragile: Connection fields must align across `src/shared/connection-schema.ts`, `src/connection-config.ts`, `src/foundation/types/`, webapp form behavior, route validation, docs, and samples.
- Common failures: UI accepts a field the backend rejects, backend stores a field the UI drops, or docs show stale ranges/defaults.
- Safe modification: Update schema, validation, types, docs, samples, and tests in the same change.
- Test coverage: `__tests__/connection-config.test.js`, `__tests__/schema-compat.test.js`, `__tests__/PluginConfigurationPanel.test.js`, and route config tests are the important guardrails.

**Generated artifact drift:**

- Why fragile: `lib/` and `public/` are ignored build outputs but are the package payload.
- Common failures: Publishing stale built output after source changes if `npm run build` is skipped.
- Safe modification: Always run `npm run build` before packaging or publishing.
- Test coverage: `.github/workflows/publish-packages.yml` runs lint, type checks, build, and tests before packing, and the `prepublishOnly` script runs `npm run verify:ci-local` before `npm publish`.

## Scaling Limits

**In-memory client session tracking:**

- Current capacity: Server pipeline limits client sessions globally (`MAX_CLIENT_SESSIONS`, enforced in `src/transport/pipeline/reliable-server/sessions.ts`) and per source IP (`MAX_SESSIONS_PER_IP` in `src/transport/pipeline/reliable-server/context.ts`).
- Limit: Both caps guard resource growth but also define maximum simultaneous remote session behavior.
- Symptoms at limit: Session eviction, rejected new sessions, and debug/error logs.
- Scaling path: Adjust constants carefully with DoS and memory tests if higher fan-in is needed.

**API rate limiting is process-local:**

- Current capacity: In-memory map in `src/routes.ts` tracks per-client request counts.
- Limit: It is not shared across clustered processes or multiple Signal K nodes.
- Symptoms at limit: 429 responses per local process; distributed deployments need external controls.
- Scaling path: Use reverse-proxy rate limits for production deployments that need global enforcement.

## Dependencies at Risk

**Node runtime floor vs modern dependencies:**

- Risk: the Node floor is `engines.node` in `package.json`, and the versions CI tests and publishes on are set in `.github/workflows/`. Some dependencies may evolve with higher runtime expectations over time.
- Impact: Servers below the `engines.node` floor must upgrade Node before installing this version.
- Migration plan: Keep dependency updates tested on the declared minimum or raise `engines.node` deliberately with release notes.

## Missing Critical Features

**Online key rotation / key agreement:**

- Problem: `docs/security.md` states that changing `secretKey` requires coordinated restart and there is no online key rotation.
- Current workaround: Operators manually update both peers and restart during a maintenance window.
- Blocks: Seamless rotation and short-lived session keys.
- Implementation complexity: High; would need protocol design, compatibility handling, and migration docs.

_No outstanding critical-feature gaps in this area at the time of last mapping pass._

## Test Coverage Gaps

**Lifecycle and pipeline branch coverage:**

- What's not fully covered: branch coverage in `src/app/connection.ts`, `src/transport/pipeline/reliable-client.ts`, `src/transport/pipeline/reliable-server.ts`, and `src/app/config/watcher.ts` remains below the rest of the tree.
- Risk: Regressions in rare error/recovery paths can escape broad tests.
- Priority: High for protocol/lifecycle changes.
- Difficulty to test: Requires carefully controlled sockets, timers, filesystem watcher behavior, and packet-loss scenarios.

---

_Update as risks are fixed, new edge cases are discovered, or docs drift is corrected._
