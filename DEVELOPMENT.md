# Development Guide

[**English**](./DEVELOPMENT.md) | [**简体中文**](./DEVELOPMENT_CN.md)

This document is for contributors and maintainers. For installation and day-to-day usage in Pi, start with [README.md](./README.md).

## Local Setup

The maintained build uses **npm 12.2.1** and Node **^22.22.2 || ^24.15.0 || >=26**
for development tools. Runtime requirements remain in `package.json`; the Pi host
may impose a stricter minimum. Use the exact toolchain, not an unrelated PATH npm.

```bash
npm ci --ignore-scripts
npm run prepare:dev
```

Keep `package-lock.json` as the consumer lock. The independently built SDK port
has its own lock under `vendor/langfuse-otel/`; do not introduce another package manager.
Preparation applies hash-checked development-only compatibility projections and
rebuilds the shipped Pi CLI/SDK/RPC/browser bundles from that installed graph.
These ports do not alter global Pi or enter the production release. There is no
install hook. Do not regenerate provenance from an already-patched installation.

Source loading is for an explicitly selected development agent directory, not
managed pi-setup delivery. `pi install /absolute/path/to/pi-langfuse` registers a
local package in place and changes that agent's settings; do not run it against
live config without authorization.

## Development Workflow

Recommended checks while working on the extension:

```bash
npm run typecheck
npm test
```

`npm test` uses an isolated HOME and a credential/telemetry-excluding environment.
Contracts exercise real declarations, ESM/CJS packages, Pi providers and resource
loading, localhost OTLP/scores/media, and natural child-process shutdown. They do
not use a live Langfuse project or run inference models.

Manual backend validation requires separate authorization for a named
non-production project. With that authorization, run a test prompt and verify that:

1. A trace is created for each prompt.
2. The root `agent` observation contains the prompt input and final output.
3. `generation` and `tool` observations are nested correctly.
4. Tool failures are marked as `ERROR`.
5. Trace-level scores are attached to the run.

## Source Installation

Use the selected development agent directory and local package registration above.
The published npm 1.7.0 package is not this maintained build.

## Isolated Managed Release

Build a new output directory using the pinned npm CLI:

```bash
node vendor/runtime-release/build.mjs \
  --output /absolute/new/release-bundle \
  --npm-cli /absolute/npm-12.2.1/bin/npm-cli.js
```

The builder rebuilds and integrity-packs the licensed SDK port, compiles the
consumer to ESM, projects the production-only lock, and performs a strict isolated
installation. Its content ID covers source inputs, release files, and actual
dependency bytes. Pi remains an external optional host peer; no private copy of
the Pi SDK or development compatibility tree ships in the release.

The parent pi-setup repository owns installation at
`<DEST>/runtime/pi-langfuse/releases/<content-id>`, verification, wrapper/settings
activation, and recovery. The package entry has `extensions: []`; only the managed
wrapper registers it. Registration and quality imports must verify the same
complete release inventory. No shared npm fallback, in-place patching, or pruning
of old releases/backups is permitted.

The legacy shared npm installation is handled through an explicit, bounded
transition based on its actual state, not an automatic migration framework or
supported-version registry. Establish ownership, preserve unrelated packages and
recovery evidence, and resolve unfamiliar layouts individually. Routine release
preparation does not prune the shared tree. A successful local build is not
publication, deployment approval, or proof of backend persistence.

## Project Structure

