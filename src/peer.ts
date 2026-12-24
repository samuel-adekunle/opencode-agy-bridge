import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { getAgyPeer, listAgyPeers, readAgyMessages, sendAgyMessage } from "./agy";
import {
  buildAgyLink,
  buildOpenCodeLink,
  formatPeerKey,
  parsePeerTarget,
  sanitizeInline,
} from "./config";
import {
  getOpenCodePeer,
  listOpenCodePeers,
  postOpenCodePrompt,
  readOpenCodeMessages,
} from "./opencode-client";
import {
  defaultStateDir,
  type PeerDeps,
  resolveEnv,
  resolveSpawnDetached,
  resolveSpawnResult,
} from "./runtime";
import type {
  AgentKind,
  BridgeState,
  DeliveryResult,
  MessageKind,
  PeerListResult,
  PeerReadResult,
  PeerSendResult,
  PeerSpawnResult,
  PeerSummary,
} from "./types";

export const MAX_MESSAGE_LOG = 64;
export const MESSAGE_LOG_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_COOLDOWN_SECONDS = 15;
export const DEFAULT_LOCK_TIMEOUT_MS = 2000;
export const DEFAULT_STALE_LOCK_MS = 10_000;

const MESSAGE_KINDS: ReadonlySet<string> = new Set(["request", "delta", "reply", "notify"]);

export function statePaths(deps: PeerDeps = {}): {
  stateDir: string;
  statePath: string;
  lockPath: string;
} {
  const env = resolveEnv(deps);
  const stateDir = deps.stateDir ?? defaultStateDir(env);
  return {
    stateDir,
    statePath: path.join(stateDir, "state.json"),
    lockPath: path.join(stateDir, "state.lock"),
  };
}

export function defaultState(): BridgeState {
  return { version: 1, messageLog: [] };
}

export function readState(statePath: string): BridgeState {
  try {
    const raw: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    if (
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      Array.isArray((raw as { messageLog?: unknown }).messageLog)
    ) {
      const log = (raw as { messageLog: unknown[] }).messageLog.filter(
        (entry): entry is BridgeState["messageLog"][number] => {
          if (typeof entry !== "object" || entry === null) {
            return false;
          }
          const rec = entry as Record<string, unknown>;
          return (
            typeof rec.fromPeerKey === "string" &&
            typeof rec.toPeerKey === "string" &&
            typeof rec.kind === "string" &&
            typeof rec.sentAt === "number"
          );
        },
      );
      return { version: 1, messageLog: log };
    }
  } catch {}
  return defaultState();
}

