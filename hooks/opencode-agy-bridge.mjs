#!/usr/bin/env node

// src/agy.ts
import { readdirSync, readFileSync as readFileSync2 } from "node:fs";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/config.ts
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
var DEFAULT_AGY_CONFIG_PATH = path.join(os.homedir(), ".gemini", "config", "config.json");
var DEFAULT_BRIDGE_CONFIG_PATH = path.join(os.homedir(), ".config", "opencode-agy-bridge", "config.json");
function readBridgeConfig(env = process.env, configPath = env.OPENCODE_AGY_BRIDGE_CONFIG?.trim() || DEFAULT_BRIDGE_CONFIG_PATH) {
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isRecord(raw)) {
      return {};
    }
    const config = {};
    const opencodeUrl = asString(raw.opencodeUrl).trim();
    const agyInstanceId = asString(raw.agyInstanceId).trim();
    const defaultAgyProjectId = asString(raw.defaultAgyProjectId).trim();
    const defaultAgyModel = asString(raw.defaultAgyModel).trim();
    if (opencodeUrl) {
      config.opencodeUrl = opencodeUrl;
    }
    if (agyInstanceId) {
      config.agyInstanceId = agyInstanceId;
    }
    if (defaultAgyProjectId) {
      config.defaultAgyProjectId = defaultAgyProjectId;
    }
    if (defaultAgyModel) {
      config.defaultAgyModel = defaultAgyModel;
    }
    return config;
  } catch {
    return {};
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asString(value) {
  return typeof value === "string" ? value : "";
}
function asNumber(value) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : NaN;
}
function parsePeerTarget(raw) {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("agy:")) {
    const sessionId = trimmed.slice(4).trim();
    return sessionId ? { agent: "agy", sessionId } : null;
  }
  if (trimmed.startsWith("opencode:")) {
    const sessionId = trimmed.slice(9).trim();
    return sessionId ? { agent: "opencode", sessionId } : null;
  }
  if (trimmed.startsWith("ses_")) {
    return { agent: "opencode", sessionId: trimmed };
  }
  return { agent: "agy", sessionId: trimmed };
}
function formatPeerKey(agent, sessionId) {
  return `${agent}:${sessionId}`;
}
function resolveAgyInstanceId(env = process.env, configPath = DEFAULT_AGY_CONFIG_PATH, explicitInstanceId) {
  const fromEnv = env.AGY_REMOTE_INSTANCE_ID?.trim() || env.OPENCODE_AGY_BRIDGE_AGY_INSTANCE_ID?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const fromExplicit = explicitInstanceId?.trim();
  if (fromExplicit) {
    return fromExplicit;
  }
  const fromBridgeConfig = readBridgeConfig(env, env.OPENCODE_AGY_BRIDGE_CONFIG?.trim());
  if (fromBridgeConfig.agyInstanceId) {
    return fromBridgeConfig.agyInstanceId;
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    if (isRecord(raw) && isRecord(raw.userSettings)) {
      const settings = raw.userSettings;
      const configured = asString(settings.cliRemoteControlHostname).trim() || asString(settings.remoteControlHostname).trim();
      if (configured) {
        return configured;
      }
    }
  } catch {}
  return os.hostname();
}
function buildAgyLink(conversationId, env = process.env, configPath = DEFAULT_AGY_CONFIG_PATH, explicitInstanceId) {
  const instanceId = resolveAgyInstanceId(env, configPath, explicitInstanceId);
  return `https://antigravity.google.com/remote/r/${encodeURIComponent(instanceId)}/c/${encodeURIComponent(conversationId)}`;
}
function buildOpenCodeLink(sessionId, env = process.env, explicitBaseUrl) {
  const config = readBridgeConfig(env, env.OPENCODE_AGY_BRIDGE_CONFIG?.trim());
  const base = explicitBaseUrl?.trim() || env.OPENCODE_AGY_BRIDGE_OPENCODE_URL?.trim() || config.opencodeUrl || env.OPENCODE_PUBLIC_URL?.trim() || "http://127.0.0.1:49374";
  return `${base.replace(/\/+$/, "")}/?session=${encodeURIComponent(sessionId)}`;
}
function sanitizeInline(raw) {
  let out = "";
  const normalized = raw.replace(/\r\n?/g, `
`);
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === `
` || ch === "\t") {
      out += ch === "\t" ? " " : ch;
    } else if (code <= 31 || code === 127) {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out.split(`
`).map((line) => line.replace(/[ \t]+/g, " ").trimEnd()).join(`
`).replace(/\n{3,}/g, `

`).trim();
}
function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