```text
pi-langfuse/
├── index.ts                     # Extension entrypoint and event registration
├── src/
│   ├── handlers/
│   │   ├── agent.ts            # Root agent observation and trace I/O
│   │   ├── generation.ts       # Provider request and generation lifecycle
│   │   ├── tool.ts             # Tool observation lifecycle and tool scores
│   │   └── turn.ts             # Turn spans used to parent generations and tools
│   ├── capture-policy.ts       # Privacy capture switches and presets
│   ├── config.ts               # Config loading, setup UI, and persistence
│   ├── constants.ts            # Payload limits and truncation thresholds
│   ├── langfuse.ts             # Runtime ownership and bounded shutdown
│   ├── otlp-delivery.ts        # OTLP v4 transport and sanitized retries
│   ├── score-delivery.ts       # V4 score arrays and acknowledgement handling
│   ├── quality.ts              # Evidence ports and Observations v2 readers
│   ├── redaction.ts            # Secret redaction and path masking
│   ├── state.ts                # Session-scoped runtime state
│   ├── types.ts                # Shared runtime and observation types
│   └── utils.ts                # Payload shaping and extraction helpers
├── test/                       # Focused tests for state, config, capture, and payload shaping
├── vendor/                     # SDK source port, dev compatibility, release builder
├── .agents/skills/langfuse/    # Local Langfuse skill docs and references
├── AGENTS.md                   # Maintainer notes for agent-assisted code changes
├── DEPLOY.md                   # Release and deployment notes
├── README.md                   # User guide
└── README_CN.md                # User guide in Chinese
```

## Runtime Architecture

The extension maps one Pi agent run to one Langfuse trace tree:

- One user prompt becomes one `pi-agent` trace.
- A root `agent` observation mirrors the trace input and output.
- Each low-level Pi agent execution becomes an `agent-attempt` span so automatic retries stay in the same trace.
- Transcript-aware prompt/tool snapshots and deltas become `system-state` events.
- Each provider request becomes a `generation` observation.
- Each tool call becomes a `tool` observation.
- Each assistant turn can open a `span` so generations and tools nest under the turn.

State is session-scoped. The runtime uses `AsyncLocalStorage` to prevent overlapping Pi sessions from leaking active observations, counters, or setup state into one another.

## Event Flow

The main lifecycle is:

1. `session_start`: load config and reset session state.
2. `before_agent_start`: create the root agent observation.
3. `agent_start`: open an attempt span and record the effective system/tool state.
4. `turn_start`: open a turn span.
5. `before_provider_request`: start a generation and link it to the current system/tool state.
6. `after_provider_response`: attach provider metadata and early error status.
7. `message_update`: record TTFT and the latest assistant output.
8. `message_end`: finalize the active generation and cache-efficiency metadata.
9. `tool_execution_start` / `tool_call`: start a tool observation.
10. `tool_result` / `tool_execution_end`: finalize the matching tool observation.
11. `turn_end`: close the turn and synthesize a fallback generation if needed.
12. `agent_end`: close only the current attempt.
13. `agent_settled`: close the root observation, mirror trace I/O, and send scores.
14. `session_shutdown`: close dangling observations and flush pending telemetry.

## Trace Model

```text
Trace (name: "pi-agent")
├── Session ID: <pi-session-id>
├── input:  user prompt, images/context summary when present
├── output: final assistant response
└── Agent observation (name: "pi-agent", type: agent)
    ├── System-state observation (name: "system-state", type: event)
    ├── Attempt observation (name: "agent-attempt", type: span)
    │   ├── Generation observation (name: "llm-generation", type: generation)
    │   │   ├── input: provider request payload / message history
    │   │   ├── output: finalized assistant message or tool-call message
    │   │   ├── model, usageDetails, costDetails
    │   │   └── metadata: provider/request and system/tool state details
    │   └── Tool observation (name: "<tool-name>", type: tool)
    │       ├── input: tool parameters
    │       ├── output: tool result
    │       └── metadata: toolCallId, isError
    └── Session-compaction observation (name: "session-compaction", type: span)
        └── Compaction-summary observation (name: "compaction-summary", type: generation)
```

## What Gets Tracked

### Trace Level

| Field | Description |
|-------|-------------|
| `input` | User prompt, with images/context summary when available |
| `output` | Final assistant response shown in Pi |
| `sessionId` | Pi session identifier |
| `metadata.model` | Model identifier when available |
| `metadata.provider` | LLM provider name |
| `metadata.cwd` | Working directory, subject to privacy settings |

### Agent Observation

