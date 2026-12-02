# Mais coordinator implementation plan

**Goal:** Replace browser-side target selection with an isolated server-side DSH coordinator. Reuse one main DSH session per coordinator conversation. Its child ACP sessions remain bound to that conversation; follow-ups for an existing child reuse its worker session instead of creating a new one for each dispatch.

**Boundaries:** Off unless a coordinator command and target map are configured; authenticated caller; one turn per identity; no arbitrary RPC, URL, credential, or model-supplied working directory. The fixed DSH tool is provisioned at process boot because the DSH ACP host rejects session-injected MCP servers. Tool communication stays on the Hub host. Preserve existing remote approval controls and existing session/chat endpoints. Main replies are delivered only to the requesting browser. Child results return to the same main conversation. Keep the main session ID separate from each worker session ID and scope delegation handles to their owning conversation. Never silently replace a lost session with an empty one. Verify restart recovery separately against the actual DSH runtime before promising it.

1. Test the coordinator route and local tool boundary using a disposable ACP worker. Implement owner-scoped ACP stdio, a typed NDJSON response, and the exact-target delegation tool reusing the node connection. Verify main-session reuse across delegations, child-session reuse on follow-up, cross-owner isolation, bounded concurrency, and cleanup.
2. Route the existing coordinator composer and cards through the new stream; preserve existing layout and normal chat flow. Verify with scoped store tests and a web build.
3. Exercise a real local DSH process, with an explicitly isolated model backend and one connected node. Exercise two consecutive tasks where the second depends on the first, and check that the main and targeted child session IDs stay unchanged. Review changes directly. Only proceed with the planned server rollout if the full chain and production runtime/configuration are verified; record any unmet gate.

## Verification status

- Scoped tests cover a persistent main session across children, targeted follow-up, owner separation, lost-context behavior, authenticated MCP dispatch, concurrency, and the Web stream.
- Local source-backed DSH ACP runtime, scripted loopback DeepSeek-compatible model, and an isolated ACP WebSocket worker: two dependent turns returned the original worker value. The second main model request included the first tool observation; both worker prompts used `child-1`. No model credentials or production nodes were used.
- Production is not promoted. The host has no DSH ACP binary on the checked shell PATH and no dedicated coordinator unit; a compatible runtime, isolated environment, and authorized model credentials must be prepared and verified before enabling it. Main conversation state is not resumed across service restarts in this version.
