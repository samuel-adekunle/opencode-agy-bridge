import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  asNumber,
  asString,
  buildAgyLink,
  isRecord,
  readBridgeConfig,
  sanitizeInline,
  truncateText,
} from "./config";
import {
  defaultAgyBrainDir,
  defaultAgyDaemonInfoPath,
  defaultAgyProjectsDir,
  defaultAgySettingsPath,
  defaultIsPidAlive,
  type PeerDeps,
  resolveEnv,
} from "./runtime";
import type { AgyConversationInfo, DaemonEndpoint, PeerReadMessage, PeerSummary } from "./types";

export const DEFAULT_AGY_HTTP_TIMEOUT_MS = 1500;
export const DEFAULT_AGY_SEND_TIMEOUT_MS = 10_000;
export const DEFAULT_AGY_PROJECT_ID = "default-cli-project";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const IGNORED_PROJECT_IDS = new Set([DEFAULT_AGY_PROJECT_ID, "outside-of-project"]);

const AGY_MODEL_DISPLAY_MAP: Readonly<Record<string, string>> = {
  "orchestrator (neon)": "gemini-pro-orchestrator-neon",
  "orchestrator (carbon)": "gemini-pro-orchestrator",
  "gemini neon (high)": "gemini-4-neon-high",
  "gemini neon (xhigh)": "gemini-4-neon-xhigh",
  "gemini neon (medium)": "gemini-4-neon-medium",
  "gemini neon (low)": "gemini-4-neon-low",
  "gemini helium (high)": "gemini-helium-high",
  "gemini helium (xhigh)": "gemini-helium-xhigh",
  "gemini helium (medium)": "gemini-helium-medium",
  "gemini helium (low)": "gemini-helium-low",
  "gemini hydrogen (high)": "gemini-4-hydrogen-high",
  "gemini hydrogen (xhigh)": "gemini-4-hydrogen-xhigh",
  "gemini hydrogen (medium)": "gemini-4-hydrogen-medium",
  "gemini hydrogen (low)": "gemini-4-hydrogen-low",
  "gemini carbon (high)": "gemini-4-carbon-high",
  "gemini carbon (medium)": "gemini-4-carbon-medium",
  "gemini carbon (low)": "gemini-4-carbon-low",
  "claude opus 5.5 (high)": "claude-opus-5-5-high",
  "claude opus 5.5 (medium)": "claude-opus-5-5-medium",
  "claude opus 5.5 (low)": "claude-opus-5-5-low",
  "claude sonnet 5.5 (high)": "claude-sonnet-5-5-high",
  "claude sonnet 5.5 (medium)": "claude-sonnet-5-5-medium",
  "claude sonnet 5.5 (low)": "claude-sonnet-5-5-low",
};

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
  const projectId = asString(metadata.projectId).trim();
  const archived = annotations.archived === true;
  const updatedAt =
    asString(state.updateTime).trim() || asString(metadata.createTime).trim() || undefined;
  const summary: PeerSummary = {
    peerKey: `agy:${sessionId}`,
    agent: "agy",
    sessionId,
    title,
    ...(projectId ? { projectId } : {}),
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

function extractFolderPathFromUri(rawUri: string): string | null {
  try {
    const parsed = new URL(rawUri);
    if (parsed.protocol !== "file:") {
      return null;
    }
    return path.resolve(fileURLToPath(parsed));
  } catch {
    return null;
  }
}

export function resolveAgyProjectId(
  options: { projectId?: string; cwd?: string } = {},
  deps: PeerDeps = {},
): string {
  const explicit = options.projectId?.trim();
  if (explicit) {
    return explicit;
  }
  const env = resolveEnv(deps);
  const cwd = options.cwd?.trim();
  if (cwd) {
    const normCwd = path.resolve(cwd);
    const projectsDir = deps.agyProjectsDir ?? defaultAgyProjectsDir(env);
    let bestId = "";
    let bestLen = -1;
    try {
      const entries = readdirSync(projectsDir);
      for (const entry of entries) {
        if (!entry.endsWith(".json")) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(path.join(projectsDir, entry), "utf8"));
        } catch {
          continue;
        }
        if (!isRecord(parsed)) {
          continue;
        }
        const id = asString(parsed.id).trim();
        if (!id || IGNORED_PROJECT_IDS.has(id)) {
          continue;
        }
        const projectResources = isRecord(parsed.projectResources) ? parsed.projectResources : {};
        const resources = Array.isArray(projectResources.resources)
          ? projectResources.resources
          : [];
        for (const item of resources) {
          if (!isRecord(item)) {
            continue;
          }
          const gitFolder = isRecord(item.gitFolder) ? item.gitFolder : {};
          const uri = asString(item.folderUri).trim() || asString(gitFolder.folderUri).trim();
          if (!uri) {
            continue;
          }
          const normFolder = extractFolderPathFromUri(uri);
          if (!normFolder) {
            continue;
          }
          const prefix = normFolder.endsWith(path.sep) ? normFolder : `${normFolder}${path.sep}`;
          if (normCwd === normFolder || normCwd.startsWith(prefix)) {
            if (normFolder.length > bestLen) {
              bestLen = normFolder.length;
              bestId = id;
            }
          }
        }
      }
    } catch {}
    if (bestId) {
      return bestId;
    }
  }
  const fromEnv = env.AGY_DEFAULT_PROJECT_ID?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const fromConfig = readBridgeConfig(
    env,
    env.OPENCODE_AGY_BRIDGE_CONFIG?.trim(),
  ).defaultAgyProjectId;
  if (fromConfig) {
    return fromConfig;
  }
  return DEFAULT_AGY_PROJECT_ID;
}

