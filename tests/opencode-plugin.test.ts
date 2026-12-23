import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPeerBridgePlugin } from "../src/opencode";
import type { PeerDeps } from "../src/runtime";

interface MockTool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options?: { namespace?: string; codemode?: boolean };
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>;
}

function makeMockCtx() {
  const tools = new Map<string, MockTool>();
  const namespaces: Array<{ name: string; description: string }> = [];
  const skills: Array<Record<string, unknown>> = [];
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const disposed: string[] = [];

  const toolEditor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: (ns: { name: string; description: string }) => namespaces.push(ns),
    add: (tool: MockTool) => {
      const ns = tool.options?.namespace;
      const key = ns ? `${ns}_${tool.name}` : tool.name;
      tools.set(key, tool);
    },
    update: () => {},
    remove: (id: string) => {
      tools.delete(id);
    },
  };
  const skillEditor = {
    list: () => skills,
    get: (id: string) => skills.find((s) => s.id === id),
    add: (skill: Record<string, unknown>) => skills.push(skill),
    update: () => {},
    remove: () => {},
  };
  const ctx = {
    location: { directory: "/work/oc" },
    options: {},
    tool: {
      transform: async (callback: (editor: typeof toolEditor) => void) => {
        callback(toolEditor);
        return { dispose: async () => disposed.push("tool-transform") };
      },
    },
    skill: {
      transform: async (callback: (editor: typeof skillEditor) => void) => {
        callback(skillEditor);
        return { dispose: async () => disposed.push("skill-transform") };
      },
    },
    session: {
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input);
        return { id: "inbox" };
      },
    },
  };
  return {
    ctx: ctx as unknown as Parameters<ReturnType<typeof createPeerBridgePlugin>["setup"]>[0],
    tools,
    namespaces,
    skills,
    prompts,
    disposed,
  };
}

describe("OpenCode opencode-agy-bridge plugin", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let nowMs: number;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bridge-oc-plugin-"));
    env = {
      OPENCODE_AGY_BRIDGE_STATE_DIR: dir,
      OPENCODE_AGY_BRIDGE_COOLDOWN_SECONDS: "0",
      AGY_REMOTE_INSTANCE_ID: "inst",
      OPENCODE_AGY_BRIDGE_OPENCODE_URL: "https://oc.example",
    };
    nowMs = 1_700_000_000_000;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeDeps(extra: Partial<PeerDeps> = {}): Partial<PeerDeps> {
    return {
      env,
      nowMs: () => nowMs,
      resolvePeer: async (agent, sessionId) => ({
        found: true,
        archived: false,
        title: `${agent}:${sessionId}`,
      }),
      ...extra,
    };
  }

  test("registers peer namespace, tools, and skill", async () => {
    const mock = makeMockCtx();
    const plugin = createPeerBridgePlugin({ deps: makeDeps() });
    const cleanup = await plugin.setup(mock.ctx);
    expect(mock.namespaces).toEqual([{ name: "peer", description: expect.any(String) }]);
    expect([...mock.tools.keys()]).toEqual(["peer_list", "peer_read", "peer_send", "peer_spawn"]);
    expect(mock.skills.length).toBe(1);
    expect(mock.skills[0]?.id).toBe("opencode-agy-bridge");
    await cleanup?.();
    expect(mock.disposed).toEqual(["tool-transform", "skill-transform"]);
  });

  test("peer_send uses ctx.session.prompt for OpenCode targets and returns links", async () => {
    const mock = makeMockCtx();
    const plugin = createPeerBridgePlugin({ deps: makeDeps() });
    const cleanup = await plugin.setup(mock.ctx);
    const sendTool = mock.tools.get("peer_send");
    const result = await sendTool?.execute(
      { target: "opencode:ses_target", text: "hello", kind: "delta" },
      { sessionID: "ses_root" },
    );
    expect(result?.content).toContain('"delivered": true');
    expect(result?.content).toContain('"from": "opencode:ses_root"');
    expect(result?.content).toContain("https://oc.example/?session=ses_target");
    expect(mock.prompts[0]).toEqual({
      sessionID: "ses_target",
      text: "[peer from=opencode:ses_root kind=delta] hello",
    });
    await cleanup?.();
  });

  test("peer_spawn continues a target agy conversation via injected spawn", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mock = makeMockCtx();
    const plugin = createPeerBridgePlugin({
      deps: makeDeps({
        spawnDetached: (cmd, args) => {
          calls.push({ cmd, args });
          return { ok: true };
        },
      }),
    });
    const cleanup = await plugin.setup(mock.ctx);
    const spawnTool = mock.tools.get("peer_spawn");
    const result = await spawnTool?.execute(
      { target: "agy:c1", text: "run tests", mode: "plan" },
      { sessionID: "ses_root" },
    );
    expect(result?.content).toContain('"spawned": true');
    expect(calls[0]?.cmd).toBe("agy");
    expect(calls[0]?.args).toContain("--conversation");
    expect(calls[0]?.args).toContain("c1");
    await cleanup?.();
  });
});
