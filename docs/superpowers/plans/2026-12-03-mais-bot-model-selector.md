# Mais Bot Model Selector Implementation Plan

**Goal:** Manage only the server-side Mais Bot's model preferences in Personal Center and choose a model in the Mais Bot conversation without replacing the main session.

**Architecture:** Reuse the coordinator's account identity, SQLite journal, and existing ACP model-selection mechanism. The server provides an optional trusted catalog for choices before the first turn; after startup the live ACP session's advertised options are authoritative. Store only account-level display names, visibility, default and selection. Never enter or expose credentials, arbitrary provider endpoints, or remote Agent settings.

## Backend

- [x] Add a focused HTTP/ACP fixture test for anonymous access, per-account preferences across restart, unknown model rejection, selection before the first turn, busy rejection and same-session switching. Test an ACP session without model options; it must continue on its runtime default without creating a replacement.
- [x] Add shared `MaisBotModelConfig`/`MaisBotModelUpdate` types. Use the existing journal for settings keyed by the original coordinator owner. Expose authenticated `GET /api/mais-bot/models`, `GET /api/mais-bot/model-config`, and `PUT /api/mais-bot/model-config` (`preferences` or `select`). Before the first prompt, validate choices against `coordinator.models`; require ACP confirmation during session creation. During an active turn do not switch. Do not infer a switch or replay it when restoring an existing session.

## Frontend

- [x] Test Personal Center and composer using the shared store/client. Add the Personal Center model section, visibility, label/default settings and credential guidance. Add a compact selector to the Mais Bot composer, independent of direct `@Agent` messages. Display empty, busy, unsupported and failed-switch states; selection must reflect backend confirmation. Reset private state on account or Hub changes.

## Verification

- [x] Main agent reviews the scoped changes. Run only the new model tests, relevant coordinator stream/UI tests, affected builds and `git diff --check`. Do not deploy or edit production configuration in this task.
