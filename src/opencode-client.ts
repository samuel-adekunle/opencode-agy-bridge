import { readFileSync } from "node:fs";
import {
  asNumber,
  asString,
  buildOpenCodeLink,
  isRecord,
  sanitizeInline,
  truncateText,
} from "./config";
import {
  defaultIsPidAlive,
  defaultOpenCodeServiceInfoPaths,
  type PeerDeps,
  resolveEnv,
} from "./runtime";
import type { OpenCodeSessionRecord, PeerReadMessage, PeerSummary, ServiceEndpoint } from "./types";

export const DEFAULT_OPENCODE_HTTP_TIMEOUT_MS = 1500;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseLoopbackBaseUrl(raw: string): string | null {
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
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

function endpointFromRecord(
  raw: Record<string, unknown>,
  isPidAlive: (pid: number) => boolean,
): ServiceEndpoint | null {
  const password = asString(raw.password).trim();
  if (!password) {
    return null;
  }
  const pid = asNumber(raw.pid);
  if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
    return null;
  }
  const rawUrl = asString(raw.url).trim();
  if (rawUrl) {
    const baseUrl = parseLoopbackBaseUrl(rawUrl);
    if (baseUrl) {
      return { baseUrl, username: "opencode", password };
    }
  }
  const urls = Array.isArray(raw.urls) ? raw.urls : [];
  for (const candidate of urls) {
    const baseUrl = parseLoopbackBaseUrl(asString(candidate).trim());
    if (baseUrl) {
      return { baseUrl, username: "opencode", password };
    }
  }
  const host = asString(raw.hostname).trim() || "127.0.0.1";
  const port = asNumber(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const baseUrl = parseLoopbackBaseUrl(`${host}:${port}`);
  return baseUrl ? { baseUrl, username: "opencode", password } : null;
}

export function resolveOpenCodeEndpoint(deps: PeerDeps = {}): ServiceEndpoint | null {
  const env = resolveEnv(deps);
  const envUrl = env.OPENCODE_SERVER_URL?.trim();
  const envPassword = env.OPENCODE_SERVER_PASSWORD?.trim();
  if (envUrl && envPassword) {
    const baseUrl = parseLoopbackBaseUrl(envUrl);
    if (baseUrl) {
      return { baseUrl, username: "opencode", password: envPassword };
    }
  }
  const paths = deps.opencodeServiceInfoPaths ?? defaultOpenCodeServiceInfoPaths(env);
  for (const filePath of paths) {
    try {
      const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (!isRecord(raw)) {
        continue;
      }
      const endpoint = endpointFromRecord(raw, defaultIsPidAlive);
      if (endpoint) {
        return endpoint;
      }
    } catch {}
  }
  return null;
}

function authHeaders(endpoint: ServiceEndpoint): Record<string, string> {
  const token = Buffer.from(`${endpoint.username}:${endpoint.password}`, "utf8").toString("base64");
  return { Authorization: `Basic ${token}` };
}

function extractData(raw: unknown): unknown {
  if (isRecord(raw) && "data" in raw) {
    return raw.data;
  }
  return raw;
}

function normalizeRunState(rec: Record<string, unknown>, active: boolean | undefined): string {
  if (active === true) {
    return "running";
  }
  if (active === false) {
    return "idle";
  }
  const time = isRecord(rec.time) ? rec.time : {};
  const busy = asNumber(time.busy);
  const idle = asNumber(time.idle);
  if (Number.isFinite(busy) && busy > 0 && (!Number.isFinite(idle) || busy > idle)) {
    return "running";
  }
  return "idle";
}

export function normalizeOpenCodeSession(
  raw: OpenCodeSessionRecord,
  options: { active?: boolean; fallbackId?: string } = {},
  deps: PeerDeps = {},
): PeerSummary | null {
  const rec = isRecord(raw) ? (raw as Record<string, unknown>) : {};
  const env = resolveEnv(deps);
  const sessionId = asString(rec.id).trim() || options.fallbackId?.trim() || "";
  if (!sessionId) {
    return null;
  }
  const time = isRecord(rec.time) ? rec.time : {};
  const archivedAt = asNumber(time.archived);
  const archived = rec.archived === true || (Number.isFinite(archivedAt) && archivedAt > 0);
  const updatedMs = asNumber(time.updated);
  const updatedAt = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : undefined;
  const summary: PeerSummary = {
    peerKey: `opencode:${sessionId}`,
    agent: "opencode",
    sessionId,
    title: asString(rec.title).trim() || sessionId,
    runState: normalizeRunState(rec, options.active),
    archived,
    link: buildOpenCodeLink(sessionId, env, deps.opencodeUrl),
  };
  if (updatedAt) {
    summary.updatedAt = updatedAt;
  }
  return summary;
}

async function opencodeGet(
  path: string,
  deps: PeerDeps = {},
): Promise<{ ok: true; data: unknown } | { ok: false; status?: number; error: string }> {
  const endpoint = resolveOpenCodeEndpoint(deps);
  if (!endpoint) {
    return { ok: false, error: "OpenCode service endpoint unavailable" };
  }
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${endpoint.baseUrl}${path}`, {
      method: "GET",
      headers: authHeaders(endpoint),
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_OPENCODE_HTTP_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        status: response.status,
        error: `OpenCode ${path} failed (${response.status}): ${text.slice(0, 200)}`,
      };
    }
    return { ok: true, data: extractData(await response.json()) };
  } catch (err) {
    return {
      ok: false,
      error: `OpenCode ${path} error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function listOpenCodePeers(
  options: { includeArchived?: boolean; limit?: number } = {},
  deps: PeerDeps = {},
): Promise<{ ok: boolean; error?: string; peers: PeerSummary[] }> {
  const res = await opencodeGet("/api/session", deps);
  if (!res.ok) {
    return { ok: false, error: res.error, peers: [] };
  }
  const rows = Array.isArray(res.data) ? (res.data as OpenCodeSessionRecord[]) : [];
  const activeMap = new Map<string, boolean>();
  const activeRes = await opencodeGet("/api/session/active", deps);
  if (activeRes.ok && isRecord(activeRes.data)) {
    for (const [id, status] of Object.entries(activeRes.data)) {
      const type = isRecord(status) ? asString(status.type) : asString(status);
      activeMap.set(id, type === "running" || type === "busy");
    }
  }
  const peers: PeerSummary[] = [];
  for (const row of rows) {
    const id = isRecord(row) ? asString(row.id).trim() : "";
    const normalized = normalizeOpenCodeSession(
      row,
      { active: id ? activeMap.get(id) : undefined },
      deps,
    );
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

export async function getOpenCodePeer(
  sessionId: string,
  deps: PeerDeps = {},
): Promise<{
  found: boolean;
  archived: boolean;
  title: string;
  peer?: PeerSummary;
  error?: string;
}> {
  const res = await opencodeGet(`/api/session/${encodeURIComponent(sessionId)}`, deps);
  if (!res.ok) {
    if (res.status === 404) {
      return { found: false, archived: false, title: sessionId };
    }
    return { found: false, archived: false, title: sessionId, error: res.error };
  }
  const rec = isRecord(res.data) ? (res.data as OpenCodeSessionRecord) : {};
  const activeMap = await opencodeGet("/api/session/active", deps);
  let active: boolean | undefined;
  if (activeMap.ok && isRecord(activeMap.data)) {
    const status = activeMap.data[sessionId];
    if (status !== undefined) {
      const type = isRecord(status) ? asString(status.type) : asString(status);
      active = type === "running" || type === "busy";
    }
  }
  const normalized = normalizeOpenCodeSession(rec, { active, fallbackId: sessionId }, deps);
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

function messageText(rec: Record<string, unknown>, type: string): string {
  if (type === "user") {
    const direct = asString(rec.text);
    if (direct) {
      return sanitizeInline(direct);
    }
  }
  const content = Array.isArray(rec.content) ? rec.content : [];
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) {
      continue;
    }
    if (asString(part.type) === "text") {
      const text = asString(part.text);
      if (text) {
        parts.push(text);
      }
    }
  }
  if (parts.length > 0) {
    return sanitizeInline(parts.join("\n"));
  }
  return "";
}

function extractOpenCodeMessages(rows: unknown[]): PeerReadMessage[] {
  const entries: Array<{ message: PeerReadMessage; created: number | null; index: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isRecord(row)) {
      continue;
    }
    const type = asString(row.type);
    if (type !== "user" && type !== "assistant") {
      continue;
    }
    const text = messageText(row, type);
    if (!text) {
      continue;
    }
    const time = isRecord(row.time) ? row.time : {};
    const created = asNumber(time.created);
    const hasCreated = Number.isFinite(created);
    const message: PeerReadMessage = { role: type, text };
    if (hasCreated) {
      message.ts = new Date(created).toISOString();
    }
    entries.push({ message, created: hasCreated ? created : null, index: i });
  }
  if (entries.length > 1 && entries.every((entry) => entry.created !== null)) {
    entries.sort((a, b) => (a.created as number) - (b.created as number) || a.index - b.index);
  }
  return entries.map((entry) => entry.message);
}

export async function readOpenCodeMessages(
  sessionId: string,
  options: { limit?: number; maxChars?: number } = {},
  deps: PeerDeps = {},
): Promise<{ messages: PeerReadMessage[]; total: number; error?: string }> {
  const res = await opencodeGet(`/api/session/${encodeURIComponent(sessionId)}/message`, deps);
  if (!res.ok) {
    return { messages: [], total: 0, error: res.error };
  }
  const rows = Array.isArray(res.data) ? res.data : [];
  const all = extractOpenCodeMessages(rows);
  const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
  const maxChars = Math.max(50, Math.min(options.maxChars ?? 800, 4000));
  const tail = all.slice(-limit).map((msg) => ({
    ...msg,
    text: truncateText(msg.text, maxChars),
  }));
  return { messages: tail, total: all.length };
}

export async function postOpenCodePrompt(
  sessionId: string,
  text: string,
  deps: PeerDeps = {},
): Promise<{ delivered: boolean; detail?: string }> {
  const endpoint = resolveOpenCodeEndpoint(deps);
  if (!endpoint) {
    return { delivered: false, detail: "OpenCode service endpoint unavailable" };
  }
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(
      `${endpoint.baseUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: "POST",
        headers: {
          ...authHeaders(endpoint),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text }),
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        delivered: false,
        detail: `OpenCode prompt failed (${response.status}): ${body.slice(0, 200)}`,
      };
    }
    await response.body?.cancel().catch(() => {});
    return { delivered: true };
  } catch (err) {
    return {
      delivered: false,
      detail: `OpenCode prompt error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
