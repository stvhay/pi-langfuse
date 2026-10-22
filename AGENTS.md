# AGENTS.md

## Purpose

This repository contains a Pi Coding Agent extension that sends Pi runtime telemetry to Langfuse.
The code is small, event-driven, and stateful. Most changes affect lifecycle ordering, payload shaping,
or session isolation rather than UI behavior.

Use this file as the working guide for code changes in this repo. For user-facing installation and
feature documentation, prefer `README.md` and `README_CN.md`.

## Repository Map

- `index.ts`: extension entrypoint; registers Pi commands and hooks all Pi lifecycle events.
- `src/handlers/agent.ts`: starts and finishes the root Langfuse agent observation and trace IO.
- `src/handlers/system-state.ts`: snapshots transcript-aware prompt/tool state and emits bounded state-change events.
- `src/handlers/cache.ts`: records cache-warming decisions and persisted cache-warm usage.
- `src/handlers/session.ts`: records structured compaction metadata and summary usage.
- `src/handlers/generation.ts`: tracks provider requests, response metadata, TTFT, and generation completion.
- `src/handlers/tool.ts`: tracks tool observations, correlates them by `toolCallId`, and records tool error scores.
- `src/handlers/turn.ts`: creates turn-level span wrappers so generations and tools can nest under a turn.
- `src/state.ts`: session-scoped mutable runtime state built on `AsyncLocalStorage`.
- `src/config.ts`: config loading, first-run setup UI, and config persistence.
- `src/langfuse.ts`: lazy runtime bootstrap, logical-root ownership, and flush/shutdown.
- `src/otlp-delivery.ts`: v4 OTLP transport, byte-bounded serialization, sanitized retries, and cancellation.
- `src/score-delivery.ts`: bounded score arrays, stable identities, acknowledgement validation, and retry policy.
- `src/quality.ts`: evidence-only capture ports and bounded Observations v2 readers.
- `vendor/`: source-maintained OTel 3 SDK, development compatibility projections, and isolated release builder.
- `src/utils.ts`: payload shaping, truncation, extraction helpers, and defensive parsing.
- `src/constants.ts`: payload size and truncation limits.
- `src/types.ts`: shared runtime and observation typings.
- `test/state.test.ts`: verifies per-session state isolation and overlapping async session safety.
- `test/utils.test.ts`: verifies payload shaping limits and circular handling.
- `.agents/skills/langfuse/`: local Langfuse skill docs and references used by agents working in this repo.

## Runtime Model

The extension maps Pi events onto one Langfuse trace tree:

- One user prompt becomes one `pi-agent` trace with a root `agent` observation.
- Low-level Pi runs and automatic retries become `agent-attempt` spans inside that trace.
- Effective prompt/tool state becomes a `system-state` event and is referenced from generations by fingerprint.
- Provider requests become `llm-generation` observations.
- Tool calls become `tool` observations.
- Turns become `span` observations that can parent generations and tool calls.
- Session-level bookkeeping is keyed by Pi session ID, not by global process state.

The main event flow is:

1. `session_start`: ensure config and reset run state for the session.
2. `before_agent_start`: create the root agent observation if missing.
3. `agent_start`: open an attempt span and record effective prompt/tool state.
4. `turn_start`: open a turn span.
5. `before_provider_request`: start a generation linked to the current prompt/tool state.
6. `after_provider_response`: attach provider metadata and early error status.
7. `message_update`: record TTFT and capture the latest assistant output.
8. `message_end`: finalize the active generation and cache-efficiency metadata.
9. `tool_execution_start` / `tool_call`: start a tool observation.
10. `tool_result` / `tool_execution_end`: finalize the matching tool observation.
11. `turn_end`: close the turn and synthesize a fallback generation if Pi skipped normal generation events.
12. `agent_end`: close only the current attempt.
13. `agent_settled`: close the root observation, update trace IO, and send aggregate scores.
14. `session_shutdown`: close dangling observations and flush Langfuse runtime state.

## Working Rules

- Preserve session isolation. `src/state.ts` uses `AsyncLocalStorage` so overlapping handlers do not leak
  counters or active observations across Pi sessions.
- Preserve idempotency around lifecycle hooks. `before_agent_start` and `agent_start`, and similarly
  tool/generation start-end pairs, may both fire; handlers are written to tolerate duplicate entry points.
- Preserve transcript state continuity. Session-level prompt/tool fingerprints and seen transcript entry IDs
  intentionally survive per-run resets so resumed runs report deltas instead of replaying old history.
- Keep tool correlation keyed by `toolCallId`. This is important for concurrent tool execution.
- Maintain defensive payload shaping. Large objects, circular references, deep trees, and JSON-like strings
  are intentionally normalized before being sent to Langfuse.
- Do not bypass `shapePayload()`, `truncate()`, or related helpers when adding new telemetry fields.
- Treat config and credentials as sensitive. Never hardcode keys or commit local config artifacts.
- Prefer minimal metadata additions. Langfuse payloads should stay readable and bounded.

### GitHub CLI authentication in Codex Desktop

- On macOS, `gh` stores OAuth credentials in Keychain. The Codex command sandbox may be unable to read
  Keychain even when the right-side terminal is authenticated.
- A sandboxed `gh auth status` failure that says the token is invalid is not sufficient evidence that the
  credential has expired. Re-run the same read-only check with escalated/sandbox-exempt execution first.
- If the escalated check reports `Logged in ... (keyring)`, treat GitHub CLI authentication as valid and run
  subsequent authenticated `gh` commands with the required escalation.
- Keep credentials in Keychain. Do not switch to insecure storage, copy tokens into repository files, or print
  token values while diagnosing authentication.

## Config Behavior

Config precedence is:

