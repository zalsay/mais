# Mais Bot native Web UI

This trusted DSH Web bundle adds one branded sidebar action on an authorized Mais native entry. It navigates to the existing session only once the native catalog lists that session. DSH owns the conversation, pagination, model picker, composer, streaming and reconnect. The action sends no prompt and never creates a session. It does not navigate on reconnect or override the user's current selection automatically.

Install only on the account-isolated Mais DSH profile. An ordinary DSH URL does not activate the action. The Hub resolves the account's session ID; the route identifier is not a credential. The browser never receives a DSH server token or cookie.
