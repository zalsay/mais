# Mais Bot Native DSH Main Agent Plan

**Goal:** Replace Mais Bot's headless ACP-stdio main-agent launch with a dedicated DSH native Host API connection while keeping remote DSH nodes on ACP.

**Architecture:** Hub talks to the dedicated DSH Web Host `/api` RPC and `/api/events.mux` WebSocket. The adapter maps native session create/history/model-select/prompt/cancel/events to the existing CoordinatorMain contract, so owner-scoped journaling, task tools, and main-session reuse remain in the Hub. The Web UI opens the same dedicated DSH native settings surface; it never edits Hub model files or credentials.

## Global constraints

- Do not modify or reuse the existing `loom-dsh` runtime/data.
- Do not embed DSH internal packages into Hub.
- Preserve current remote-node ACP transport and child-session behavior.
- No credentials in browser state, API responses, logs, tests, or source.
- Run only focused native-adapter/coordinator/Web UI tests and affected builds.

## Tasks

- [x] Add `DshNativeClient` for authenticated/loopback `/api/<method>` RPC and `/api/events.mux` server-request frames, with bounded bodies, abort handling, and reconnect/close cleanup.
- [x] Add `DshNativeMain` and select it from coordinator config when `transport: "dsh-native"`; preserve main-session IDs, native model catalog/selection, prompt streaming, cancellation, and restore-by-session ID.
- [x] Add focused native API fixture tests for RPC envelopes, event streaming, same-session two-turn reuse, model switching, and cancellation.
- [x] Add native coordinator config validation and documentation; use the native path whenever `dshNative` is configured, while retaining ACP when no native endpoint is configured.
- [x] Replace the custom Mais Bot model editor action with an authenticated link/embedded entry to the dedicated DSH native settings page; keep the conversation selector fed by native `session.models`.
- [ ] Run affected builds, focused tests, and `git diff --check`; do not deploy the native service until its DSH Web runtime and credential source are explicitly provisioned.
