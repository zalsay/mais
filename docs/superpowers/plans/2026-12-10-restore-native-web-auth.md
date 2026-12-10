# Restore Mais native Web authorization

- Reproduce the missing entry and authorization endpoints with two account-scoped DSH fixtures and the previous proxy contract.
- Restore the historical private-origin resolver and routes without replacing current Hub code or enabling MCP. Preserve tool-only configuration; require cookie, correct account generation and matching route for Web access. Replace the deprecated settings redirect that put a shared DSH credential in the URL.
- Restore the Nginx template. Run only the native Web and joined-tool checks; verify a disposable proxy/Hub/DSH fixture before any production cutover.
- Restore the missing registration of the existing native chat handlers and the historical DSH model API. Reuse account bindings and the configured main session. Keep default-model writes and session selection separate.
- Restore the native model card in the current workspace detail layout. Keep legacy controls where they already apply; use the account-bound native link in Personal Center.
- Verify missing routes and card first, then run only native chat, auth, selectors, and joined-tool checks and build the affected packages.
- Preserve the deployed account-native startup contract: the journal and worker policy do not require a legacy command or workspace. Keep existing task and schedule state; reject legacy chat/model writes when native Web is configured. Smoke-test the built bundle against the deployed configuration with isolated storage and read-only DSH calls before changing the running service.