export function mapAgyModelDisplayName(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const mapped = AGY_MODEL_DISPLAY_MAP[trimmed.toLowerCase()];
  if (mapped) {
    return mapped;
  }
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

export function resolveAgyDefaultModel(deps: PeerDeps = {}): string | undefined {
  const env = resolveEnv(deps);
  const fromEnv = env.AGY_DEFAULT_MODEL?.trim();
  if (fromEnv) {
    return mapAgyModelDisplayName(fromEnv) ?? fromEnv;
  }
  const fromConfig = readBridgeConfig(env, env.OPENCODE_AGY_BRIDGE_CONFIG?.trim()).defaultAgyModel;
  if (fromConfig) {
    return mapAgyModelDisplayName(fromConfig) ?? fromConfig;
  }
  const settingsPath = deps.agySettingsPath ?? defaultAgySettingsPath(env);
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (isRecord(parsed)) {
      return mapAgyModelDisplayName(asString(parsed.model));
    }
  } catch {}
  return undefined;
}

export function formatAgyModePrompt(text: string, mode?: string): string {
  if (mode === "plan") {
    return /^\/plan(?:\s|$)/.test(text.trimStart()) ? text : `/plan ${text}`;
  }
  return text;
}

export async function updateAgyConversation(
  conversationId: string,
  annotations: Record<string, unknown>,
  deps: PeerDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  const res = await agyRpc(
    "UpdateConversation",
    { conversationId, annotations },
    deps,
    DEFAULT_AGY_SEND_TIMEOUT_MS,
  );
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return { ok: true };
}

export async function createAgyConversation(
  options: {
    prompt: string;
    title?: string;
    model?: string;
    mode?: string;
    projectId?: string;
    cwd?: string;
    tags?: string[];
    hidden?: boolean;
  },
  deps: PeerDeps = {},
): Promise<{ ok: true; peer: PeerSummary; detail?: string } | { ok: false; error: string }> {
  if (resolveAgyDaemonEndpoint(deps) === null) {
    return { ok: false, error: "Antigravity daemon endpoint unavailable" };
  }
  const projectId = resolveAgyProjectId(
    { projectId: options.projectId, cwd: options.cwd ?? deps.cwd },
    deps,
  );
  const model = options.model?.trim() || resolveAgyDefaultModel(deps);
  const tags = options.tags?.map((tag) => tag.trim()).filter(Boolean);
  const formattedPrompt = formatAgyModePrompt(options.prompt, options.mode);
  const body: Record<string, unknown> = {
    projectId,
  };
  if (options.hidden !== true) {
    body.prompt = [{ text: formattedPrompt }];
  }
  const title = options.title?.trim();
  if (title) {
    body.title = title;
  }
  if (model) {
    body.model = model;
  }
  if (tags && tags.length > 0) {
    body.tags = tags;
  }
  const res = await agyRpc("CreateConversation", body, deps, DEFAULT_AGY_SEND_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  const rawConv =
    isRecord(res.data) && isRecord(res.data.conversation)
      ? (res.data.conversation as AgyConversationInfo)
      : (res.data as AgyConversationInfo);
  const peer = normalizeAgyConversation(rawConv, deps);
  if (!peer) {
    return { ok: false, error: "agy CreateConversation returned no conversation id" };
  }
  if (options.hidden === true) {
    const annotations: Record<string, unknown> = { archived: true };
    if (tags && tags.length > 0) {
      annotations.tags = tags;
    }
    const archiveRes = await updateAgyConversation(peer.sessionId, annotations, deps);
    if (!archiveRes.ok) {
      return {
        ok: false,
        error: `Conversation created, but failed to archive before launch: ${archiveRes.error ?? "unknown error"}`,
      };
    }
    peer.archived = true;
    const sendBody: Record<string, unknown> = {
      cascadeId: peer.sessionId,
      items: [{ text: formattedPrompt }],
    };
    if (model) {
      sendBody.cascadeConfig = { plannerConfig: { modelName: model } };
    }
    const sendRes = await agyLanguageServerRpc(
      "SendUserCascadeMessage",
      sendBody,
      deps,
      DEFAULT_AGY_SEND_TIMEOUT_MS,
    );
    if (!sendRes.ok) {
      return {
        ok: false,
        error: `Conversation archived, but failed to send initial prompt: ${sendRes.error}`,
      };
    }
    peer.runState = "running";
  }
  return { ok: true, peer };
}

export async function sendAgyMessage(
  sessionId: string,
  text: string,
  deps: PeerDeps = {},
  options: { model?: string; mode?: string } = {},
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
  const requestedModel = options.model?.trim();
  let cascadeConfig = configRes.config;
  if (requestedModel) {
    const plannerConfig =
      cascadeConfig && isRecord(cascadeConfig.plannerConfig) ? cascadeConfig.plannerConfig : {};
    if (asString(plannerConfig.modelName).trim() !== requestedModel) {
      cascadeConfig = { plannerConfig: { modelName: requestedModel } };
    }
  } else if (!cascadeConfig) {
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
    items: [{ text: formatAgyModePrompt(text, options.mode) }],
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
