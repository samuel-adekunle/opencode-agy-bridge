import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeliveryResult, SpawnResult } from "./types";

export interface SpawnDetachedResult {
  ok: boolean;
  detail?: string;
}

export interface PeerDeps {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  spawnDetached?: (
    command: string,
    args: string[],
    cwd?: string,
  ) => SpawnDetachedResult | Promise<SpawnDetachedResult>;
  deliver?: (request: {
    target: { agent: "agy" | "opencode"; sessionId: string };
    text: string;
    rawText: string;
    fromPeerKey: string;
    kind: string;
  }) => Promise<DeliveryResult>;
  resolvePeer?: (
    agent: "agy" | "opencode",
    sessionId: string,
  ) => Promise<{ found: boolean; archived: boolean; title: string }>;
  agyDaemonInfoPath?: string;
  agyBrainDir?: string;
  agyConfigPath?: string;
  agyProjectsDir?: string;
  agySettingsPath?: string;
  agyInstanceId?: string;
  opencodeUrl?: string;
  opencodeServiceInfoPaths?: string[];
  stateDir?: string;
  cwd?: string;
}

export function resolveEnv(deps: PeerDeps = {}): NodeJS.ProcessEnv {
  return deps.env ?? process.env;
}

export function defaultIsPidAlive(pid: number): boolean {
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

export function resolveExecutable(command: string, env: NodeJS.ProcessEnv): string | null {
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
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, command);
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

export async function spawnDetached(
  command: string,
  args: string[],
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SpawnDetachedResult> {
  const resolved = resolveExecutable(command, env);
  if (!resolved) {
    return { ok: false, detail: `command not found or not executable: ${command}` };
  }
  return new Promise<SpawnDetachedResult>((resolve) => {
    let settled = false;
    const finish = (result: SpawnDetachedResult) => {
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
        env,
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

export function resolveSpawnDetached(deps: PeerDeps = {}): NonNullable<PeerDeps["spawnDetached"]> {
  if (deps.spawnDetached) {
    return deps.spawnDetached;
  }
  const env = resolveEnv(deps);
  return (command, args, cwd) => spawnDetached(command, args, cwd, env);
}

export function resolveSpawnResult(result: SpawnDetachedResult, transport: string): SpawnResult {
  if (result.ok) {
    return { spawned: true, transport };
  }
  return {
    spawned: false,
    transport,
    ...(result.detail ? { detail: result.detail } : {}),
  };
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OPENCODE_AGY_BRIDGE_STATE_DIR?.trim();
  if (configured) {
    return configured;
  }
  return path.join(os.homedir(), ".local", "state", "opencode-agy-bridge");
}

export function defaultAgyBrainDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AGY_BRAIN_DIR?.trim();
  if (configured) {
    return configured;
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
}

export function defaultAgyDaemonInfoPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ANTIGRAVITY_DAEMON_INFO_PATH?.trim();
  if (configured) {
    return configured;
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "daemon", "cli-server.json");
}

export function defaultAgyProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AGY_PROJECTS_DIR?.trim();
  if (configured) {
    return configured;
  }
  return path.join(os.homedir(), ".gemini", "config", "projects");
}

export function defaultAgySettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AGY_SETTINGS_PATH?.trim();
  if (configured) {
    return configured;
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

export function defaultOpenCodeServiceInfoPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.OPENCODE_SERVICE_INFO_PATH?.trim();
  if (configured) {
    return [configured];
  }
  return [
    path.join(os.homedir(), ".local", "state", "opencode", "service.json"),
    path.join(os.homedir(), ".config", "opencode", "service.json"),
  ];
}
