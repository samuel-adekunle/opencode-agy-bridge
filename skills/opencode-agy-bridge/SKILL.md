---
name: opencode-agy-bridge
description: >-
  Bridge Antigravity (agy) conversations and OpenCode V2 sessions across
  harnesses: list active peers, read recent messages, send guarded peer
  messages, and spawn turns with clickable deep links.
---

# OpenCode AGY Bridge (`opencode-agy-bridge`)

Cross-harness peer transport between Antigravity (`agy`) and OpenCode V2.
Peers are addressed as `agy:<conversation-uuid>` or `opencode:<ses_id>` (bare
UUIDs default to `agy`; bare `ses_*` IDs default to `opencode`).

## Invoking the Bridge

- **OpenCode:** use the native `peer` tools registered by the plugin:
  `list`, `read`, `send`, and `spawn` (effective tool names `peer_list`, etc.,
  or `tools.peer.*` in Code Mode).
- **Antigravity (`agy`):** invoke the bundled CLI directly:

```bash
node "$HOME/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs" <command>
```

## Commands

| Command | Purpose |
| :--- | :--- |
| `list [--include-archived] [--limit N]` | List active `agy` conversations and OpenCode sessions with peer keys, run state, and clickable deep links. |
| `read <agent:id> [--limit N] [--max-chars N]` | Read the latest user and assistant messages (tool output stripped) from a peer. |
| `send <agent:id> <text...> [--from <agent:id>] [--kind request\|delta\|reply\|notify]` | Send a guarded `[peer ...]`-tagged message to another peer. |
| `spawn [--target <agent:id>] [--agent agy\|opencode] [--mode plan\|accept-edits\|auto] [--model M] [--title T] <text...>` | Continue a peer turn or launch a new background session on the chosen harness. |
| `status` | Show bridge state path, message-log count, and endpoint availability. |

## Deep Links

- **Antigravity conversations:** `https://antigravity.google.com/remote/r/<instance-id>/c/<conversation-uuid>` (use the Remote Control v2 instance ID from `antigravity.google.com/remote`, not the display hostname)
  (`<instance-id>` resolves from `AGY_REMOTE_INSTANCE_ID`, the local `agy`
  config hostname, or the machine hostname).
- **OpenCode sessions:** `${OPENCODE_AGY_BRIDGE_OPENCODE_URL}/?session=<ses_id>`.

## Guardrails

- Message text is sanitized of control characters with no character cap.
- Per-sender/target cooldown defaults to 15 seconds
  (`OPENCODE_AGY_BRIDGE_COOLDOWN_SECONDS`).
- `reply` requires a pending inbound `request` or `delta`; one reply per cycle
  prevents ping-pong wake loops.
- Targets must exist and must not be archived. Send only concrete deltas,
  questions, or blockers, never acknowledgement chatter.
