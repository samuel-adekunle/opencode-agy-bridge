import { readFileSync } from "node:fs";
import path from "node:path";
import { asNumber, asString, buildAgyLink, isRecord, sanitizeInline, truncateText } from "./config";
import {
  defaultAgyBrainDir,
  defaultAgyDaemonInfoPath,
  defaultIsPidAlive,
  type PeerDeps,
  resolveEnv,
} from "./runtime";
import type { AgyConversationInfo, DaemonEndpoint, PeerReadMessage, PeerSummary } from "./types";

export const DEFAULT_AGY_HTTP_TIMEOUT_MS = 1500;
export const DEFAULT_AGY_SEND_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseLoopbackBaseUrl(rawAddr: string): string | null {
  const candidate = rawAddr.includes("://") ? rawAddr : `http://${rawAddr}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) {
    return null;
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return null;
  }
  if (url.port) {
    if (!/^\d+$/.test(url.port)) {
      return null;
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
  }
  return url.origin;
}

export function resolveAgyDaemonEndpoint(deps: PeerDeps = {}): DaemonEndpoint | null {
  const env = resolveEnv(deps);
  const infoPath = deps.agyDaemonInfoPath ?? defaultAgyDaemonInfoPath(env);
  try {
    const raw: unknown = JSON.parse(readFileSync(infoPath, "utf8"));
    if (isRecord(raw)) {
      const pid = asNumber(raw.pid);
      const port = asNumber(raw.port);
      const csrf = asString(raw.csrfToken).trim();
      if (
        Number.isInteger(pid) &&
        pid > 0 &&
        Number.isInteger(port) &&
        port >= 1 &&
        port <= 65535 &&
        csrf &&
        defaultIsPidAlive(pid)
      ) {
        return { baseUrl: `http://127.0.0.1:${port}`, token: csrf };
      }
    }
  } catch {}
  const addr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (addr && token) {
    const baseUrl = parseLoopbackBaseUrl(addr);
    return baseUrl ? { baseUrl, token } : null;
  }
  return null;
}

