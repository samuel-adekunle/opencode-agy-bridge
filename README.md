# opencode-agy-bridge

Bidirectional peer bridge between **Antigravity (`agy`)** conversations and
**OpenCode V2** sessions. Lets either harness list active peers on both sides,
read recent messages, send guarded peer messages, and spawn turns across
harnesses, with clickable deep links into both UIs.

## Install

### Antigravity (`agy`)

```bash
git clone --depth 1 https://github.com/samuel-adekunle/opencode-agy-bridge /tmp/opencode-agy-bridge
agy plugin install /tmp/opencode-agy-bridge
rm -rf /tmp/opencode-agy-bridge
```

Validate before installing:

```bash
agy plugin validate https://github.com/samuel-adekunle/opencode-agy-bridge --strict
```

### OpenCode V2

```bash
opencode plugin add github:samuel-adekunle/opencode-agy-bridge#main
opencode plugin list
```

Verify the shared CLI:

```bash
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs status
```

## Peer Keys and Links

Peers are addressed as `agy:<conversation-uuid>` or `opencode:<ses_id>` (bare
UUIDs default to `agy`; bare `ses_*` IDs default to `opencode`).

- **Antigravity deep link:** `https://antigravity.google.com/remote/r/<instance-id>/c/<conversation-uuid>` (use the Remote Control v2 instance ID from `antigravity.google.com/remote`, not the display hostname)
  (`<instance-id>` resolves from `AGY_REMOTE_INSTANCE_ID`, the local `agy`
  config hostname, or the machine hostname).
- **OpenCode deep link:** configured `opencodeUrl` base plus `?session=<ses_id>`
  (set via `OPENCODE_AGY_BRIDGE_OPENCODE_URL`, the bridge config file, or plugin
  options; falls back to `http://127.0.0.1:49374`).

## CLI Usage

```bash
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs list
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs read agy:<uuid>
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs send opencode:<ses_id> "Delta: ready for review" --from agy:<uuid> --kind delta
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs spawn --target agy:<uuid> "Run the focused test suite"
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs spawn --agent agy --title "New task" --cwd /path/to/repo "Inspect the diff"
node ~/.gemini/config/plugins/opencode-agy-bridge/hooks/opencode-agy-bridge.mjs spawn --agent agy --hidden --title "Background check" "Run the audit"
```

## OpenCode Native Tools

The OpenCode plugin registers Code Mode tools under the `peer` namespace:
`tools.peer.list`, `tools.peer.read`, `tools.peer.send`, and `tools.peer.spawn`.

## Configuration

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `OPENCODE_AGY_BRIDGE_STATE_DIR` | `~/.local/state/opencode-agy-bridge` | State directory for the message log and lock file. |
| `OPENCODE_AGY_BRIDGE_COOLDOWN_SECONDS` | `15` | Per-sender/target anti-loop cooldown (`0` disables). |
| `OPENCODE_AGY_BRIDGE_OPENCODE_URL` | Bridge config `opencodeUrl`, `OPENCODE_PUBLIC_URL`, or `http://127.0.0.1:49374` | Base URL used for clickable OpenCode session links. |
| `OPENCODE_AGY_BRIDGE_CONFIG` | `~/.config/opencode-agy-bridge/config.json` | Optional JSON config with `opencodeUrl`, `agyInstanceId`, `defaultAgyProjectId`, and `defaultAgyModel`. |
| `AGY_REMOTE_INSTANCE_ID` | Bridge config `agyInstanceId`, local `agy` config hostname, or hostname | Instance ID used for Antigravity deep links. |
| `AGY_DEFAULT_PROJECT_ID` | Bridge config `defaultAgyProjectId` or `default-cli-project` | Fallback project ID when `cwd` does not match a registered project. |
| `AGY_DEFAULT_MODEL` | Bridge config `defaultAgyModel` or `settings.json` `model` | Default model ID for new `agy` conversations when `--model` is omitted. |
| `AGY_PROJECTS_DIR` | `~/.gemini/config/projects` | Directory scanned to auto-match `cwd` to a registered Antigravity project. |
| `AGY_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | Settings file consulted for the default `agy` model display name. |
| `AGY_BIN` / `OPENCODE_BIN` | `agy` / `opencode` | Executable names for OpenCode detached wakeups. |
| `AGY_BRAIN_DIR` | `~/.gemini/antigravity-cli/brain` | Antigravity transcript directory for `read`. |
| `ANTIGRAVITY_DAEMON_INFO_PATH` | `~/.gemini/antigravity-cli/daemon/cli-server.json` | Antigravity daemon discovery file. |
| `OPENCODE_SERVICE_INFO_PATH` | `~/.local/state/opencode/service.json`, `~/.config/opencode/service.json` | OpenCode loopback service discovery. |

## Guardrails

- Message text is sanitized (control characters removed) with no character cap.
- Cooldown defaults to 15 seconds per sender-target direction.
- `reply` requires an unanswered inbound `request` or `delta` (one reply per cycle).
- Targets must exist and be unarchived.
- Messages and `spawn` calls targeting Antigravity conversations run directly
  on the live `agy` loopback daemon (`CreateConversation` for new threads,
  `SendUserCascadeMessage` for existing threads), so threads appear and stream
  live in the Web/Mobile UI and SSH `agy --resume` with immediate deep links.
  Delivery fails closed when the daemon is unavailable instead of spawning a
  standalone `agy -p` process.
- New `agy` conversations auto-match `cwd` to registered projects under
  `~/.gemini/config/projects/*.json` (falling back to `default-cli-project`),
  and `--hidden` (`hidden: true`) creates the conversation empty, archives it
  while idle via `UpdateConversation`, and then sends the prompt via
  `SendUserCascadeMessage` (or passes `--archived` to OpenCode).
- Detached OpenCode wakeups never pass `--dangerously-skip-permissions`.
- In OpenCode, the bridge intercepts its own tools only; `read` strips tool
  outputs and reasoning parts from OpenCode session history and reads only
  `USER_INPUT` / `PLANNER_RESPONSE` text from Antigravity transcripts.

## Development

```bash
bun install
make check
agy plugin validate . --strict --json
```

`make check` builds the zero-dependency Node ESM CLI bundle, runs strict
TypeScript checks, Biome lint/format, and Bun unit tests.

## License

MIT
