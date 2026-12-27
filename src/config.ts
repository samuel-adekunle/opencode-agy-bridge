import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentKind, PeerRef } from "./types";

export const DEFAULT_AGY_CONFIG_PATH = path.join(os.homedir(), ".gemini", "config", "config.json");

export const DEFAULT_BRIDGE_CONFIG_PATH = path.join(
  os.homedir(),
  ".config",
  "opencode-agy-bridge",
  "config.json",
);

export interface BridgeConfig {
  opencodeUrl?: string;
  agyInstanceId?: string;
  defaultAgyProjectId?: string;
  defaultAgyModel?: string;
}

export function readBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = env.OPENCODE_AGY_BRIDGE_CONFIG?.trim() || DEFAULT_BRIDGE_CONFIG_PATH,
): BridgeConfig {
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isRecord(raw)) {
      return {};
    }
    const config: BridgeConfig = {};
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : NaN;
}

export function parsePeerTarget(raw: string): PeerRef | null {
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

export function formatPeerKey(agent: AgentKind, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

export function resolveAgyInstanceId(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = DEFAULT_AGY_CONFIG_PATH,
  explicitInstanceId?: string,
): string {
  const fromEnv =
    env.AGY_REMOTE_INSTANCE_ID?.trim() || env.OPENCODE_AGY_BRIDGE_AGY_INSTANCE_ID?.trim();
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
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (isRecord(raw) && isRecord(raw.userSettings)) {
      const settings = raw.userSettings;
      const configured =
        asString(settings.cliRemoteControlHostname).trim() ||
        asString(settings.remoteControlHostname).trim();
      if (configured) {
        return configured;
      }
    }
  } catch {}
  return os.hostname();
}

export function buildAgyLink(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = DEFAULT_AGY_CONFIG_PATH,
  explicitInstanceId?: string,
): string {
  const instanceId = resolveAgyInstanceId(env, configPath, explicitInstanceId);
  return `https://antigravity.google.com/remote/r/${encodeURIComponent(instanceId)}/c/${encodeURIComponent(conversationId)}`;
}

export function buildOpenCodeLink(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitBaseUrl?: string,
): string {
  const config = readBridgeConfig(env, env.OPENCODE_AGY_BRIDGE_CONFIG?.trim());
  const base =
    explicitBaseUrl?.trim() ||
    env.OPENCODE_AGY_BRIDGE_OPENCODE_URL?.trim() ||
    config.opencodeUrl ||
    env.OPENCODE_PUBLIC_URL?.trim() ||
    "http://127.0.0.1:49374";
  return `${base.replace(/\/+$/, "")}/?session=${encodeURIComponent(sessionId)}`;
}

export function sanitizeInline(raw: string): string {
  let out = "";
  const normalized = raw.replace(/\r\n?/g, "\n");
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || ch === "\t") {
      out += ch === "\t" ? " " : ch;
    } else if (code <= 0x1f || code === 0x7f) {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}