// src/runtime.ts
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
function resolveEnv(deps = {}) {
  return deps.env ?? process.env;
}
function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function resolveExecutable(command, env) {
  if (command.includes("/")) {
    try {
      const stat = statSync(command);
      if (!stat.isFile()) {
        return null;
      }
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(path2.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path2.join(dir, command);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) {
        continue;
      }
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}
async function spawnDetached(command, args, cwd, env = process.env) {
  const resolved = resolveExecutable(command, env);
  if (!resolved) {
    return { ok: false, detail: `command not found or not executable: ${command}` };
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn(resolved, args, {
        detached: true,
        stdio: "ignore",
        cwd,
        env
      });
      child.once("error", (err) => {
        finish({ ok: false, detail: err instanceof Error ? err.message : String(err) });
      });
      child.once("spawn", () => {
        child.unref();
        finish({ ok: true });
      });
    } catch (err) {
      finish({ ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  });
}
function resolveSpawnDetached(deps = {}) {
  if (deps.spawnDetached) {
    return deps.spawnDetached;
  }
  const env = resolveEnv(deps);
  return (command, args, cwd) => spawnDetached(command, args, cwd, env);
}
function resolveSpawnResult(result, transport) {
  if (result.ok) {
    return { spawned: true, transport };
  }
  return {
    spawned: false,
    transport,
    ...result.detail ? { detail: result.detail } : {}
  };
}
function defaultStateDir(env = process.env) {
  const configured = env.OPENCODE_AGY_BRIDGE_STATE_DIR?.trim();
  if (configured) {
    return configured;
  }
  return path2.join(os2.homedir(), ".local", "state", "opencode-agy-bridge");
}
function defaultAgyBrainDir(env = process.env) {
  const configured = env.AGY_BRAIN_DIR?.trim();
  if (configured) {
    return configured;
  }
  return path2.join(os2.homedir(), ".gemini", "antigravity-cli", "brain");
}
function defaultAgyDaemonInfoPath(env = process.env) {
  const configured = env.ANTIGRAVITY_DAEMON_INFO_PATH?.trim();
  if (configured) {
    return configured;
  }
  return path2.join(os2.homedir(), ".gemini", "antigravity-cli", "daemon", "cli-server.json");
}
function defaultAgyProjectsDir(env = process.env) {
  const configured = env.AGY_PROJECTS_DIR?.trim();
  if (configured) {
    return configured;
  }
  return path2.join(os2.homedir(), ".gemini", "config", "projects");
}
function defaultAgySettingsPath(env = process.env) {
  const configured = env.AGY_SETTINGS_PATH?.trim();
  if (configured) {
    return configured;
  }
  return path2.join(os2.homedir(), ".gemini", "antigravity-cli", "settings.json");
}
function defaultOpenCodeServiceInfoPaths(env = process.env) {
  const configured = env.OPENCODE_SERVICE_INFO_PATH?.trim();
  if (configured) {
    return [configured];
  }
  return [
    path2.join(os2.homedir(), ".local", "state", "opencode", "service.json"),
    path2.join(os2.homedir(), ".config", "opencode", "service.json")
  ];
}

// src/agy.ts
var DEFAULT_AGY_HTTP_TIMEOUT_MS = 1500;
var DEFAULT_AGY_SEND_TIMEOUT_MS = 1e4;
var DEFAULT_AGY_PROJECT_ID = "default-cli-project";
var LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
var IGNORED_PROJECT_IDS = new Set([DEFAULT_AGY_PROJECT_ID, "outside-of-project"]);
var AGY_MODEL_DISPLAY_MAP = {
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
  "claude sonnet 5.5 (low)": "claude-sonnet-5-5-low"
};
function parseLoopbackBaseUrl(rawAddr) {
  const candidate = rawAddr.includes("://") ? rawAddr : `http://${rawAddr}`;
  let url;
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
function resolveAgyDaemonEndpoint(deps = {}) {
  const env = resolveEnv(deps);
  const infoPath = deps.agyDaemonInfoPath ?? defaultAgyDaemonInfoPath(env);
  try {
    const raw = JSON.parse(readFileSync2(infoPath, "utf8"));
    if (isRecord(raw)) {
      const pid = asNumber(raw.pid);
      const port = asNumber(raw.port);
      const csrf = asString(raw.csrfToken).trim();
      if (Number.isInteger(pid) && pid > 0 && Number.isInteger(port) && port >= 1 && port <= 65535 && csrf && defaultIsPidAlive(pid)) {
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
async function agyConnectRpc(path4, label, body, deps = {}, timeoutMs = DEFAULT_AGY_HTTP_TIMEOUT_MS) {
  const endpoint = resolveAgyDaemonEndpoint(deps);
  if (!endpoint) {
    return { ok: false, error: "Antigravity daemon endpoint unavailable" };
  }
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${endpoint.baseUrl}${path4}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": endpoint.token
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        status: response.status,
        error: `agy ${label} failed (${response.status}): ${text.slice(0, 200)}`
      };
    }
    return { ok: true, data: await response.json() };
  } catch (err) {
    return {
      ok: false,
      error: `agy ${label} error: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}
async function agyRpc(method, body, deps = {}, timeoutMs = DEFAULT_AGY_HTTP_TIMEOUT_MS) {
  return agyConnectRpc(`/product.v1.ConversationService/${method}`, method, body, deps, timeoutMs);
}
async function agyLanguageServerRpc(method, body, deps = {}, timeoutMs = DEFAULT_AGY_HTTP_TIMEOUT_MS) {
  return agyConnectRpc(`/exa.language_server_pb.LanguageServerService/${method}`, method, body, deps, timeoutMs);
}
function normalizeRunState(raw) {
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
function normalizeAgyConversation(raw, deps = {}) {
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
  const updatedAt = asString(state.updateTime).trim() || asString(metadata.createTime).trim() || undefined;
  const summary = {
    peerKey: `agy:${sessionId}`,
    agent: "agy",
    sessionId,
    title,
    ...projectId ? { projectId } : {},
    runState: normalizeRunState(asString(state.runState)),
    archived,
    link: buildAgyLink(sessionId, env, deps.agyConfigPath, deps.agyInstanceId)
  };
  if (updatedAt) {
    summary.updatedAt = updatedAt;
  }
  return summary;
}
async function listAgyPeers(options = {}, deps = {}) {
  const res = await agyRpc("ListConversations", {}, deps);
  if (!res.ok) {
    return { ok: false, error: res.error, peers: [] };
  }
  const data = isRecord(res.data) ? res.data : {};
  const rows = Array.isArray(data.conversations) ? data.conversations : [];
  const peers = [];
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
async function getAgyPeer(sessionId, deps = {}) {
  const res = await agyRpc("GetConversation", { conversationId: sessionId }, deps);
  if (!res.ok) {
    if (res.status === 404) {
      return { found: false, archived: false, title: sessionId };
    }
    return { found: false, archived: false, title: sessionId, error: res.error };
  }
  const normalized = normalizeAgyConversation(res.data, deps);
  if (!normalized) {
    return { found: false, archived: false, title: sessionId };
  }
  return {
    found: true,
    archived: normalized.archived,
    title: normalized.title,
    peer: normalized
  };
}
function extractAgyTranscriptMessages(transcriptPath) {
  let content;
  try {
    content = readFileSync2(transcriptPath, "utf8");
  } catch {
    return [];
  }
  const messages = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed;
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
      const text = sanitizeInline(inner ? inner[1] ?? "" : rawText);
      if (text) {
        messages.push({ role: "user", ...ts ? { ts } : {}, text });
      }
    } else if (type === "PLANNER_RESPONSE") {
      const text = sanitizeInline(asString(parsed.content));
      if (text) {
        messages.push({ role: "assistant", ...ts ? { ts } : {}, text });
      }
    }
  }
  return messages;
}
function extractLatestAgyTranscriptModel(transcriptPath) {
  let content;
  try {
    content = readFileSync2(transcriptPath, "utf8");
  } catch {
    return;
  }
  let model;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed;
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
async function getAgyActiveCascadeConfig(sessionId, deps = {}) {
  const res = await agyLanguageServerRpc("GetCascadeTrajectoryExecutorMetadatas", { cascadeId: sessionId }, deps, DEFAULT_AGY_SEND_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  const data = isRecord(res.data) ? res.data : {};
  const rows = Array.isArray(data.executorMetadata) ? data.executorMetadata : [];
  for (let i = rows.length - 1;i >= 0; i--) {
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
function extractFolderPathFromUri(rawUri) {
  try {
    const parsed = new URL(rawUri);
    if (parsed.protocol !== "file:") {
      return null;
    }
    return path3.resolve(fileURLToPath(parsed));
  } catch {
    return null;
  }
}
function resolveAgyProjectId(options = {}, deps = {}) {
  const explicit = options.projectId?.trim();
  if (explicit) {
    return explicit;
  }
  const env = resolveEnv(deps);
  const cwd = options.cwd?.trim();
  if (cwd) {
    const normCwd = path3.resolve(cwd);
    const projectsDir = deps.agyProjectsDir ?? defaultAgyProjectsDir(env);
    let bestId = "";
    let bestLen = -1;
    try {
      const entries = readdirSync(projectsDir);
      for (const entry of entries) {
        if (!entry.endsWith(".json")) {
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(readFileSync2(path3.join(projectsDir, entry), "utf8"));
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
        const resources = Array.isArray(projectResources.resources) ? projectResources.resources : [];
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
          const prefix = normFolder.endsWith(path3.sep) ? normFolder : `${normFolder}${path3.sep}`;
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
  const fromConfig = readBridgeConfig(env, env.OPENCODE_AGY_BRIDGE_CONFIG?.trim()).defaultAgyProjectId;
  if (fromConfig) {
    return fromConfig;
  }
  return DEFAULT_AGY_PROJECT_ID;
}
function mapAgyModelDisplayName(raw) {
  const trimmed = raw.trim();
  if (!trimmed) {
    return;
  }
  const mapped = AGY_MODEL_DISPLAY_MAP[trimmed.toLowerCase()];
  if (mapped) {
    return mapped;
  }
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(trimmed)) {
    return trimmed;
  }
  return;
}
function resolveAgyDefaultModel(deps = {}) {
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
    const parsed = JSON.parse(readFileSync2(settingsPath, "utf8"));
    if (isRecord(parsed)) {
      return mapAgyModelDisplayName(asString(parsed.model));
    }
  } catch {}
  return;
}
function formatAgyModePrompt(text, mode) {
  if (mode === "plan") {
    return /^\/plan(?:\s|$)/.test(text.trimStart()) ? text : `/plan ${text}`;
  }
  return text;
}
async function updateAgyConversation(conversationId, annotations, deps = {}) {
  const res = await agyRpc("UpdateConversation", { conversationId, annotations }, deps, DEFAULT_AGY_SEND_TIMEOUT_MS);
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return { ok: true };
}
async function createAgyConversation(options, deps = {}) {
  if (resolveAgyDaemonEndpoint(deps) === null) {
    return { ok: false, error: "Antigravity daemon endpoint unavailable" };
  }
  const projectId = resolveAgyProjectId({ projectId: options.projectId, cwd: options.cwd ?? deps.cwd }, deps);
  const model = options.model?.trim() || resolveAgyDefaultModel(deps);
  const tags = options.tags?.map((tag) => tag.trim()).filter(Boolean);
  const formattedPrompt = formatAgyModePrompt(options.prompt, options.mode);
  const body = {
    projectId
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
  const rawConv = isRecord(res.data) && isRecord(res.data.conversation) ? res.data.conversation : res.data;
  const peer = normalizeAgyConversation(rawConv, deps);
  if (!peer) {
    return { ok: false, error: "agy CreateConversation returned no conversation id" };
  }
  if (options.hidden === true) {
    const annotations = { archived: true };
    if (tags && tags.length > 0) {
      annotations.tags = tags;
    }
    const archiveRes = await updateAgyConversation(peer.sessionId, annotations, deps);
    if (!archiveRes.ok) {
      return {
        ok: false,
        error: `Conversation created, but failed to archive before launch: ${archiveRes.error ?? "unknown error"}`
      };
    }
    peer.archived = true;
    const sendBody = {
      cascadeId: peer.sessionId,
      items: [{ text: formattedPrompt }]
    };
    if (model) {
      sendBody.cascadeConfig = { plannerConfig: { modelName: model } };
    }
    const sendRes = await agyLanguageServerRpc("SendUserCascadeMessage", sendBody, deps, DEFAULT_AGY_SEND_TIMEOUT_MS);
    if (!sendRes.ok) {
      return {
        ok: false,
        error: `Conversation archived, but failed to send initial prompt: ${sendRes.error}`
      };
    }
    peer.runState = "running";
  }
  return { ok: true, peer };
}
async function sendAgyMessage(sessionId, text, deps = {}, options = {}) {
  if (resolveAgyDaemonEndpoint(deps) === null) {
    return { delivered: false, detail: "Antigravity daemon endpoint unavailable" };
  }
  const configRes = await getAgyActiveCascadeConfig(sessionId, deps);
  if (!configRes.ok) {
    return {
      delivered: false,
      detail: `Unable to read active agy cascade config: ${configRes.error}`
    };
  }
  const requestedModel = options.model?.trim();
  let cascadeConfig = configRes.config;
  if (requestedModel) {
    const plannerConfig = cascadeConfig && isRecord(cascadeConfig.plannerConfig) ? cascadeConfig.plannerConfig : {};
    if (asString(plannerConfig.modelName).trim() !== requestedModel) {
      cascadeConfig = { plannerConfig: { modelName: requestedModel } };
    }
  } else if (!cascadeConfig) {
    const safeSessionId = validateBrainSessionId(sessionId);
    const env = resolveEnv(deps);
    const brainDir = deps.agyBrainDir ?? defaultAgyBrainDir(env);
    const transcriptPath = path3.join(brainDir, safeSessionId, ".system_generated", "logs", "transcript.jsonl");
    const model = extractLatestAgyTranscriptModel(transcriptPath);
    if (model) {
      cascadeConfig = { plannerConfig: { modelName: model } };
    }
  }
  const body = {
    cascadeId: sessionId,
    items: [{ text: formatAgyModePrompt(text, options.mode) }]
  };
  if (cascadeConfig) {
    body.cascadeConfig = cascadeConfig;
  }
  const res = await agyLanguageServerRpc("SendUserCascadeMessage", body, deps, DEFAULT_AGY_SEND_TIMEOUT_MS);
  if (!res.ok) {
    return { delivered: false, detail: res.error };
  }
  return { delivered: true };
}
function validateBrainSessionId(sessionId) {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid agy conversation id: ${sessionId}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid agy conversation id: ${sessionId}`);
  }
  return trimmed;
}
async function readAgyMessages(sessionId, options = {}, deps = {}) {
  const safeSessionId = validateBrainSessionId(sessionId);
  const env = resolveEnv(deps);
  const brainDir = deps.agyBrainDir ?? defaultAgyBrainDir(env);
  const transcriptPath = path3.join(brainDir, safeSessionId, ".system_generated", "logs", "transcript.jsonl");
  const all = extractAgyTranscriptMessages(transcriptPath);
  const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
  const maxChars = Math.max(50, Math.min(options.maxChars ?? 800, 4000));
  const tail = all.slice(-limit).map((msg) => ({
    ...msg,
    text: truncateText(msg.text, maxChars)
  }));
  return { messages: tail, total: all.length };
}

// src/opencode-client.ts
import { readFileSync as readFileSync3 } from "node:fs";
var DEFAULT_OPENCODE_HTTP_TIMEOUT_MS = 1500;
var LOOPBACK_HOSTNAMES2 = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
function parseLoopbackBaseUrl2(raw) {
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (!LOOPBACK_HOSTNAMES2.has(url.hostname)) {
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
function endpointFromRecord(raw, isPidAlive) {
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
    const baseUrl2 = parseLoopbackBaseUrl2(rawUrl);
    if (baseUrl2) {
      return { baseUrl: baseUrl2, username: "opencode", password };
    }
  }
  const urls = Array.isArray(raw.urls) ? raw.urls : [];
  for (const candidate of urls) {
    const baseUrl2 = parseLoopbackBaseUrl2(asString(candidate).trim());
    if (baseUrl2) {
      return { baseUrl: baseUrl2, username: "opencode", password };
    }
  }
  const host = asString(raw.hostname).trim() || "127.0.0.1";
  const port = asNumber(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const baseUrl = parseLoopbackBaseUrl2(`${host}:${port}`);
  return baseUrl ? { baseUrl, username: "opencode", password } : null;
}
function resolveOpenCodeEndpoint(deps = {}) {
  const env = resolveEnv(deps);
  const envUrl = env.OPENCODE_SERVER_URL?.trim();
  const envPassword = env.OPENCODE_SERVER_PASSWORD?.trim();
  if (envUrl && envPassword) {
    const baseUrl = parseLoopbackBaseUrl2(envUrl);
    if (baseUrl) {
      return { baseUrl, username: "opencode", password: envPassword };
    }
  }
  const paths = deps.opencodeServiceInfoPaths ?? defaultOpenCodeServiceInfoPaths(env);
  for (const filePath of paths) {
    try {
      const raw = JSON.parse(readFileSync3(filePath, "utf8"));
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
function authHeaders(endpoint) {
  const token = Buffer.from(`${endpoint.username}:${endpoint.password}`, "utf8").toString("base64");
  return { Authorization: `Basic ${token}` };
}
function extractData(raw) {
  if (isRecord(raw) && "data" in raw) {
    return raw.data;
  }
  return raw;
}
function normalizeRunState2(rec, active) {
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
function normalizeOpenCodeSession(raw, options = {}, deps = {}) {
  const rec = isRecord(raw) ? raw : {};
  const env = resolveEnv(deps);
  const sessionId = asString(rec.id).trim() || options.fallbackId?.trim() || "";
  if (!sessionId) {
    return null;
  }
  const time = isRecord(rec.time) ? rec.time : {};
  const archivedAt = asNumber(time.archived);
  const archived = rec.archived === true || Number.isFinite(archivedAt) && archivedAt > 0;
  const updatedMs = asNumber(time.updated);
  const updatedAt = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : undefined;
  const summary = {
    peerKey: `opencode:${sessionId}`,
    agent: "opencode",
    sessionId,
    title: asString(rec.title).trim() || sessionId,
    runState: normalizeRunState2(rec, options.active),
    archived,
    link: buildOpenCodeLink(sessionId, env, deps.opencodeUrl)
  };
  if (updatedAt) {
    summary.updatedAt = updatedAt;
  }
  return summary;
}
async function opencodeGet(path4, deps = {}) {
  const endpoint = resolveOpenCodeEndpoint(deps);
  if (!endpoint) {
    return { ok: false, error: "OpenCode service endpoint unavailable" };
  }
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${endpoint.baseUrl}${path4}`, {
      method: "GET",
      headers: authHeaders(endpoint),
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_OPENCODE_HTTP_TIMEOUT_MS)
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        status: response.status,
        error: `OpenCode ${path4} failed (${response.status}): ${text.slice(0, 200)}`
      };
    }
    return { ok: true, data: extractData(await response.json()) };
  } catch (err) {
    return {
      ok: false,
      error: `OpenCode ${path4} error: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}
async function listOpenCodePeers(options = {}, deps = {}) {
  const res = await opencodeGet("/api/session", deps);
  if (!res.ok) {
    return { ok: false, error: res.error, peers: [] };
  }
  const rows = Array.isArray(res.data) ? res.data : [];
  const activeMap = new Map;
  const activeRes = await opencodeGet("/api/session/active", deps);
  if (activeRes.ok && isRecord(activeRes.data)) {
    for (const [id, status] of Object.entries(activeRes.data)) {
      const type = isRecord(status) ? asString(status.type) : asString(status);
      activeMap.set(id, type === "running" || type === "busy");
    }
  }
  const peers = [];
  for (const row of rows) {
    const id = isRecord(row) ? asString(row.id).trim() : "";
    const normalized = normalizeOpenCodeSession(row, { active: id ? activeMap.get(id) : undefined }, deps);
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
async function getOpenCodePeer(sessionId, deps = {}) {
  const res = await opencodeGet(`/api/session/${encodeURIComponent(sessionId)}`, deps);
  if (!res.ok) {
    if (res.status === 404) {
      return { found: false, archived: false, title: sessionId };
    }
    return { found: false, archived: false, title: sessionId, error: res.error };
  }
  const rec = isRecord(res.data) ? res.data : {};
  const activeMap = await opencodeGet("/api/session/active", deps);
  let active;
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
    peer: normalized
  };
}
function messageText(rec, type) {
  if (type === "user") {
    const direct = asString(rec.text);
    if (direct) {
      return sanitizeInline(direct);
    }
  }
  const content = Array.isArray(rec.content) ? rec.content : [];
  const parts = [];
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
    return sanitizeInline(parts.join(`
`));
  }
  return "";
}
function extractOpenCodeMessages(rows) {
  const entries = [];
  for (let i = 0;i < rows.length; i++) {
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
    const message = { role: type, text };
    if (hasCreated) {
      message.ts = new Date(created).toISOString();
    }
    entries.push({ message, created: hasCreated ? created : null, index: i });
  }
  if (entries.length > 1 && entries.every((entry) => entry.created !== null)) {
    entries.sort((a, b) => a.created - b.created || a.index - b.index);
  }
  return entries.map((entry) => entry.message);
}
async function readOpenCodeMessages(sessionId, options = {}, deps = {}) {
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
    text: truncateText(msg.text, maxChars)
  }));
  return { messages: tail, total: all.length };
}
async function postOpenCodePrompt(sessionId, text, deps = {}) {
  const endpoint = resolveOpenCodeEndpoint(deps);
  if (!endpoint) {
    return { delivered: false, detail: "OpenCode service endpoint unavailable" };
  }
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${endpoint.baseUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      headers: {
        ...authHeaders(endpoint),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        delivered: false,
        detail: `OpenCode prompt failed (${response.status}): ${body.slice(0, 200)}`
      };
    }
    await response.body?.cancel().catch(() => {});
    return { delivered: true };
  } catch (err) {
    return {
      delivered: false,
      detail: `OpenCode prompt error: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

// src/peer.ts
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync as readFileSync4,
  renameSync,
  statSync as statSync2,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path4 from "node:path";
var MAX_MESSAGE_LOG = 64;
var MESSAGE_LOG_TTL_MS = 24 * 60 * 60 * 1000;
var DEFAULT_COOLDOWN_SECONDS = 15;
var DEFAULT_LOCK_TIMEOUT_MS = 2000;
var DEFAULT_STALE_LOCK_MS = 1e4;
var MESSAGE_KINDS = new Set(["request", "delta", "reply", "notify"]);
function statePaths(deps = {}) {
  const env = resolveEnv(deps);
  const stateDir = deps.stateDir ?? defaultStateDir(env);
  return {
    stateDir,
    statePath: path4.join(stateDir, "state.json"),
    lockPath: path4.join(stateDir, "state.lock")
  };
}
function defaultState() {
  return { version: 1, messageLog: [] };
}
function readState(statePath) {
  try {
    const raw = JSON.parse(readFileSync4(statePath, "utf8"));
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && Array.isArray(raw.messageLog)) {
      const log = raw.messageLog.filter((entry) => {
        if (typeof entry !== "object" || entry === null) {
          return false;
        }
        const rec = entry;
        return typeof rec.fromPeerKey === "string" && typeof rec.toPeerKey === "string" && typeof rec.kind === "string" && typeof rec.sentAt === "number";
      });
      return { version: 1, messageLog: log };
    }
  } catch {}
  return defaultState();
}
function writeState(statePath, state) {
  mkdirSync(path4.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}
`, { encoding: "utf8", mode: 384 });
  chmodSync(tmp, 384);
  renameSync(tmp, statePath);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function withStateLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  mkdirSync(path4.dirname(lockPath), { recursive: true });
  const start = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx", 384);
      writeFileSync(fd, `${process.pid}
`);
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw err;
      }
      try {
        const stat = statSync2(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          const ownerRaw = readFileSync4(lockPath, "utf8").trim();
          const ownerPid = Number(ownerRaw);
          if (Number.isInteger(ownerPid) && ownerPid > 0) {
            try {
              process.kill(ownerPid, 0);
            } catch (killErr) {
              if (killErr.code === "ESRCH") {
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
function cooldownSeconds(env) {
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
function fallbackPeer(ref, deps, title) {
  const env = resolveEnv(deps);
  const peer = {
    peerKey: formatPeerKey(ref.agent, ref.sessionId),
    agent: ref.agent,
    sessionId: ref.sessionId,
    title: title || ref.sessionId,
    runState: "",
    archived: false,
    link: ref.agent === "agy" ? buildAgyLink(ref.sessionId, env, deps.agyConfigPath, deps.agyInstanceId) : buildOpenCodeLink(ref.sessionId, env, deps.opencodeUrl)
  };
  return peer;
}
async function resolvePeer(ref, deps) {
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
async function handleList(options = {}, deps = {}) {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const [agyRes, opencodeRes] = await Promise.all([
    listAgyPeers({ includeArchived: options.includeArchived, limit }, deps),
    listOpenCodePeers({ includeArchived: options.includeArchived, limit }, deps)
  ]);
  const peers = [...agyRes.peers, ...opencodeRes.peers].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, limit);
  return {
    ok: true,
    peers,
    sources: {
      agy: {
        ok: agyRes.ok,
        ...agyRes.error ? { error: agyRes.error } : {}
      },
      opencode: {
        ok: opencodeRes.ok,
        ...opencodeRes.error ? { error: opencodeRes.error } : {}
      }
    }
  };
}
async function handleRead(options, deps = {}) {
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
    const result2 = await readAgyMessages(ref.sessionId, { limit: options.limit, maxChars: options.maxChars }, deps);
    return {
      ok: true,
      peer,
      messages: result2.messages,
      total: result2.total,
      link: peer.link
    };
  }
  const result = await readOpenCodeMessages(ref.sessionId, { limit: options.limit, maxChars: options.maxChars }, deps);
  if (result.error) {
    throw new Error(result.error);
  }
  return {
    ok: true,
    peer,
    messages: result.messages,
    total: result.total,
    link: peer.link
  };
}
async function defaultDeliver(request, deps) {
  const env = resolveEnv(deps);
  const spawnFn = resolveSpawnDetached(deps);
  if (request.target.agent === "opencode") {
    const posted = await postOpenCodePrompt(request.target.sessionId, request.text, deps);
    if (posted.delivered) {
      return { delivered: true, transport: "opencode-api" };
    }
    const spawned = await spawnFn(env.OPENCODE_BIN || "opencode", ["run", "--session", request.target.sessionId, "--auto", request.text], deps.cwd);
    if (spawned.ok) {
      return {
        delivered: true,
        transport: "opencode-cli-detached",
        ...posted.detail ? { detail: posted.detail } : {}
      };
    }
    return {
      delivered: false,
      transport: "opencode",
      detail: posted.detail ?? spawned.detail ?? "OpenCode delivery failed"
    };
  }
  const sent = await sendAgyMessage(request.target.sessionId, request.text, deps);
  if (sent.delivered) {
    return { delivered: true, transport: "agy-daemon-rpc" };
  }
  return {
    delivered: false,
    transport: "agy-daemon-rpc",
    detail: sent.detail ?? "agy delivery failed"
  };
}
function resolveCallerRef(options, env) {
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
async function handleSend(options, deps = {}) {
  const env = resolveEnv(deps);
  const targetRef = parsePeerTarget(options.target);
  if (!targetRef) {
    throw new Error(`Invalid peer target: ${options.target}`);
  }
  const kind = options.kind ?? "request";
  if (!MESSAGE_KINDS.has(kind)) {
    throw new Error(`Invalid message kind: ${String(kind)}`);
  }
  const callerRef = resolveCallerRef({ from: options.from, agent: options.agent, sessionId: options.sessionId }, env);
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
  const callerPeer = callerResolved.found && callerResolved.peer ? callerResolved.peer : fallbackPeer(callerRef, deps);
  const callerKey = callerPeer.peerKey;
  const targetKey = targetPeer.peerKey;
  const fromPeerKey = callerKey;
  const { lockPath, statePath } = statePaths(deps);
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  const cooldown = cooldownSeconds(env);
  const typedKind = kind;
  const planned = await withStateLock(lockPath, () => {
    const state = readState(statePath);
    state.messageLog = state.messageLog.filter((entry2) => now - entry2.sentAt < MESSAGE_LOG_TTL_MS);
    if (cooldown > 0) {
      const recent = state.messageLog.find((entry2) => entry2.fromPeerKey === fromPeerKey && entry2.toPeerKey === targetKey && now - entry2.sentAt < cooldown * 1000);
      if (recent) {
        const waitSec = Math.max(1, Math.ceil(cooldown - (now - recent.sentAt) / 1000));
        throw new Error(`Message rate limit: wait ${waitSec}s before messaging '${targetKey}' again.`);
      }
    }
    const pairLog = state.messageLog.filter((entry2) => entry2.kind !== "notify" && (entry2.fromPeerKey === fromPeerKey && entry2.toPeerKey === targetKey || entry2.fromPeerKey === targetKey && entry2.toPeerKey === fromPeerKey));
    const latest = pairLog[pairLog.length - 1];
    if (typedKind === "reply") {
      if (!latest || latest.fromPeerKey !== targetKey || latest.kind === "reply") {
        throw new Error(`Reply loop guard: no unanswered request or delta from '${targetKey}' to reply to.`);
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
  let delivery;
  try {
    if (deps.deliver) {
      delivery = await deps.deliver({
        target: targetRef,
        text: formatted,
        rawText: body,
        fromPeerKey,
        kind: typedKind
      });
    } else {
      delivery = await defaultDeliver({ target: targetRef, text: formatted }, deps);
    }
  } catch (err) {
    delivery = {
      delivered: false,
      transport: "unknown",
      detail: err instanceof Error ? err.message : String(err)
    };
  }
  if (!delivery.delivered) {
    await withStateLock(lockPath, () => {
      const state = readState(statePath);
      const index = state.messageLog.findIndex((entry) => entry.fromPeerKey === planned.entry.fromPeerKey && entry.toPeerKey === planned.entry.toPeerKey && entry.kind === planned.entry.kind && entry.sentAt === planned.entry.sentAt);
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
    ...delivery.detail ? { detail: delivery.detail } : {},
    links: {
      from: callerPeer.link,
      to: targetPeer.link
    }
  };
}
function safePromptArg(text) {
  return text.startsWith("-") ? ` ${text}` : text;
}
async function handleSpawn(options, deps = {}) {
  const env = resolveEnv(deps);
  const text = sanitizeInline(options.text);
  if (!text) {
    throw new Error("Spawn prompt text must not be empty");
  }
  if (options.mode && !["plan", "accept-edits", "auto"].includes(options.mode)) {
    throw new Error(`Invalid mode: ${options.mode}`);
  }
  const spawnFn = resolveSpawnDetached(deps);
  const effectiveCwd = options.cwd?.trim() || deps.cwd;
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
            link: peer.link
          };
        }
      }
      const args2 = ["run", "--session", ref.sessionId];
      if (options.mode === "plan") {
        args2.push("--agent", "plan");
      } else {
        args2.push("--auto");
      }
      if (options.model) {
        args2.push("--model", options.model);
      }
      args2.push(safePromptArg(text));
      const spawned2 = await spawnFn(env.OPENCODE_BIN || "opencode", args2, effectiveCwd);
      return {
        ok: spawned2.ok,
        peer,
        link: peer.link,
        ...resolveSpawnResult(spawned2, "opencode-cli-detached")
      };
    }
    const sent = await sendAgyMessage(ref.sessionId, text, deps, {
      model: options.model,
      mode: options.mode
    });
    return {
      ok: sent.delivered,
      peer,
      link: peer.link,
      spawned: sent.delivered,
      transport: "agy-daemon-rpc",
      ...sent.detail ? { detail: sent.detail } : {}
    };
  }
  const agent = options.agent ?? "agy";
  if (agent === "agy") {
    const created = await createAgyConversation({
      prompt: text,
      title: options.title,
      model: options.model,
      mode: options.mode,
      projectId: options.projectId,
      cwd: effectiveCwd,
      tags: options.tags,
      hidden: options.hidden
    }, deps);
    if (!created.ok) {
      return {
        ok: false,
        peer: null,
        spawned: false,
        transport: "agy-daemon-rpc",
        detail: created.error
      };
    }
    return {
      ok: true,
      peer: created.peer,
      link: created.peer.link,
      spawned: true,
      transport: "agy-daemon-rpc",
      ...created.detail ? { detail: created.detail } : {}
    };
  }
  const args = ["run"];
  if (options.mode === "plan") {
    args.push("--agent", "plan");
  } else {
    args.push("--agent", "build", "--auto");
  }
  if (options.hidden === true) {
    args.push("--archived");
  }
  if (options.title) {
    args.push("--title", options.title);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  args.push(safePromptArg(text));
  const spawned = await spawnFn(env.OPENCODE_BIN || "opencode", args, effectiveCwd);
  return {
    ok: spawned.ok,
    peer: null,
    ...resolveSpawnResult(spawned, "opencode-cli-detached"),
    ...spawned.ok ? {
      note: "New OpenCode session started in the background; call peer.list to retrieve its session ID and link."
    } : {}
  };
}

// src/cli.ts
var USAGE = `Usage: opencode-agy-bridge.mjs <command> [options]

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
function takeFlagValue(args, index, flag) {
  const arg = args[index] ?? "";
  if (arg.startsWith(`${flag}=`)) {
    const val2 = arg.slice(flag.length + 1);
    if (!val2) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return { value: val2, next: index };
  }
  const val = args[index + 1];
  if (val === undefined || val === "") {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return { value: val, next: index + 1 };
}
function parseIntFlag(raw, flag) {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Flag ${flag} expects a base-10 integer, got: ${raw}`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Flag ${flag} out of range: ${raw}`);
  }
  return num;
}
function looksLikePeerTarget(value) {
  return /^(agy:|opencode:)/.test(value) || /^ses_[A-Za-z0-9]+$/.test(value);
}
async function runCli(argv) {
  const cmd = argv[0] ?? "--help";
  const rest = argv.slice(1);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    if (cmd === "list") {
      let includeArchived = false;
      let limit;
      for (let i = 0;i < rest.length; i++) {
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
      process.stdout.write(`${JSON.stringify(await handleList({ includeArchived, limit }), null, 2)}
`);
      return 0;
    }
    if (cmd === "read") {
      let target = "";
      let limit;
      let maxChars;
      for (let i = 0;i < rest.length; i++) {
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
      process.stdout.write(`${JSON.stringify(await handleRead({ target, limit, maxChars }), null, 2)}
`);
      return 0;
    }
    if (cmd === "send") {
      let target = "";
      let from;
      let kind = "request";
      const textParts = [];
      for (let i = 0;i < rest.length; i++) {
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
      process.stdout.write(`${JSON.stringify(await handleSend({ target, text, from, kind }), null, 2)}
`);
      return 0;
    }
    if (cmd === "spawn") {
      let target;
      let agent;
      let mode;
      let model;
      let title;
      let projectId;
      let cwd;
      const tags = [];
      let hidden = false;
      let from;
      const textParts = [];
      for (let i = 0;i < rest.length; i++) {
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
      process.stdout.write(`${JSON.stringify(await handleSpawn({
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
        from
      }), null, 2)}
`);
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
        scriptPath: process.argv[1] ?? ""
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}
`);
      return 0;
    }
    throw new Error(`Unknown command: ${cmd}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}
`);
    return 1;
  }
}
runCli(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
  process.exitCode = 1;
});