1. `<agentDir>/pi-langfuse/config.json` (`PI_CODING_AGENT_DIR`, otherwise `~/.pi/agent`)
2. `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`
3. `LANGFUSE_BASE_URL` or `LANGFUSE_HOST`
4. Interactive `/langfuse-setup` in Pi UI when config is missing

Relevant implementation details:

- `src/config.ts` loads saved config first, then env vars.
- First-run setup is only attempted once per session via `state.setupAttemptedThisSession`.
- Manual `/langfuse-setup` clears cached config and shuts down the runtime before reconfiguring.
- Absolute-path hashing (`[PATH_HASH:...]`) is governed by `CapturePolicy.capturePaths`
  (`LANGFUSE_CAPTURE_PATHS`). Like `captureSourceMetadata` it is `false` in every preset and is
  excluded from `inferPreset()` in `src/commands.ts`. Callers that hold a policy pass
  `redactOptionsFor(policy)` into `redactValue()`/`redactString()`; `defaultOptions()` in
  `src/redaction.ts` falls back to `state.config?.capturePolicy` and defaults to hashing, so a
  missing policy can never widen disclosure. Secret masking is never affected by this flag.

## Langfuse-Specific Notes

- The runtime is created lazily in `src/langfuse.ts`.
- Target Langfuse >=4.59.0 with Langfuse 6 and the maintained OTel 3 port. No legacy trace/observation
  ingestion or visibility polling: transport acknowledgements, not delayed query visibility, govern retries.
- Scores and sanitized OTLP retries have a hard 3,000,000-byte envelope-inclusive request ceiling.
  `PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES` may lower it. Reject oversized individual entries without
  blocking later entries. Keep retry IDs (and score timestamps) stable; never replay accepted chunks.
- Total retry retention is unlimited by default. `PI_LANGFUSE_MAX_FALLBACK_TOTAL_BYTES` is a historical
  name for an optional OTLP retry-retention ceiling. Suppression must report failure, including concurrent flushes.
- Keep valid generation-input media transient on the primary OTel path; sanitize retry snapshots and other
  fields. Media allocation/PUT/PATCH/body reads/backoff share the owning shutdown signal. Flush ready spans
  independently of stalled media. Shutdown must bound whole-runtime natural exit, not just exporter callbacks.
- Preserve independent `captureToolIoBytes` states, generic private tool errors, canonical cache zero/missing
  semantics, and evidence-only `pi-langfuse/quality` ports. Readers use bounded Observations v2 scans;
  missing/ambiguous roots and truncated scans cannot become invented complete traces or totals.
- Scores use separate bare-array `/api/public/scores` requests with SDK headers. Partial/invalid acknowledgements
  are terminal; `Retry-After` applies during shutdown. Never infer success from an emptied retry queue.
- `setTraceIO()` targets the owning logical root via the v6 observation update API. Reject stale handles after
  runtime replacement; never emit a previous project's observations through a new runtime.

When editing Langfuse integration code, be careful with:

- flush and shutdown ordering
- acknowledgement parsing, retry retention, and shared media cancellation
- observation parent/child nesting
- score attribution to trace vs observation IDs

## Change Guidance

### When editing lifecycle code

- Read `index.ts` and the affected handler together before making changes.
- Keep event-order fallbacks intact (for example, synthesized generations). They are not legacy REST fallback.
- If adding a new event hook, make sure it behaves correctly for multi-session execution.

### When editing payload extraction

- Add logic in `src/utils.ts` first, then consume it from handlers.
- Favor tolerant extraction over strict schema assumptions because Pi/provider event payloads vary.
- Keep truncation limits centralized in `src/constants.ts`.

### When editing scores or metadata

- Update both the computation path and any documentation that describes the score names.
- Keep trace-level scores in `finishAgentRun()` and tool-level error scores in `finishToolObservation()`
  unless there is a clear reason to move them.

### When editing tests

- Keep tests focused on behavior that is easy to regress: session isolation, payload shaping, event-order safety,
  and truncation behavior.
- Avoid broad snapshot-style tests for Langfuse payloads unless a specific regression justifies them.

## Validation

Use npm 12.2.1 and the development Node range documented in `DEVELOPMENT.md`. Install with
`npm ci --ignore-scripts`; preparation is explicit, never an install hook. Checks use actual installed
SDK declarations, integrity-checked compatibility projections, and rebuilt shipped Pi bundles:

```bash
npm run typecheck
npm test
```

Tests are hermetic and use localhost collectors. Verify packaged ESM/CJS/types and actual isolated
production installs, not only source imports or symlinked dependencies. See `DEVELOPMENT.md`.

Only with separate authorization for a named non-production Langfuse project, run Pi and confirm that:

- a trace is created for each prompt
- the root agent observation contains prompt input and final output
- generations and tool observations are nested correctly
- tool errors are marked as `ERROR`
- aggregate scores are attached to the trace

## Common Pitfalls

- Breaking session scoping by storing new mutable state outside `src/state.ts`.
- Ending observations twice or forgetting to mark them as ended.
- Losing fallback generation coverage when no normal provider lifecycle completes.
- Adding large raw payloads directly to metadata or output fields.
- Treating local transport acceptance as proof of backend persistence or historical completeness.
- Loading shared npm dependencies instead of the verified isolated release in managed delivery.
- Documenting behavior in `AGENTS.md` or `README.md` that no longer matches the actual handlers.

## Useful References

- `README.md`: package usage, installation, configuration, and trace model.
- `DEVELOPMENT.md`: maintained build, toolchain, and offline validation.
- `.agents/skills/langfuse/SKILL.md`: local Langfuse skill entry.
- `.agents/skills/langfuse/references/`: Langfuse CLI, instrumentation, migration, and troubleshooting notes.