async function agyConnectRpc(
  path: string,
  label: string,
  body: Record<string, unknown>,
  deps: PeerDeps = {},
  timeoutMs: number = DEFAULT_AGY_HTTP_TIMEOUT_MS,
): Promise<{ ok: true; data: unknown } | { ok: false; status?: number; error: string }> {
  const endpoint = resolveAgyDaemonEndpoint(deps);
  if (!endpoint) {
    return { ok: false, error: "Antigravity daemon endpoint unavailable" };
  }
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${endpoint.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": endpoint.token,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        status: response.status,
        error: `agy ${label} failed (${response.status}): ${text.slice(0, 200)}`,
      };
    }
    return { ok: true, data: await response.json() };
  } catch (err) {
    return {
      ok: false,
      error: `agy ${label} error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function agyRpc(
  method: string,
  body: Record<string, unknown>,
  deps: PeerDeps = {},
  timeoutMs: number = DEFAULT_AGY_HTTP_TIMEOUT_MS,
): Promise<{ ok: true; data: unknown } | { ok: false; status?: number; error: string }> {
  return agyConnectRpc(`/product.v1.ConversationService/${method}`, method, body, deps, timeoutMs);
}

async function agyLanguageServerRpc(
  method: string,
  body: Record<string, unknown>,
  deps: PeerDeps = {},
  timeoutMs: number = DEFAULT_AGY_HTTP_TIMEOUT_MS,
): Promise<{ ok: true; data: unknown } | { ok: false; status?: number; error: string }> {
  return agyConnectRpc(
    `/exa.language_server_pb.LanguageServerService/${method}`,
    method,
    body,
    deps,
    timeoutMs,
  );
}

function normalizeRunState(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (!upper) {
    return "";
  }
  if (upper === "RUN_STATE_IDLE" || upper === "IDLE") {
    return "idle";
  }
  if (upper.includes("RUNNING") || upper.includes("BUSY")) {
    return "running";
  }
  if (upper.includes("ERROR") || upper.includes("FAILED")) {
    return "error";
  }
  return upper.toLowerCase();
}

export function normalizeAgyConversation(
  raw: AgyConversationInfo,
  deps: PeerDeps = {},
): PeerSummary | null {
  const sessionId = asString(raw.id).trim();
  if (!sessionId) {
    return null;
  }
  const env = resolveEnv(deps);
  const metadata = isRecord(raw.metadata) ? raw.metadata : {};
  const annotations = isRecord(raw.annotations) ? raw.annotations : {};
  const state = isRecord(raw.state) ? raw.state : {};
  const title = asString(annotations.title).trim() || asString(state.summary).trim() || sessionId;
  const archived = annotations.archived === true;
  const updatedAt =
    asString(state.updateTime).trim() || asString(metadata.createTime).trim() || undefined;
  const summary: PeerSummary = {
    peerKey: `agy:${sessionId}`,
    agent: "agy",
    sessionId,
    title,
    runState: normalizeRunState(asString(state.runState)),
    archived,
    link: buildAgyLink(sessionId, env, deps.agyConfigPath, deps.agyInstanceId),
  };
  if (updatedAt) {
    summary.updatedAt = updatedAt;
  }
  return summary;
}

export async function listAgyPeers(
  options: { includeArchived?: boolean; limit?: number } = {},
  deps: PeerDeps = {},
): Promise<{ ok: boolean; error?: string; peers: PeerSummary[] }> {
  const res = await agyRpc("ListConversations", {}, deps);
  if (!res.ok) {
    return { ok: false, error: res.error, peers: [] };
  }
  const data = isRecord(res.data) ? res.data : {};
  const rows = Array.isArray(data.conversations)
    ? (data.conversations as AgyConversationInfo[])
    : [];
  const peers: PeerSummary[] = [];
  for (const row of rows) {
    const normalized = normalizeAgyConversation(row, deps);
    if (!normalized) {
      continue;
    }
    if (normalized.archived && !options.includeArchived) {
      continue;
    }
    peers.push(normalized);
  }
  peers.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const limit = options.limit ?? 20;
  return { ok: true, peers: peers.slice(0, Math.max(1, limit)) };
}

export async function getAgyPeer(
  sessionId: string,
  deps: PeerDeps = {},
): Promise<{
  found: boolean;
  archived: boolean;
  title: string;
  peer?: PeerSummary;
  error?: string;
}> {
  const res = await agyRpc("GetConversation", { conversationId: sessionId }, deps);
  if (!res.ok) {
    if (res.status === 404) {
      return { found: false, archived: false, title: sessionId };
    }
    return { found: false, archived: false, title: sessionId, error: res.error };
  }
  const normalized = normalizeAgyConversation(res.data as AgyConversationInfo, deps);
  if (!normalized) {
    return { found: false, archived: false, title: sessionId };
  }
  return {
    found: true,
    archived: normalized.archived,
    title: normalized.title,
    peer: normalized,
  };
}

export function extractAgyTranscriptMessages(transcriptPath: string): PeerReadMessage[] {
  let content: string;
  try {
    content = readFileSync(transcriptPath, "utf8");
  } catch {
    return [];
  }
  const messages: PeerReadMessage[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    const type = asString(parsed.type);
    const ts = asString(parsed.created_at) || undefined;
    if (type === "USER_INPUT") {
      const rawText = asString(parsed.content) || asString(parsed.text);
      const inner = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(rawText);
      const text = sanitizeInline(inner ? (inner[1] ?? "") : rawText);
      if (text) {
        messages.push({ role: "user", ...(ts ? { ts } : {}), text });
      }
    } else if (type === "PLANNER_RESPONSE") {
      const text = sanitizeInline(asString(parsed.content));
      if (text) {
        messages.push({ role: "assistant", ...(ts ? { ts } : {}), text });
      }
    }
  }
  return messages;
}

export function extractLatestAgyTranscriptModel(transcriptPath: string): string | undefined {
  let content: string;
  try {
    content = readFileSync(transcriptPath, "utf8");
  } catch {
    return undefined;
  }
  let model: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || asString(parsed.type) !== "PLANNER_RESPONSE") {
      continue;
    }
    const candidate = asString(parsed.model).trim();
    if (candidate) {
      model = candidate;
    }
  }
  return model;
}

export async function getAgyActiveCascadeConfig(
  sessionId: string,
  deps: PeerDeps = {},
): Promise<{ ok: true; config?: Record<string, unknown> } | { ok: false; error: string }> {
  const res = await agyLanguageServerRpc(
    "GetCascadeTrajectoryExecutorMetadatas",
    { cascadeId: sessionId },
    deps,
    DEFAULT_AGY_SEND_TIMEOUT_MS,
  );
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  const data = isRecord(res.data) ? res.data : {};
  const rows = Array.isArray(data.executorMetadata) ? data.executorMetadata : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!isRecord(row)) {
      continue;
    }
    const config = row.cascadeConfig;
    if (isRecord(config) && Object.keys(config).length > 0) {
      return { ok: true, config };
    }
  }
  return { ok: true };
}

export async function sendAgyMessage(
  sessionId: string,
  text: string,
  deps: PeerDeps = {},
): Promise<{ delivered: boolean; detail?: string }> {
  if (resolveAgyDaemonEndpoint(deps) === null) {
    return { delivered: false, detail: "Antigravity daemon endpoint unavailable" };
  }
  const configRes = await getAgyActiveCascadeConfig(sessionId, deps);
  if (!configRes.ok) {
    return {
      delivered: false,
      detail: `Unable to read active agy cascade config: ${configRes.error}`,
    };
  }
  let cascadeConfig = configRes.config;
  if (!cascadeConfig) {
    const safeSessionId = validateBrainSessionId(sessionId);
    const env = resolveEnv(deps);
    const brainDir = deps.agyBrainDir ?? defaultAgyBrainDir(env);
    const transcriptPath = path.join(
      brainDir,
      safeSessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const model = extractLatestAgyTranscriptModel(transcriptPath);
    if (model) {
      cascadeConfig = { plannerConfig: { modelName: model } };
    }
  }
  const body: Record<string, unknown> = {
    cascadeId: sessionId,
    items: [{ text }],
  };
  if (cascadeConfig) {
    body.cascadeConfig = cascadeConfig;
  }
  const res = await agyLanguageServerRpc(
    "SendUserCascadeMessage",
    body,
    deps,
    DEFAULT_AGY_SEND_TIMEOUT_MS,
  );
  if (!res.ok) {
    return { delivered: false, detail: res.error };
  }
  return { delivered: true };
}

function validateBrainSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid agy conversation id: ${sessionId}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid agy conversation id: ${sessionId}`);
  }
  return trimmed;
}

export async function readAgyMessages(
  sessionId: string,
  options: { limit?: number; maxChars?: number } = {},
  deps: PeerDeps = {},
): Promise<{ messages: PeerReadMessage[]; total: number }> {
  const safeSessionId = validateBrainSessionId(sessionId);
  const env = resolveEnv(deps);
  const brainDir = deps.agyBrainDir ?? defaultAgyBrainDir(env);
  const transcriptPath = path.join(
    brainDir,
    safeSessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  const all = extractAgyTranscriptMessages(transcriptPath);
  const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
  const maxChars = Math.max(50, Math.min(options.maxChars ?? 800, 4000));
  const tail = all.slice(-limit).map((msg) => ({
    ...msg,
    text: truncateText(msg.text, maxChars),
  }));
  return { messages: tail, total: all.length };
}
