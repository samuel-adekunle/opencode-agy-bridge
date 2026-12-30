import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createAgyConversation,
  DEFAULT_AGY_PROJECT_ID,
  extractAgyTranscriptMessages,
  extractLatestAgyTranscriptModel,
  listAgyPeers,
  mapAgyModelDisplayName,
  resolveAgyDaemonEndpoint,
  resolveAgyDefaultModel,
  resolveAgyProjectId,
  sendAgyMessage,
} from "../src/agy";
import {
  buildAgyLink,
  buildOpenCodeLink,
  parsePeerTarget,
  resolveAgyInstanceId,
} from "../src/config";
import {
  handleList,
  handleRead,
  handleSend,
  handleSpawn,
  readState,
  statePaths,
} from "../src/peer";
import type { PeerDeps } from "../src/runtime";
import { spawnDetached } from "../src/runtime";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("links and peer targets", () => {
  test("parsePeerTarget handles prefixes and bare ids", () => {
    expect(parsePeerTarget("agy:abc")).toEqual({ agent: "agy", sessionId: "abc" });
    expect(parsePeerTarget("opencode:ses_123")).toEqual({
      agent: "opencode",
      sessionId: "ses_123",
    });
    expect(parsePeerTarget("ses_123")).toEqual({ agent: "opencode", sessionId: "ses_123" });
    expect(parsePeerTarget("8d1f4a2e-uuid")).toEqual({ agent: "agy", sessionId: "8d1f4a2e-uuid" });
    expect(parsePeerTarget("  ")).toBeNull();
  });

  test("buildAgyLink uses AGY_REMOTE_INSTANCE_ID", () => {
    expect(buildAgyLink("conv-1", { AGY_REMOTE_INSTANCE_ID: "inst-123-v2" })).toBe(
      "https://antigravity.google.com/remote/r/inst-123-v2/c/conv-1",
    );
  });

  test("resolveAgyInstanceId falls back to config hostname", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bridge-cfg-"));
    try {
      const cfg = path.join(dir, "config.json");
      const missingBridgeCfg = path.join(dir, "missing-bridge.json");
      writeFileSync(cfg, JSON.stringify({ userSettings: { cliRemoteControlHostname: "inst-a" } }));
      expect(resolveAgyInstanceId({ OPENCODE_AGY_BRIDGE_CONFIG: missingBridgeCfg }, cfg)).toBe(
        "inst-a",
      );
      expect(
        resolveAgyInstanceId(
          { AGY_REMOTE_INSTANCE_ID: "override", OPENCODE_AGY_BRIDGE_CONFIG: missingBridgeCfg },
          cfg,
        ),
      ).toBe("override");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildOpenCodeLink uses configured base URL", () => {
    expect(
      buildOpenCodeLink("ses_abc", { OPENCODE_AGY_BRIDGE_OPENCODE_URL: "https://oc.example/" }),
    ).toBe("https://oc.example/?session=ses_abc");
  });
});