| Field | Description |
|-------|-------------|
| `type` | `agent` |
| `name` | `pi-agent` |
| `input` | Current user prompt payload |
| `output` | Final assistant response |
| `metadata.sessionId` | Pi session identifier |
| `metadata.cwd` | Working directory |
| `metadata.model` | Selected model when available |
| `metadata.provider` | Provider when available |

### Trace-Level Scores

| Score Name | Type | Description |
|------------|------|-------------|
| `tool_call_count` | number | Total tool calls in the run |
| `turn_count` | number | Number of assistant turns |
| `total_tool_errors` | number | Tools that returned errors |
| `tool_success_rate` | float (0-1) | Ratio of successful tool calls |
| `session_had_errors` | 0 or 1 | Whether any tool errored |

### Generation Observations

| Field | Description |
|-------|-------------|
| `type` | `generation` |
| `name` | `llm-generation` |
| `input` | Actual provider request payload or message history |
| `output` | Finalized assistant message, including tool-call payloads when present |
| `model` | Model identifier |
| `usageDetails.input` | Input token count |
| `usageDetails.output` | Output token count |
| `usageDetails.total` | Total token count |
| `costDetails.total` | Total cost in USD |
| `costDetails.input` | Input cost in USD |
| `costDetails.output` | Output cost in USD |
| `metadata.provider` | Provider name |
| `metadata.requestId` | Provider or Pi request identifier when available |
| `metadata.status` | HTTP or provider status when available |
| `metadata.promptStateHash` | Fingerprint of the effective rendered system prompt |
| `metadata.toolStateHash` | Fingerprint of the active tool-name set |
| `metadata.toolUpdateTransport` | Dynamic-tool protocol observed in the provider payload |
| `metadata.cacheHitRatio` | Cache-read share of cacheable input tokens |

### Tool Observations

| Field | Description |
|-------|-------------|
| `type` | `tool` |
| `name` | Tool name such as `bash` or `read` |
| `input` | Tool parameters |
| `output` | Tool result after shaping and truncation |
| `metadata.toolCallId` | Stable Pi tool call identifier |
| `metadata.isError` | Whether the tool failed |
| `metadata.durationMs` | Approximate tool runtime in milliseconds |
| `metadata.inputBytes` | UTF-8 byte size of the shaped tool input payload |
| `metadata.outputBytes` | UTF-8 byte size of the shaped tool output payload |
| `level` | `ERROR` for failed tool calls, otherwise `DEFAULT` |

### Observation-Level Scores

| Score Name | Description |
|------------|-------------|
| `tool_is_error` | Value `1` assigned to tool observations that errored |

## Validation Notes

Offline tests cover source behavior, installed packages, and real localhost wire
contracts. Backend persistence and historical project completeness require
separate authorized inspection; do not infer them from local acknowledgements.

Recommended checks after substantive changes:

```bash
npm run typecheck
npm test
```

For separately authorized backend validation, verify:

- traces appear in Langfuse
- the root trace input and output are populated
- generations and tools are parented correctly
- scores are attached to the correct trace or observation
- shutdown and interruption still flush telemetry

## Dependencies

- [@langfuse/tracing](https://www.npmjs.com/package/@langfuse/tracing): observation API for `agent`, `generation`, and `tool`
- `vendor/langfuse-otel`: licensed Langfuse 6 source port for OTel 3, including cancellable media upload
- [@langfuse/core](https://www.npmjs.com/package/@langfuse/core): shared SDK contracts and media types
- `@opentelemetry/sdk-trace`, `resources`, `context-async-hooks`: OTel 3 runtime without unused NodeSDK/gRPC/Jaeger surface
- `@opentelemetry/otlp-transformer`: public JSON serializer; custom delivery validates acknowledgements and owns retry/cancellation policy
- [@earendil-works/pi-coding-agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent): Pi extension API peer dependency

## Related Docs

- [README.md](./README.md): user installation and usage
- [README_CN.md](./README_CN.md): user installation and usage in Chinese
- [AGENTS.md](./AGENTS.md): maintainer guidance for code changes
- [DEPLOY.md](./DEPLOY.md): release workflow
