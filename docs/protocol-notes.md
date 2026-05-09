# Protocol Notes

## Request ID ownership

The proxy must distinguish three classes of JSON-RPC IDs:

1. VS Code-originated IDs: forward responses to VS Code.
2. Proxy-originated IDs: consume responses locally and report to Telegram.
3. Server-originated IDs: forward request to VS Code, optionally let Telegram answer first.

## Approval response discovery

Run with the proxy and approve once in VS Code. Search logs for:

```json
{"event":"client.to.server","data":{"id":...}}
```

where `id` matches the preceding server-to-client approval request.

Then update `approvalDecisionFor()` in `src/daemon.ts` or response construction in `src/proxy.ts`.