describe("agy daemon and transcript", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bridge-agy-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolveAgyDaemonEndpoint reads cli-server.json and checks pid", () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    expect(resolveAgyDaemonEndpoint({ env: {}, agyDaemonInfoPath: info })).toEqual({
      baseUrl: "http://127.0.0.1:43123",
      token: "tok",
    });
    writeFileSync(info, JSON.stringify({ pid: 999999999, port: 43123, csrfToken: "tok" }));
    expect(resolveAgyDaemonEndpoint({ env: {}, agyDaemonInfoPath: info })).toBeNull();
    expect(
      resolveAgyDaemonEndpoint({
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "stale" },
        agyDaemonInfoPath: info,
      }),
    ).toEqual({ baseUrl: "http://127.0.0.1:9999", token: "stale" });
  });

  test("resolveAgyDaemonEndpoint prefers live daemon info over stale env", () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "fresh" }));
    expect(
      resolveAgyDaemonEndpoint({
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:45747", ANTIGRAVITY_CSRF_TOKEN: "stale" },
        agyDaemonInfoPath: info,
      }),
    ).toEqual({ baseUrl: "http://127.0.0.1:43123", token: "fresh" });
  });

  test("listAgyPeers normalizes, filters archived, and sorts", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const fetchFn = (async () =>
      jsonResponse({
        conversations: [
          {
            id: "c1",
            annotations: { title: "Older", archived: false },
            state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-23T10:00:00Z" },
          },
          {
            id: "c2",
            annotations: { title: "Archived", archived: true },
            state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T12:00:00Z" },
          },
          {
            id: "c3",
            annotations: { title: "Newer", archived: false },
            state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T11:00:00Z" },
          },
        ],
      })) as unknown as typeof fetch;
    const deps: PeerDeps = {
      agyDaemonInfoPath: info,
      fetchFn,
      env: { AGY_REMOTE_INSTANCE_ID: "inst" },
    };
    const res = await listAgyPeers({}, deps);
    expect(res.ok).toBe(true);
    expect(res.peers.map((p) => p.sessionId)).toEqual(["c3", "c1"]);
    expect(res.peers[1]?.runState).toBe("running");
    expect(res.peers[1]?.link).toBe("https://antigravity.google.com/remote/r/inst/c/c1");
  });

  test("sendAgyMessage posts to daemon RPC with active cascadeConfig", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, body });
      if (url.endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return jsonResponse({
          executorMetadata: [
            { cascadeConfig: { plannerConfig: { modelName: "gemini-4-neon-medium" } } },
            { cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } } },
          ],
        });
      }
      if (url.endsWith("/SendUserCascadeMessage")) {
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const res = await sendAgyMessage("c1", "peer text", {
      env: {},
      agyDaemonInfoPath: info,
      fetchFn,
    });
    expect(res).toEqual({ delivered: true });
    expect(requests.length).toBe(2);
    expect(requests[0]?.url).toContain("/GetCascadeTrajectoryExecutorMetadatas");
    expect(requests[0]?.body).toEqual({ cascadeId: "c1" });
    expect(requests[1]?.url).toContain("/SendUserCascadeMessage");
    expect(requests[1]?.body).toEqual({
      cascadeId: "c1",
      items: [{ text: "peer text" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } },
    });
  });

  test("sendAgyMessage falls back to transcript model and fails closed on daemon errors", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const brain = path.join(dir, "brain");
    const transcript = path.join(brain, "c2", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-helium-medium", content: "old" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-medium", content: "new" }),
      ].join("\n"),
    );
    expect(extractLatestAgyTranscriptModel(transcript)).toBe("gemini-4-neon-medium");
    const bodies: unknown[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return jsonResponse({ executorMetadata: [] });
      }
      if (url.endsWith("/SendUserCascadeMessage")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const res = await sendAgyMessage("c2", "hello", {
      env: {},
      agyDaemonInfoPath: info,
      agyBrainDir: brain,
      fetchFn,
    });
    expect(res).toEqual({ delivered: true });
    expect(bodies[0]).toEqual({
      cascadeId: "c2",
      items: [{ text: "hello" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-4-neon-medium" } },
    });

    const failingFetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return jsonResponse({ error: "boom" }, 500);
      }
      throw new Error("should not send");
    }) as unknown as typeof fetch;
    const failed = await sendAgyMessage("c2", "hello", {
      env: {},
      agyDaemonInfoPath: info,
      agyBrainDir: brain,
      fetchFn: failingFetch,
    });
    expect(failed.delivered).toBe(false);
    expect(failed.detail).toContain("GetCascadeTrajectoryExecutorMetadatas");

    const unavailable = await sendAgyMessage("c2", "hello", {
      env: { ANTIGRAVITY_DAEMON_INFO_PATH: path.join(dir, "missing.json") },
      fetchFn,
    });
    expect(unavailable.delivered).toBe(false);
    expect(unavailable.detail).toContain("unavailable");
  });

  test("resolveAgyProjectId matches registered projects and falls back cleanly", () => {
    const projectsDir = path.join(dir, "projects");
    mkdirSync(projectsDir, { recursive: true });
    writeFileSync(
      path.join(projectsDir, "default-cli-project.json"),
      JSON.stringify({ id: "default-cli-project", projectResources: {} }),
    );
    writeFileSync(
      path.join(projectsDir, "outside.json"),
      JSON.stringify({ id: "outside-of-project", projectResources: {} }),
    );
    writeFileSync(
      path.join(projectsDir, "obsidian.json"),
      JSON.stringify({
        id: "proj-obsidian",
        projectResources: {
          resources: [
            {
              folderUri: "file:///home/samuel/Insync/user%40example.com/Google%20Drive/Obsidian",
            },
          ],
        },
      }),
    );
    writeFileSync(
      path.join(projectsDir, "parent.json"),
      JSON.stringify({
        id: "proj-parent",
        projectResources: {
          resources: [{ folderUri: "file:///home/samuel/repos" }],
        },
      }),
    );
    writeFileSync(
      path.join(projectsDir, "child.json"),
      JSON.stringify({
        id: "proj-child",
        projectResources: {
          resources: [{ gitFolder: { folderUri: "file:///home/samuel/repos/child" } }],
        },
      }),
    );
    const missingCfg = path.join(dir, "missing-bridge.json");
    const baseDeps: PeerDeps = {
      env: { OPENCODE_AGY_BRIDGE_CONFIG: missingCfg },
      agyProjectsDir: projectsDir,
    };
    expect(
      resolveAgyProjectId({ projectId: "explicit-id", cwd: "/home/samuel/repos" }, baseDeps),
    ).toBe("explicit-id");
    expect(
      resolveAgyProjectId(
        { cwd: "/home/samuel/Insync/user@example.com/Google Drive/Obsidian/06 — Travel" },
        baseDeps,
      ),
    ).toBe("proj-obsidian");
    expect(resolveAgyProjectId({ cwd: "/home/samuel/repos/child/src" }, baseDeps)).toBe(
      "proj-child",
    );
    expect(resolveAgyProjectId({ cwd: "/home/samuel/repos/other" }, baseDeps)).toBe("proj-parent");
    expect(resolveAgyProjectId({ cwd: "/home/samuel/unregistered" }, baseDeps)).toBe(
      DEFAULT_AGY_PROJECT_ID,
    );
  });

  test("resolveAgyDefaultModel checks env, bridge config, and settings.json", () => {
    const settingsPath = path.join(dir, "settings.json");
    const bridgeCfg = path.join(dir, "bridge.json");
    writeFileSync(settingsPath, JSON.stringify({ model: "Orchestrator (Neon)" }));
    expect(mapAgyModelDisplayName("Orchestrator (Neon)")).toBe("gemini-pro-orchestrator-neon");
    expect(mapAgyModelDisplayName("Gemini Helium (High)")).toBe("gemini-helium-high");
    expect(mapAgyModelDisplayName("gemini-4-neon-xhigh")).toBe("gemini-4-neon-xhigh");
    expect(mapAgyModelDisplayName("Unknown Model Label")).toBeUndefined();

    expect(
      resolveAgyDefaultModel({
        env: { OPENCODE_AGY_BRIDGE_CONFIG: path.join(dir, "missing.json") },
        agySettingsPath: settingsPath,
      }),
    ).toBe("gemini-pro-orchestrator-neon");

    writeFileSync(bridgeCfg, JSON.stringify({ defaultAgyModel: "gemini-helium-high" }));
    expect(
      resolveAgyDefaultModel({
        env: { OPENCODE_AGY_BRIDGE_CONFIG: bridgeCfg },
        agySettingsPath: settingsPath,
      }),
    ).toBe("gemini-helium-high");

    expect(
      resolveAgyDefaultModel({
        env: {
          OPENCODE_AGY_BRIDGE_CONFIG: bridgeCfg,
          AGY_DEFAULT_MODEL: "Gemini Neon (High)",
        },
        agySettingsPath: settingsPath,
      }),
    ).toBe("gemini-4-neon-high");
  });

  test("createAgyConversation handles visible, hidden, plan mode, and missing daemon", async () => {
    const info = path.join(dir, "cli-server.json");
    const settingsPath = path.join(dir, "settings.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    writeFileSync(settingsPath, JSON.stringify({ model: "Orchestrator (Neon)" }));
    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, body });
      if (url.endsWith("/CreateConversation")) {
        return jsonResponse({
          conversation: {
            id: "conv-created",
            metadata: { projectId: "default-cli-project" },
            annotations: { title: "Check" },
            state: { runState: "RUN_STATE_IDLE" },
          },
        });
      }
      if (url.endsWith("/UpdateConversation")) {
        return jsonResponse({});
      }
      if (url.endsWith("/SendUserCascadeMessage")) {
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const deps: PeerDeps = {
      env: {
        AGY_REMOTE_INSTANCE_ID: "inst",
        OPENCODE_AGY_BRIDGE_CONFIG: path.join(dir, "missing.json"),
      },
      agyDaemonInfoPath: info,
      agyProjectsDir: path.join(dir, "missing-projects"),
      agySettingsPath: settingsPath,
      fetchFn,
    };

    const hidden = await createAgyConversation(
      { prompt: "review this", title: "Check", mode: "plan", tags: ["audit"], hidden: true },
      deps,
    );
    expect(hidden.ok).toBe(true);
    if (hidden.ok) {
      expect(hidden.peer.sessionId).toBe("conv-created");
      expect(hidden.peer.projectId).toBe("default-cli-project");
      expect(hidden.peer.archived).toBe(true);
      expect(hidden.peer.runState).toBe("running");
      expect(hidden.peer.link).toBe("https://antigravity.google.com/remote/r/inst/c/conv-created");
    }
    expect(requests[0]?.url).toEndWith("/CreateConversation");
    expect(requests[0]?.body).toEqual({
      projectId: "default-cli-project",
      title: "Check",
      model: "gemini-pro-orchestrator-neon",
      tags: ["audit"],
    });
    expect(requests[1]?.url).toEndWith("/UpdateConversation");
    expect(requests[1]?.body).toEqual({
      conversationId: "conv-created",
      annotations: { archived: true, tags: ["audit"] },
    });
    expect(requests[2]?.url).toEndWith("/SendUserCascadeMessage");
    expect(requests[2]?.body).toEqual({
      cascadeId: "conv-created",
      items: [{ text: "/plan review this" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-pro-orchestrator-neon" } },
    });

    const visibleReqs: Array<{ url: string; body: unknown }> = [];
    const visible = await createAgyConversation(
      { prompt: "visible prompt", title: "Visible" },
      {
        ...deps,
        fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}"));
          visibleReqs.push({ url, body });
          return jsonResponse({
            conversation: {
              id: "conv-vis",
              metadata: { projectId: "default-cli-project" },
              annotations: { title: "Visible" },
              state: { runState: "RUN_STATE_RUNNING" },
            },
          });
        }) as unknown as typeof fetch,
      },
    );
    expect(visible.ok).toBe(true);
    expect(visibleReqs.length).toBe(1);
    expect(visibleReqs[0]?.body).toEqual({
      projectId: "default-cli-project",
      title: "Visible",
      model: "gemini-pro-orchestrator-neon",
      prompt: [{ text: "visible prompt" }],
    });

    let sendCalledOnArchiveFail = false;
    const archiveFail = await createAgyConversation(
      { prompt: "must stay hidden", hidden: true },
      {
        ...deps,
        fetchFn: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith("/CreateConversation")) {
            return jsonResponse({
              conversation: {
                id: "conv-fail",
                metadata: { projectId: "default-cli-project" },
                state: { runState: "RUN_STATE_IDLE" },
              },
            });
          }
          if (url.endsWith("/UpdateConversation")) {
            return jsonResponse({ error: "boom" }, 500);
          }
          if (url.endsWith("/SendUserCascadeMessage")) {
            sendCalledOnArchiveFail = true;
          }
          return jsonResponse({}, 404);
        }) as unknown as typeof fetch,
      },
    );
    expect(archiveFail.ok).toBe(false);
    expect(sendCalledOnArchiveFail).toBe(false);

    const down = await createAgyConversation(
      { prompt: "hello" },
      { ...deps, agyDaemonInfoPath: path.join(dir, "missing-daemon.json") },
    );
    expect(down.ok).toBe(false);
    if (!down.ok) {
      expect(down.error).toContain("unavailable");
    }
  });

  test("findAgyTranscriptMessages extracts only user/planner text", () => {
    const transcript = path.join(dir, "transcript.jsonl");
    const lines = [
      { type: "USER_INPUT", content: "hello\r\nworld", created_at: "t1" },
      { type: "GENERIC", content: "tool output" },
      { type: "PLANNER_RESPONSE", content: "answer", created_at: "t2" },
    ];
    writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join("\n"));
    const messages = extractAgyTranscriptMessages(transcript);
    expect(messages).toEqual([
      { role: "user", ts: "t1", text: "hello\nworld" },
      { role: "assistant", ts: "t2", text: "answer" },
    ]);
  });
});

