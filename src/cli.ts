#!/usr/bin/env node

import { resolveAgyDaemonEndpoint } from "./agy";
import { resolveAgyInstanceId } from "./config";
import { resolveOpenCodeEndpoint } from "./opencode-client";
import { handleList, handleRead, handleSend, handleSpawn, readState, statePaths } from "./peer";
import type { AgentKind, MessageKind } from "./types";

const USAGE = `Usage: opencode-agy-bridge.mjs <command> [options]

Commands (print JSON to stdout):
  list [--include-archived] [--limit N]
                                        List active agy conversations and OpenCode sessions
  read <agent:id> [--limit N] [--max-chars N]
                                        Read recent messages from a peer
  send <agent:id> <text...> [--from <agent:id>] [--kind request|delta|reply|notify]
                                        Send a guarded peer message
  spawn [--target <agent:id>] [--agent agy|opencode] [--mode plan|accept-edits|auto] [--model M] [--title T] [--project ID] [--cwd DIR] [--tag TAG]... [--hidden] <text...>
                                        Continue a peer turn or launch a new session on the daemon/harness
  status                                Show bridge state and endpoint availability
  --help, -h                            Show this help text
`;

function takeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; next: number } {
  const arg = args[index] ?? "";
  if (arg.startsWith(`${flag}=`)) {
    const val = arg.slice(flag.length + 1);
    if (!val) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return { value: val, next: index };
  }
  const val = args[index + 1];
  if (val === undefined || val === "") {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return { value: val, next: index + 1 };
}

function parseIntFlag(raw: string, flag: string): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Flag ${flag} expects a base-10 integer, got: ${raw}`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Flag ${flag} out of range: ${raw}`);
  }
  return num;
}

function looksLikePeerTarget(value: string): boolean {
  return /^(agy:|opencode:)/.test(value) || /^ses_[A-Za-z0-9]+$/.test(value);
}