export function writeState(statePath: string, state: BridgeState): void {
  mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, statePath);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withStateLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const start = Date.now();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      try {
        const stat = statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          const ownerRaw = readFileSync(lockPath, "utf8").trim();
          const ownerPid = Number(ownerRaw);
          if (Number.isInteger(ownerPid) && ownerPid > 0) {
            try {
              process.kill(ownerPid, 0);
            } catch (killErr) {
              if ((killErr as NodeJS.ErrnoException).code === "ESRCH") {
                const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
                try {
                  renameSync(lockPath, stalePath);
                  unlinkSync(stalePath);
                  continue;
                } catch {}
              }
            }
          }
        }
      } catch {
        continue;
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out acquiring peer bridge lock: ${lockPath}`);
      }
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {}
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

function cooldownSeconds(env: NodeJS.ProcessEnv): number {
  const raw = env.OPENCODE_AGY_BRIDGE_COOLDOWN_SECONDS?.trim();
  if (!raw) {
    return DEFAULT_COOLDOWN_SECONDS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_COOLDOWN_SECONDS;
  }
  return parsed;
}

function fallbackPeer(
  ref: { agent: AgentKind; sessionId: string },
  deps: PeerDeps,
  title?: string,
): PeerSummary {
  const env = resolveEnv(deps);
  const peer: PeerSummary = {
    peerKey: formatPeerKey(ref.agent, ref.sessionId),
    agent: ref.agent,
    sessionId: ref.sessionId,
    title: title || ref.sessionId,
    runState: "",
    archived: false,
    link:
      ref.agent === "agy"
        ? buildAgyLink(ref.sessionId, env, deps.agyConfigPath, deps.agyInstanceId)
        : buildOpenCodeLink(ref.sessionId, env, deps.opencodeUrl),
  };
  return peer;
}

async function resolvePeer(
  ref: { agent: AgentKind; sessionId: string },
  deps: PeerDeps,
): Promise<{
  found: boolean;
  archived: boolean;
  title: string;
  peer?: PeerSummary;
  error?: string;
}> {
  if (deps.resolvePeer) {
    const res = await deps.resolvePeer(ref.agent, ref.sessionId);
    if (!res.found) {
      return { found: false, archived: false, title: res.title || ref.sessionId };
    }
    const peer = fallbackPeer(ref, deps, res.title);
    peer.archived = res.archived;
    return { found: true, archived: res.archived, title: res.title, peer };
  }
  if (ref.agent === "agy") {
    return getAgyPeer(ref.sessionId, deps);
  }
  return getOpenCodePeer(ref.sessionId, deps);
}

export async function handleList(
  options: { includeArchived?: boolean; limit?: number } = {},
  deps: PeerDeps = {},
): Promise<PeerListResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const [agyRes, opencodeRes] = await Promise.all([
    listAgyPeers({ includeArchived: options.includeArchived, limit }, deps),
    listOpenCodePeers({ includeArchived: options.includeArchived, limit }, deps),
  ]);
  const peers = [...agyRes.peers, ...opencodeRes.peers]
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, limit);
  return {
    ok: true,
    peers,
    sources: {
      agy: {
        ok: agyRes.ok,
        ...(agyRes.error ? { error: agyRes.error } : {}),
      },
      opencode: {
        ok: opencodeRes.ok,
        ...(opencodeRes.error ? { error: opencodeRes.error } : {}),
      },
    },
  };
}

export async function handleRead(
  options: { target: string; limit?: number; maxChars?: number },
  deps: PeerDeps = {},
): Promise<PeerReadResult> {
  const ref = parsePeerTarget(options.target);
  if (!ref) {
    throw new Error(`Invalid peer target: ${options.target}`);
  }
  const resolved = await resolvePeer(ref, deps);
  if (!resolved.found) {
    if (resolved.error) {
      throw new Error(resolved.error);
    }
    throw new Error(`Peer not found: ${ref.agent}:${ref.sessionId}`);
  }
  const peer = resolved.peer ?? fallbackPeer(ref, deps, resolved.title);
  if (ref.agent === "agy") {
    const result = await readAgyMessages(
      ref.sessionId,
      { limit: options.limit, maxChars: options.maxChars },
      deps,
    );
    return {
      ok: true,
      peer,
      messages: result.messages,
      total: result.total,
      link: peer.link,
    };
  }
  const result = await readOpenCodeMessages(
    ref.sessionId,
    { limit: options.limit, maxChars: options.maxChars },
    deps,
  );
  if (result.error) {
    throw new Error(result.error);
  }
  return {
    ok: true,
    peer,
    messages: result.messages,
    total: result.total,
    link: peer.link,
  };
}

async function defaultDeliver(
  request: {
    target: { agent: AgentKind; sessionId: string };
    text: string;
  },
  deps: PeerDeps,
): Promise<DeliveryResult> {
  const env = resolveEnv(deps);
  const spawnFn = resolveSpawnDetached(deps);
  if (request.target.agent === "opencode") {
    const posted = await postOpenCodePrompt(request.target.sessionId, request.text, deps);
    if (posted.delivered) {
      return { delivered: true, transport: "opencode-api" };
    }
    const spawned = await spawnFn(
      env.OPENCODE_BIN || "opencode",
      ["run", "--session", request.target.sessionId, "--auto", request.text],
      deps.cwd,
    );
    if (spawned.ok) {
      return {
        delivered: true,
        transport: "opencode-cli-detached",
        ...(posted.detail ? { detail: posted.detail } : {}),
      };
    }
    return {
      delivered: false,
      transport: "opencode",
      detail: posted.detail ?? spawned.detail ?? "OpenCode delivery failed",
    };
  }
  const sent = await sendAgyMessage(request.target.sessionId, request.text, deps);
  if (sent.delivered) {
    return { delivered: true, transport: "agy-daemon-rpc" };
  }
  return {
    delivered: false,
    transport: "agy-daemon-rpc",
    detail: sent.detail ?? "agy delivery failed",
  };
}

export async function deliverPeerMessage(
  request: {
    target: { agent: AgentKind; sessionId: string };
    text: string;
  },
  deps: PeerDeps = {},
): Promise<DeliveryResult> {
  if (deps.deliver) {
    return deps.deliver({
      target: request.target,
      text: request.text,
      rawText: request.text,
      fromPeerKey: "",
      kind: "notify",
    });
  }
  return defaultDeliver(request, deps);
}

function resolveCallerRef(
  options: { from?: string; agent?: AgentKind; sessionId?: string },
  env: NodeJS.ProcessEnv,
): { agent: AgentKind; sessionId: string } | null {
  if (options.from) {
    return parsePeerTarget(options.from);
  }
  if (options.agent && options.sessionId) {
    return { agent: options.agent, sessionId: options.sessionId };
  }
  const agyConv = env.ANTIGRAVITY_CONVERSATION_ID?.trim() || env.AGY_CONVERSATION_ID?.trim();
  if (agyConv) {
    return { agent: "agy", sessionId: agyConv };
  }
  const opencodeSession = env.OPENCODE_SESSION_ID?.trim();
  if (opencodeSession) {
    return { agent: "opencode", sessionId: opencodeSession };
  }
  return null;
}

export async function handleSend(
  options: {
    target: string;
    text: string;
    kind?: string;
    from?: string;
    agent?: AgentKind;
    sessionId?: string;
  },
  deps: PeerDeps = {},
): Promise<PeerSendResult> {
  const env = resolveEnv(deps);
  const targetRef = parsePeerTarget(options.target);
  if (!targetRef) {
    throw new Error(`Invalid peer target: ${options.target}`);
  }
  const kind = options.kind ?? "request";
  if (!MESSAGE_KINDS.has(kind)) {
    throw new Error(`Invalid message kind: ${String(kind)}`);
  }
  const callerRef = resolveCallerRef(
    { from: options.from, agent: options.agent, sessionId: options.sessionId },
    env,
  );
  if (!callerRef) {
    throw new Error("Unable to determine caller peer; pass --from <agent:id>");
  }
  if (callerRef.agent === targetRef.agent && callerRef.sessionId === targetRef.sessionId) {
    throw new Error("Cannot message your own peer");
  }
  const body = sanitizeInline(options.text);
  if (!body) {
    throw new Error("Message text must not be empty");
  }
  const targetResolved = await resolvePeer(targetRef, deps);
  if (targetResolved.error) {
    throw new Error(`Unable to verify target peer: ${targetResolved.error}`);
  }
  if (!targetResolved.found) {
    throw new Error(`Peer not found: ${targetRef.agent}:${targetRef.sessionId}`);
  }
  if (targetResolved.archived) {
    throw new Error(`Cannot message archived peer: ${targetRef.agent}:${targetRef.sessionId}`);
  }
  const targetPeer = targetResolved.peer ?? fallbackPeer(targetRef, deps, targetResolved.title);
  const callerResolved = await resolvePeer(callerRef, deps);
  const callerPeer =
    callerResolved.found && callerResolved.peer
      ? callerResolved.peer
      : fallbackPeer(callerRef, deps);
  const callerKey = callerPeer.peerKey;
  const targetKey = targetPeer.peerKey;
  const fromPeerKey = callerKey;

  const { lockPath, statePath } = statePaths(deps);
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  const cooldown = cooldownSeconds(env);
  const typedKind = kind as MessageKind;

  const planned = await withStateLock(lockPath, () => {
    const state = readState(statePath);
    state.messageLog = state.messageLog.filter((entry) => now - entry.sentAt < MESSAGE_LOG_TTL_MS);
    if (cooldown > 0) {
      const recent = state.messageLog.find(
        (entry) =>
          entry.fromPeerKey === fromPeerKey &&
          entry.toPeerKey === targetKey &&
          now - entry.sentAt < cooldown * 1000,
      );
      if (recent) {
        const waitSec = Math.max(1, Math.ceil(cooldown - (now - recent.sentAt) / 1000));
        throw new Error(
          `Message rate limit: wait ${waitSec}s before messaging '${targetKey}' again.`,
        );
      }
    }
    const pairLog = state.messageLog.filter(
      (entry) =>
        entry.kind !== "notify" &&
        ((entry.fromPeerKey === fromPeerKey && entry.toPeerKey === targetKey) ||
          (entry.fromPeerKey === targetKey && entry.toPeerKey === fromPeerKey)),
    );
    const latest = pairLog[pairLog.length - 1];
    if (typedKind === "reply") {
      if (!latest || latest.fromPeerKey !== targetKey || latest.kind === "reply") {
        throw new Error(
          `Reply loop guard: no unanswered request or delta from '${targetKey}' to reply to.`,
        );
      }
    }
    const entry = { fromPeerKey, toPeerKey: targetKey, kind: typedKind, sentAt: now };
    state.messageLog.push(entry);
    if (state.messageLog.length > MAX_MESSAGE_LOG) {
      state.messageLog = state.messageLog.slice(-MAX_MESSAGE_LOG);
    }
    writeState(statePath, state);
    return { entry };
  });

  const formatted = `[peer from=${fromPeerKey} kind=${typedKind}] ${body}`;
  let delivery: DeliveryResult;
  try {
    if (deps.deliver) {
      delivery = await deps.deliver({
        target: targetRef,
        text: formatted,
        rawText: body,
        fromPeerKey,
        kind: typedKind,
      });
    } else {
      delivery = await defaultDeliver({ target: targetRef, text: formatted }, deps);
    }
  } catch (err) {
    delivery = {
      delivered: false,
      transport: "unknown",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (!delivery.delivered) {
    await withStateLock(lockPath, () => {
      const state = readState(statePath);
      const index = state.messageLog.findIndex(
        (entry) =>
          entry.fromPeerKey === planned.entry.fromPeerKey &&
          entry.toPeerKey === planned.entry.toPeerKey &&
          entry.kind === planned.entry.kind &&
          entry.sentAt === planned.entry.sentAt,
      );
      if (index >= 0) {
        state.messageLog.splice(index, 1);
        writeState(statePath, state);
      }
    });
  }

  return {
    ok: true,
    from: fromPeerKey,
    to: targetKey,
    kind: typedKind,
    delivered: delivery.delivered,
    transport: delivery.transport,
    ...(delivery.detail ? { detail: delivery.detail } : {}),
    links: {
      from: callerPeer.link,
      to: targetPeer.link,
    },
  };
}

function safePromptArg(text: string): string {
  return text.startsWith("-") ? ` ${text}` : text;
}

export async function handleSpawn(
  options: {
    target?: string;
    agent?: AgentKind;
    text: string;
    mode?: string;
    model?: string;
    title?: string;
    from?: string;
  },
  deps: PeerDeps = {},
): Promise<PeerSpawnResult> {
  const env = resolveEnv(deps);
  const text = sanitizeInline(options.text);
  if (!text) {
    throw new Error("Spawn prompt text must not be empty");
  }
  if (options.mode && !["plan", "accept-edits", "auto"].includes(options.mode)) {
    throw new Error(`Invalid mode: ${options.mode}`);
  }
  const spawnFn = resolveSpawnDetached(deps);

  if (options.target) {
    const ref = parsePeerTarget(options.target);
    if (!ref) {
      throw new Error(`Invalid peer target: ${options.target}`);
    }
    const resolved = await resolvePeer(ref, deps);
    if (resolved.error) {
      throw new Error(`Unable to verify target peer: ${resolved.error}`);
    }
    if (!resolved.found) {
      throw new Error(`Peer not found: ${ref.agent}:${ref.sessionId}`);
    }
    if (resolved.archived) {
      throw new Error(`Cannot spawn on archived peer: ${ref.agent}:${ref.sessionId}`);
    }
    const peer = resolved.peer ?? fallbackPeer(ref, deps, resolved.title);
    if (ref.agent === "opencode") {
      if (!options.model && !options.mode) {
        const posted = await postOpenCodePrompt(ref.sessionId, text, deps);
        if (posted.delivered) {
          return {
            ok: true,
            peer,
            spawned: true,
            transport: "opencode-api",
            link: peer.link,
          };
        }
      }
      const args = ["run", "--session", ref.sessionId];
      if (options.mode === "plan") {
        args.push("--agent", "plan");
      } else {
        args.push("--auto");
      }
      if (options.model) {
        args.push("--model", options.model);
      }
      args.push(safePromptArg(text));
      const spawned = await spawnFn(env.OPENCODE_BIN || "opencode", args, deps.cwd);
      return {
        ok: spawned.ok,
        peer,
        link: peer.link,
        ...resolveSpawnResult(spawned, "opencode-cli-detached"),
      };
    }
    if (!options.mode && !options.model) {
      const sent = await sendAgyMessage(ref.sessionId, text, deps);
      return {
        ok: sent.delivered,
        peer,
        link: peer.link,
        spawned: sent.delivered,
        transport: "agy-daemon-rpc",
        ...(sent.detail ? { detail: sent.detail } : {}),
      };
    }
    const args = [
      "--conversation",
      ref.sessionId,
      "--disable-slash-commands",
      "--print-timeout",
      "0",
    ];
    if (options.mode) {
      args.push("--mode", options.mode);
    }
    if (options.model) {
      args.push("--model", options.model);
    }
    args.push("-p", safePromptArg(text));
    const spawned = await spawnFn(env.AGY_BIN || "agy", args);
    return {
      ok: spawned.ok,
      peer,
      link: peer.link,
      ...resolveSpawnResult(spawned, "agy-cli-detached"),
    };
  }

  const agent = options.agent ?? "agy";
  if (agent === "agy") {
    const args = ["--disable-slash-commands", "--print-timeout", "0"];
    if (options.mode) {
      args.push("--mode", options.mode);
    }
    if (options.model) {
      args.push("--model", options.model);
    }
    args.push("-p", safePromptArg(text));
    const spawned = await spawnFn(env.AGY_BIN || "agy", args);
    return {
      ok: spawned.ok,
      peer: null,
      ...resolveSpawnResult(spawned, "agy-cli-detached"),
      ...(spawned.ok
        ? {
            note: "New agy conversation started in the background; call peer.list to retrieve its ID and link.",
          }
        : {}),
    };
  }
  const args = ["run"];
  if (options.mode === "plan") {
    args.push("--agent", "plan");
  } else {
    args.push("--auto");
  }
  if (options.title) {
    args.push("--title", options.title);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  args.push(safePromptArg(text));
  const spawned = await spawnFn(env.OPENCODE_BIN || "opencode", args, deps.cwd);
  return {
    ok: spawned.ok,
    peer: null,
    ...resolveSpawnResult(spawned, "opencode-cli-detached"),
    ...(spawned.ok
      ? {
          note: "New OpenCode session started in the background; call peer.list to retrieve its session ID and link.",
        }
      : {}),
  };
}
