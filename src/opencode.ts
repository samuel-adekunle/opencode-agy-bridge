import { readFileSync } from "node:fs";
import { Plugin, Skill } from "@opencode/plugin";
import { deliverPeerMessage, handleList, handleRead, handleSend, handleSpawn } from "./peer";
import type { PeerDeps } from "./runtime";
import type { AgentKind } from "./types";

const SKILL_FALLBACK = `---
name: opencode-agy-bridge
description: Bridge Antigravity (agy) conversations and OpenCode V2 sessions with list, read, send, and spawn tools plus clickable deep links.
---

Use the native \`peer\` tools (\`tools.peer.list\`, \`tools.peer.read\`, \`tools.peer.send\`, \`tools.peer.spawn\`) or the \`opencode-agy-bridge\` CLI to list peers, read recent messages, send guarded peer messages, and spawn turns across harnesses.
`;

function loadSkillContent(): string {
  try {
    return readFileSync(new URL("../skills/opencode-agy-bridge/SKILL.md", import.meta.url), "utf8");
  } catch {
    return SKILL_FALLBACK;
  }
}

export interface PeerBridgePluginOptions {
  deps?: Partial<PeerDeps>;
}

export function createPeerBridgePlugin(overrides: PeerBridgePluginOptions = {}) {
  return Plugin.define({
    id: "opencode-agy-bridge",
    async setup(ctx) {
      const pluginOptions = (ctx.options ?? {}) as Readonly<Record<string, unknown>>;
      const optionDeps: Partial<PeerDeps> = {};
      if (typeof pluginOptions.opencodeUrl === "string" && pluginOptions.opencodeUrl.trim()) {
        optionDeps.opencodeUrl = pluginOptions.opencodeUrl.trim();
      }
      if (typeof pluginOptions.agyInstanceId === "string" && pluginOptions.agyInstanceId.trim()) {
        optionDeps.agyInstanceId = pluginOptions.agyInstanceId.trim();
      }
      if (ctx.location?.directory) {
        optionDeps.cwd = ctx.location.directory;
      }
      const baseDeps: PeerDeps = { ...overrides.deps, ...optionDeps };
      const mergedDeps: PeerDeps = {
        ...baseDeps,
        deliver:
          overrides.deps?.deliver ??
          (async (request) => {
            if (request.target.agent === "opencode") {
              try {
                await ctx.session.prompt({
                  sessionID: request.target.sessionId,
                  text: request.text,
                });
                return { delivered: true, transport: "opencode-session-prompt" };
              } catch (err) {
                const fallback = await deliverPeerMessage(
                  { target: request.target, text: request.text },
                  { ...baseDeps, deliver: undefined },
                );
                if (fallback.delivered) {
                  return fallback;
                }
                return {
                  delivered: false,
                  transport: "opencode-session-prompt",
                  detail: `${err instanceof Error ? err.message : String(err)}; ${fallback.detail ?? "fallback failed"}`,
                };
              }
            }
            return deliverPeerMessage(
              { target: request.target, text: request.text },
              { ...baseDeps, deliver: undefined },
            );
          }),
      };

      const runTool = async (fn: () => Promise<unknown>) => {
        try {
          return { content: JSON.stringify(await fn(), null, 2) };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
            metadata: { ok: false },
          };
        }
      };

      const registrations: Array<{ dispose: () => Promise<void> }> = [];

      const toolReg = await ctx.tool.transform((editor) => {
        editor.namespace({
          name: "peer",
          description:
            "Bridge Antigravity (agy) conversations and OpenCode V2 sessions (list, read, send, spawn).",
        });
        const options = { namespace: "peer", codemode: true };
        editor.add({
          name: "list",
          description:
            "List active Antigravity conversations and OpenCode sessions with canonical peer keys and clickable deep links.",
          input: {
            type: "object",
            properties: {
              includeArchived: { type: "boolean" },
              limit: { type: "integer", minimum: 1, maximum: 100 },
            },
            additionalProperties: false,
          },
          options,
          execute: async (input) => {
            const args = (input ?? {}) as Record<string, unknown>;
            return runTool(() =>
              handleList(
                {
                  includeArchived: args.includeArchived === true,
                  limit: typeof args.limit === "number" ? args.limit : undefined,
                },
                mergedDeps,
              ),
            );
          },
        });
        editor.add({
          name: "read",
          description:
            "Read the most recent user and assistant messages from an Antigravity conversation or OpenCode session.",
          input: {
            type: "object",
            properties: {
              target: {
                type: "string",
                description: "Peer target as <agent:id>, e.g. agy:<uuid> or opencode:<ses_id>",
              },
              limit: { type: "integer", minimum: 1, maximum: 50 },
              maxChars: { type: "integer", minimum: 50, maximum: 4000 },
            },
            required: ["target"],
            additionalProperties: false,
          },
          options,
          execute: async (input) => {
            const args = (input ?? {}) as Record<string, unknown>;
            return runTool(() =>
              handleRead(
                {
                  target: String(args.target ?? ""),
                  limit: typeof args.limit === "number" ? args.limit : undefined,
                  maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
                },
                mergedDeps,
              ),
            );
          },
        });
        editor.add({
          name: "send",
          description:
            "Send a guarded peer message (15s per-direction cooldown, one reply per cycle) to another peer.",
          input: {
            type: "object",
            properties: {
              target: {
                type: "string",
                description: "Peer target as <agent:id>, e.g. agy:<uuid> or opencode:<ses_id>",
              },
              text: { type: "string", description: "Concise delta, request, reply, or notify" },
              kind: { type: "string", enum: ["request", "delta", "reply", "notify"] },
            },
            required: ["target", "text"],
            additionalProperties: false,
          },
          options,
          execute: async (input, context) => {
            const args = (input ?? {}) as Record<string, unknown>;
            return runTool(() =>
              handleSend(
                {
                  target: String(args.target ?? ""),
                  text: String(args.text ?? ""),
                  kind: typeof args.kind === "string" ? args.kind : "request",
                  from: `opencode:${context.sessionID}`,
                },
                mergedDeps,
              ),
            );
          },
        });
        editor.add({
          name: "spawn",
          description:
            "Start or continue a turn on an Antigravity conversation or OpenCode session, or launch a new background session.",
          input: {
            type: "object",
            properties: {
              target: {
                type: "string",
                description: "Optional peer target to continue; omit to start a new session",
              },
              agent: {
                type: "string",
                enum: ["agy", "opencode"],
                description: "Agent for a new session when target is omitted (default: agy)",
              },
              text: { type: "string", description: "Prompt text to run" },
              mode: { type: "string", enum: ["plan", "accept-edits", "auto"] },
              model: { type: "string" },
              title: {
                type: "string",
                description: "Title for a new agy conversation or OpenCode session",
              },
              projectId: {
                type: "string",
                description:
                  "Optional Antigravity project ID for a new agy conversation (defaults to auto-matching cwd against registered projects, else default-cli-project)",
              },
              cwd: {
                type: "string",
                description:
                  "Optional working directory used for agy project auto-matching or OpenCode CLI spawn",
              },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "Optional tags recorded on a new agy conversation",
              },
              hidden: {
                type: "boolean",
                description:
                  "When true, immediately archive a new agy conversation (UpdateConversation) or pass --archived to a new OpenCode run so it stays out of the active sidebar",
              },
            },
            required: ["text"],
            additionalProperties: false,
          },
          options,
          execute: async (input) => {
            const args = (input ?? {}) as Record<string, unknown>;
            const agent: AgentKind | undefined =
              args.agent === "agy" || args.agent === "opencode" ? args.agent : undefined;
            const tags = Array.isArray(args.tags)
              ? args.tags.filter((tag): tag is string => typeof tag === "string")
              : undefined;
            return runTool(() =>
              handleSpawn(
                {
                  target: typeof args.target === "string" ? args.target : undefined,
                  agent,
                  text: String(args.text ?? ""),
                  mode: typeof args.mode === "string" ? args.mode : undefined,
                  model: typeof args.model === "string" ? args.model : undefined,
                  title: typeof args.title === "string" ? args.title : undefined,
                  projectId: typeof args.projectId === "string" ? args.projectId : undefined,
                  cwd: typeof args.cwd === "string" ? args.cwd : undefined,
                  tags,
                  hidden: args.hidden === true,
                },
                mergedDeps,
              ),
            );
          },
        });
      });
      registrations.push(toolReg);

      const skillReg = await ctx.skill.transform((editor) => {
        editor.add({
          id: Skill.ID.make("opencode-agy-bridge"),
          name: Skill.Name.make("opencode-agy-bridge"),
          description:
            "Bridge Antigravity (agy) conversations and OpenCode V2 sessions: list peers, read recent messages, send guarded peer messages, spawn turns, and render clickable deep links.",
          autoinvoke: true,
          path: "/plugin/opencode-agy-bridge/SKILL.md" as unknown as typeof editor extends {
            add(skill: infer S): void;
          }
            ? S extends { path: infer P }
              ? P
              : never
            : never,
          content: loadSkillContent(),
        });
      });
      registrations.push(skillReg);

      return async () => {
        for (const registration of registrations) {
          try {
            await registration.dispose();
          } catch {}
        }
      };
    },
  });
}

export default createPeerBridgePlugin();