async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[0] ?? "--help";
  const rest = argv.slice(1);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    if (cmd === "list") {
      let includeArchived = false;
      let limit: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--include-archived") {
          includeArchived = true;
        } else if (arg === "--limit" || arg.startsWith("--limit=")) {
          const parsed = takeFlagValue(rest, i, "--limit");
          limit = parseIntFlag(parsed.value, "--limit");
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument: ${arg}`);
        }
      }
      process.stdout.write(
        `${JSON.stringify(await handleList({ includeArchived, limit }), null, 2)}\n`,
      );
      return 0;
    }

    if (cmd === "read") {
      let target = "";
      let limit: number | undefined;
      let maxChars: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--limit" || arg.startsWith("--limit=")) {
          const parsed = takeFlagValue(rest, i, "--limit");
          limit = parseIntFlag(parsed.value, "--limit");
          i = parsed.next;
        } else if (arg === "--max-chars" || arg.startsWith("--max-chars=")) {
          const parsed = takeFlagValue(rest, i, "--max-chars");
          maxChars = parseIntFlag(parsed.value, "--max-chars");
          i = parsed.next;
        } else if (arg.startsWith("-")) {
          throw new Error(`Unknown argument: ${arg}`);
        } else if (!target) {
          target = arg;
        } else {
          throw new Error(`Unexpected argument: ${arg}`);
        }
      }
      if (!target) {
        throw new Error("read requires <agent:id>");
      }
      process.stdout.write(
        `${JSON.stringify(await handleRead({ target, limit, maxChars }), null, 2)}\n`,
      );
      return 0;
    }

    if (cmd === "send") {
      let target = "";
      let from: string | undefined;
      let kind: MessageKind = "request";
      const textParts: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          from = parsed.value;
          i = parsed.next;
        } else if (arg === "--kind" || arg.startsWith("--kind=")) {
          const parsed = takeFlagValue(rest, i, "--kind");
          const raw = parsed.value;
          if (raw !== "request" && raw !== "delta" && raw !== "reply" && raw !== "notify") {
            throw new Error(`Invalid --kind: ${raw}`);
          }
          kind = raw;
          i = parsed.next;
        } else if (!target && !arg.startsWith("-")) {
          target = arg;
        } else {
          textParts.push(arg);
        }
      }
      if (!target) {
        throw new Error("send requires <agent:id> <text...>");
      }
      const text = textParts.join(" ").trim();
      if (!text) {
        throw new Error("send requires non-empty message text");
      }
      process.stdout.write(
        `${JSON.stringify(await handleSend({ target, text, from, kind }), null, 2)}\n`,
      );
      return 0;
    }

    if (cmd === "spawn") {
      let target: string | undefined;
      let agent: AgentKind | undefined;
      let mode: string | undefined;
      let model: string | undefined;
      let title: string | undefined;
      let projectId: string | undefined;
      let cwd: string | undefined;
      const tags: string[] = [];
      let hidden = false;
      let from: string | undefined;
      const textParts: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--target" || arg.startsWith("--target=")) {
          const parsed = takeFlagValue(rest, i, "--target");
          target = parsed.value;
          i = parsed.next;
        } else if (arg === "--agent" || arg.startsWith("--agent=")) {
          const parsed = takeFlagValue(rest, i, "--agent");
          if (parsed.value !== "agy" && parsed.value !== "opencode") {
            throw new Error(`Invalid --agent: ${parsed.value}`);
          }
          agent = parsed.value;
          i = parsed.next;
        } else if (arg === "--mode" || arg.startsWith("--mode=")) {
          const parsed = takeFlagValue(rest, i, "--mode");
          mode = parsed.value;
          i = parsed.next;
        } else if (arg === "--model" || arg.startsWith("--model=")) {
          const parsed = takeFlagValue(rest, i, "--model");
          model = parsed.value;
          i = parsed.next;
        } else if (arg === "--title" || arg.startsWith("--title=")) {
          const parsed = takeFlagValue(rest, i, "--title");
          title = parsed.value;
          i = parsed.next;
        } else if (arg === "--project" || arg.startsWith("--project=")) {
          const parsed = takeFlagValue(rest, i, "--project");
          projectId = parsed.value;
          i = parsed.next;
        } else if (arg === "--cwd" || arg.startsWith("--cwd=")) {
          const parsed = takeFlagValue(rest, i, "--cwd");
          cwd = parsed.value;
          i = parsed.next;
        } else if (arg === "--tag" || arg.startsWith("--tag=")) {
          const parsed = takeFlagValue(rest, i, "--tag");
          tags.push(parsed.value);
          i = parsed.next;
        } else if (arg === "--hidden") {
          hidden = true;
        } else if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          from = parsed.value;
          i = parsed.next;
        } else if (!target && textParts.length === 0 && looksLikePeerTarget(arg)) {
          target = arg;
        } else {
          textParts.push(arg);
        }
      }
      const text = textParts.join(" ").trim();
      if (!text) {
        throw new Error("spawn requires non-empty prompt text");
      }
      process.stdout.write(
        `${JSON.stringify(
          await handleSpawn({
            target,
            agent,
            text,
            mode,
            model,
            title,
            projectId,
            cwd,
            tags: tags.length > 0 ? tags : undefined,
            hidden,
            from,
          }),
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    if (cmd === "status") {
      if (rest.length > 0) {
        throw new Error(`Unexpected arguments for status: ${rest.join(" ")}`);
      }
      const paths = statePaths();
      const state = readState(paths.statePath);
      const payload = {
        ok: true,
        statePath: paths.statePath,
        messageLogCount: state.messageLog.length,
        agyInstanceId: resolveAgyInstanceId(),
        agyDaemonAvailable: resolveAgyDaemonEndpoint() !== null,
        opencodeServiceAvailable: resolveOpenCodeEndpoint() !== null,
        scriptPath: process.argv[1] ?? "",
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }

    throw new Error(`Unknown command: ${cmd}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    return 1;
  }
}

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
