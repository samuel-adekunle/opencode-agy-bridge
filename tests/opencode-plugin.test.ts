import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  test("peer_spawn continues a target agy conversation via daemon RPC and never spawns CLI", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const requests: Array<{ url: string; body: unknown }> = [];
    let spawnCalls = 0;
    const mock = makeMockCtx();
    const plugin = createPeerBridgePlugin({
      deps: makeDeps({
        agyDaemonInfoPath: info,
        fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}"));
          requests.push({ url, body });
          if (url.endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
            return new Response(
              JSON.stringify({
                executorMetadata: [
                  { cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } } },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.endsWith("/SendUserCascadeMessage")) {
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response("{}", { status: 404 });
        }) as unknown as typeof fetch,
        spawnDetached: () => {
          spawnCalls++;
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
    expect(result?.content).toContain('"transport": "agy-daemon-rpc"');
    expect(spawnCalls).toBe(0);
    const sendReq = requests.find((r) => r.url.endsWith("/SendUserCascadeMessage"));
    expect(sendReq?.body).toEqual({
      cascadeId: "c1",
      items: [{ text: "/plan run tests" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } },
    });
    await cleanup?.();
  });

  test("peer_spawn forwards projectId, cwd, tags, and hidden for new agy conversation", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const requests: Array<{ url: string; body: unknown }> = [];
    const mock = makeMockCtx();
    const plugin = createPeerBridgePlugin({
      deps: makeDeps({
        agyDaemonInfoPath: info,
        agySettingsPath: path.join(dir, "missing-settings.json"),
        fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}"));
          requests.push({ url, body });
          if (url.endsWith("/CreateConversation")) {
            return new Response(
              JSON.stringify({
                conversation: {
                  id: "conv-new",
                  metadata: { projectId: "proj-123" },
                  annotations: { title: "Audit" },
                  state: { runState: "RUN_STATE_IDLE" },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.endsWith("/UpdateConversation")) {
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.endsWith("/SendUserCascadeMessage")) {
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response("{}", { status: 404 });
        }) as unknown as typeof fetch,
      }),
    });
    const cleanup = await plugin.setup(mock.ctx);
    const spawnTool = mock.tools.get("peer_spawn");
    const result = await spawnTool?.execute(
      {
        agent: "agy",
        text: "check diff",
        title: "Audit",
        projectId: "proj-123",
        cwd: "/work/repo",
        tags: ["audit"],
        hidden: true,
      },
      { sessionID: "ses_root" },
    );
    expect(result?.content).toContain('"sessionId": "conv-new"');
    expect(result?.content).toContain('"archived": true');
    expect(result?.content).toContain("https://antigravity.google.com/remote/r/inst/c/conv-new");
    expect(requests[0]?.url).toEndWith("/CreateConversation");
    expect(requests[0]?.body).toEqual({
      projectId: "proj-123",
      title: "Audit",
      tags: ["audit"],
    });
    expect(requests[1]?.url).toEndWith("/UpdateConversation");
    expect(requests[1]?.body).toEqual({
      conversationId: "conv-new",
      annotations: { archived: true, tags: ["audit"] },
    });
    expect(requests[2]?.url).toEndWith("/SendUserCascadeMessage");
    expect(requests[2]?.body).toEqual({
      cascadeId: "conv-new",
      items: [{ text: "check diff" }],
    });
    await cleanup?.();
  });
});