describe("peer bridge core", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let nowMs: number;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bridge-core-"));
    env = {
      OPENCODE_AGY_BRIDGE_STATE_DIR: dir,
      OPENCODE_AGY_BRIDGE_COOLDOWN_SECONDS: "15",
      AGY_REMOTE_INSTANCE_ID: "inst",
      OPENCODE_AGY_BRIDGE_OPENCODE_URL: "https://oc.example",
    };
    nowMs = 1_700_000_000_000;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const resolvePeer = async (agent: "agy" | "opencode", sessionId: string) => ({
    found: true,
    archived: false,
    title: `${agent}:${sessionId}`,
  });

  test("handleList merges sources and reports source failures", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const svc = path.join(dir, "service.json");
    writeFileSync(svc, JSON.stringify({ url: "http://127.0.0.1:49374", password: "pw" }));
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("ListConversations")) {
        return jsonResponse({
          conversations: [
            {
              id: "c1",
              annotations: { title: "AGY One", archived: false },
              state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T10:00:00Z" },
            },
          ],
        });
      }
      if (url.endsWith("/api/session")) {
        return jsonResponse({
          data: [
            {
              id: "ses_1",
              title: "OC One",
              time: { updated: 2000, busy: 2, idle: 1 },
              location: { directory: "/work" },
            },
          ],
        });
      }
      if (url.endsWith("/api/session/active")) {
        return jsonResponse({ data: { ses_1: { type: "running" } } });
      }
      return jsonResponse({ data: null }, 404);
    }) as unknown as typeof fetch;
    const res = await handleList(
      {},
      {
        env,
        fetchFn,
        agyDaemonInfoPath: info,
        opencodeServiceInfoPaths: [svc],
        nowMs: () => nowMs,
      },
    );
    expect(res.ok).toBe(true);
    expect(res.sources).toEqual({ agy: { ok: true }, opencode: { ok: true } });
    expect(res.peers.map((p) => p.peerKey)).toEqual(["agy:c1", "opencode:ses_1"]);
    expect(res.peers[0]?.link).toBe("https://antigravity.google.com/remote/r/inst/c/c1");
    expect(res.peers[1]?.link).toBe("https://oc.example/?session=ses_1");
    expect(res.peers[1]?.runState).toBe("running");
  });

  test("handleRead reads agy transcript via resolvePeer override", async () => {
    const brain = path.join(dir, "brain");
    const transcript = path.join(brain, "c1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "u".repeat(120), created_at: "t1" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "answer", created_at: "t2" }),
      ].join("\n"),
    );
    const res = await handleRead(
      { target: "agy:c1", limit: 5, maxChars: 60 },
      { env, resolvePeer, agyBrainDir: brain, nowMs: () => nowMs },
    );
    expect(res.messages.length).toBe(2);
    expect(res.messages[0]?.text.endsWith("…")).toBe(true);
    expect(res.messages[1]?.text).toBe("answer");
    expect(res.link).toBe("https://antigravity.google.com/remote/r/inst/c/c1");
  });

  test("handleRead reads OpenCode messages newest-first API in chronological order", async () => {
    const svc = path.join(dir, "service.json");
    writeFileSync(svc, JSON.stringify({ url: "http://127.0.0.1:49374", password: "pw" }));
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/session/ses_1/message")) {
        return jsonResponse({
          data: [
            {
              type: "assistant",
              content: [{ type: "text", text: "msg 4 newest" }],
              time: { created: 4000 },
            },
            { type: "user", text: "msg 3", time: { created: 3000 } },
            {
              type: "assistant",
              content: [
                { type: "reasoning", text: "secret" },
                { type: "text", text: "msg 2 visible" },
                { type: "tool", text: "ignored" },
              ],
              time: { created: 2000 },
            },
            { type: "synthetic", text: "skip" },
            { type: "user", text: "msg 1 oldest", time: { created: 1000 } },
          ],
        });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const res = await handleRead(
      { target: "ses_1", limit: 2 },
      { env, fetchFn, opencodeServiceInfoPaths: [svc], resolvePeer, nowMs: () => nowMs },
    );
    expect(res.messages.map((m) => m.text)).toEqual(["msg 3", "msg 4 newest"]);
    expect(res.total).toBe(4);
  });

  test("handleSend accepts long messages, enforces cooldown, reply guard, and removes failed deliveries", async () => {
    let delivered = true;
    const deliveries: Array<{ rawText: string }> = [];
    const deps: PeerDeps = {
      env,
      resolvePeer,
      nowMs: () => nowMs,
      deliver: async (req) => {
        deliveries.push(req);
        return { delivered, transport: "test" };
      },
    };
    const longRes = await handleSend(
      { target: "opencode:ses_long", text: "x".repeat(2000), from: "agy:c1" },
      deps,
    );
    expect(longRes.delivered).toBe(true);
    expect(deliveries[0]?.rawText.length).toBe(2000);

    const first = await handleSend(
      { target: "opencode:ses_1", text: "hello", kind: "request", from: "agy:c1" },
      deps,
    );
    expect(first.delivered).toBe(true);
    expect(first.links.to).toBe("https://oc.example/?session=ses_1");
    expect(deliveries[1]).toMatchObject({
      text: "[peer from=agy:c1 kind=request] hello",
      rawText: "hello",
    });
    await expect(
      handleSend({ target: "opencode:ses_1", text: "again", from: "agy:c1" }, deps),
    ).rejects.toThrow("rate limit");

    nowMs += 16_000;
    await expect(
      handleSend(
        { target: "opencode:ses_1", text: "unprompted reply", kind: "reply", from: "agy:c1" },
        deps,
      ),
    ).rejects.toThrow("Reply loop guard");

    nowMs += 16_000;
    delivered = false;
    const failed = await handleSend(
      { target: "agy:c1", text: "reply", kind: "reply", from: "opencode:ses_1" },
      deps,
    );
    expect(failed.delivered).toBe(false);
    expect(readState(statePaths(deps).statePath).messageLog.length).toBe(2);

    nowMs += 16_000;
    delivered = true;
    const okReply = await handleSend(
      { target: "agy:c1", text: "reply ok", kind: "reply", from: "opencode:ses_1" },
      deps,
    );
    expect(okReply.delivered).toBe(true);
    expect(readState(statePaths(deps).statePath).messageLog.length).toBe(3);
  });

  test("handleSend to agy uses daemon RPC and never spawns a headless CLI branch", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const requests: Array<{ url: string; body: unknown }> = [];
    let spawnCalls = 0;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, body });
      if (url.endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return jsonResponse({
          executorMetadata: [
            { cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } } },
          ],
        });
      }
      if (url.endsWith("/SendUserCascadeMessage")) {
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const deps: PeerDeps = {
      env: { ...env, OPENCODE_AGY_BRIDGE_COOLDOWN_SECONDS: "0" },
      resolvePeer,
      nowMs: () => nowMs,
      agyDaemonInfoPath: info,
      fetchFn,
      spawnDetached: () => {
        spawnCalls++;
        return { ok: true };
      },
    };
    const res = await handleSend(
      { target: "agy:c1", text: "delta body", kind: "delta", from: "opencode:ses_sender" },
      deps,
    );
    expect(res.delivered).toBe(true);
    expect(res.transport).toBe("agy-daemon-rpc");
    expect(spawnCalls).toBe(0);
    const sendReq = requests.find((r) => r.url.endsWith("/SendUserCascadeMessage"));
    expect(sendReq?.body).toEqual({
      cascadeId: "c1",
      items: [{ text: "[peer from=opencode:ses_sender kind=delta] delta body" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } },
    });
  });

  test("handleSend fails closed when agy daemon is unavailable", async () => {
    let spawnCalls = 0;
    const deps: PeerDeps = {
      env: { ...env, ANTIGRAVITY_DAEMON_INFO_PATH: path.join(dir, "missing-daemon.json") },
      resolvePeer,
      nowMs: () => nowMs,
      spawnDetached: () => {
        spawnCalls++;
        return { ok: true };
      },
    };
    const res = await handleSend(
      { target: "agy:c1", text: "delta", kind: "delta", from: "opencode:ses_sender" },
      deps,
    );
    expect(res.delivered).toBe(false);
    expect(res.transport).toBe("agy-daemon-rpc");
    expect(res.detail).toContain("unavailable");
    expect(spawnCalls).toBe(0);
    expect(readState(statePaths(deps).statePath).messageLog.length).toBe(0);
  });

  test("handleSpawn uses daemon RPC for agy (never CLI) and passes --archived for hidden opencode", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, body });
      if (url.endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return jsonResponse({
          executorMetadata: [
            { cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } } },
          ],
        });
      }
      if (url.endsWith("/SendUserCascadeMessage")) {
        return jsonResponse({});
      }
      if (url.endsWith("/CreateConversation")) {
        return jsonResponse({
          conversation: {
            id: "conv-new",
            metadata: { projectId: "default-cli-project" },
            annotations: { title: "New AGY" },
            state: { runState: "RUN_STATE_RUNNING" },
          },
        });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const deps: PeerDeps = {
      env: { ...env, OPENCODE_AGY_BRIDGE_CONFIG: path.join(dir, "missing.json") },
      resolvePeer,
      nowMs: () => nowMs,
      agyDaemonInfoPath: info,
      agyProjectsDir: path.join(dir, "missing-projects"),
      agySettingsPath: path.join(dir, "missing-settings.json"),
      fetchFn,
      spawnDetached: (cmd, args, cwd) => {
        calls.push({ cmd, args, cwd });
        return { ok: true };
      },
    };
    const agyRes = await handleSpawn(
      { target: "agy:c1", text: "continue", mode: "plan", model: "gemini-4-neon-high" },
      deps,
    );
    expect(agyRes.ok).toBe(true);
    expect(agyRes.spawned).toBe(true);
    expect(agyRes.transport).toBe("agy-daemon-rpc");
    expect(calls.length).toBe(0);
    expect(requests.find((r) => r.url.endsWith("/SendUserCascadeMessage"))?.body).toEqual({
      cascadeId: "c1",
      items: [{ text: "/plan continue" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-4-neon-high" } },
    });

    const newAgyRes = await handleSpawn(
      { agent: "agy", text: "start", title: "New AGY", cwd: "/tmp/unregistered" },
      deps,
    );
    expect(newAgyRes.ok).toBe(true);
    expect(newAgyRes.transport).toBe("agy-daemon-rpc");
    expect(newAgyRes.peer?.sessionId).toBe("conv-new");
    expect(newAgyRes.link).toBe("https://antigravity.google.com/remote/r/inst/c/conv-new");
    expect(calls.length).toBe(0);

    const newAgyFail = await handleSpawn(
      { agent: "agy", text: "start" },
      { ...deps, agyDaemonInfoPath: path.join(dir, "missing-daemon.json") },
    );
    expect(newAgyFail.ok).toBe(false);
    expect(newAgyFail.spawned).toBe(false);
    expect(newAgyFail.transport).toBe("agy-daemon-rpc");
    expect(calls.length).toBe(0);

    const newRes = await handleSpawn(
      { agent: "opencode", text: "new task", title: "T", cwd: "/tmp/oc-dir", hidden: true },
      deps,
    );
    expect(newRes.peer).toBeNull();
    expect(calls[0]?.cmd).toBe("opencode");
    expect(calls[0]?.args.slice(0, 4)).toEqual(["run", "--agent", "build", "--auto"]);
    expect(calls[0]?.args).toContain("--archived");
    expect(calls[0]?.args).toContain("--title");
    expect(calls[0]?.cwd).toBe("/tmp/oc-dir");

    const planRes = await handleSpawn(
      { agent: "opencode", text: "plan task", mode: "plan", cwd: "/tmp/oc-dir" },
      deps,
    );
    expect(planRes.ok).toBe(true);
    expect(calls[1]?.args.slice(0, 3)).toEqual(["run", "--agent", "plan"]);

    await expect(handleSpawn({ text: "bad", mode: "nope" }, deps)).rejects.toThrow("Invalid mode");

    const failDeps: PeerDeps = {
      env,
      resolvePeer,
      nowMs: () => nowMs,
      spawnDetached: async () => ({ ok: false, detail: "spawn E2BIG" }),
    };
    const failRes = await handleSpawn({ agent: "opencode", text: "too large" }, failDeps);
    expect(failRes.ok).toBe(false);
    expect(failRes.spawned).toBe(false);
    expect(failRes.detail).toBe("spawn E2BIG");
    expect(failRes.note).toBeUndefined();
  });

  test("handleSpawn without overrides continues agy via daemon RPC", async () => {
    const info = path.join(dir, "cli-server.json");
    writeFileSync(info, JSON.stringify({ pid: process.pid, port: 43123, csrfToken: "tok" }));
    let spawnCalls = 0;
    const bodies: unknown[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return jsonResponse({
          executorMetadata: [
            { cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } } },
          ],
        });
      }
      if (url.endsWith("/SendUserCascadeMessage")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;
    const deps: PeerDeps = {
      env,
      resolvePeer,
      nowMs: () => nowMs,
      agyDaemonInfoPath: info,
      fetchFn,
      spawnDetached: () => {
        spawnCalls++;
        return { ok: true };
      },
    };
    const res = await handleSpawn({ target: "agy:c1", text: "continue" }, deps);
    expect(res.ok).toBe(true);
    expect(res.spawned).toBe(true);
    expect(res.transport).toBe("agy-daemon-rpc");
    expect(spawnCalls).toBe(0);
    expect(bodies[0]).toEqual({
      cascadeId: "c1",
      items: [{ text: "continue" }],
      cascadeConfig: { plannerConfig: { modelName: "gemini-helium-medium" } },
    });
  });

  test("spawnDetached surfaces async spawn errors instead of returning ok", async () => {
    const res = await spawnDetached(process.execPath, ["-e", ""], "/nonexistent-bridge-cwd-check");
    expect(res.ok).toBe(false);
    expect(res.detail).toBeTruthy();
  });
});
