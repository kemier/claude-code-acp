import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  RequestError,
  type Agent,
  type AgentSideConnection,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type PromptRequest,
  type PromptResponse,
  type CancelNotification,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type ToolKind,
  type ToolCallContent,
  type ToolCallLocation,
} from "@agentclientprotocol/sdk";
import { SessionStore, type SessionInfo } from "./session-store.js";
import { buildMidTurnModeChangeNotice, shouldAnnounceModeChange } from "./plan-mode-notice.js";
import { PlanModeToolXmlFilter, type PlanModeToolCall } from "./plan-mode-tool-xml.js";
import { ClaudeRunner, isProxyBaseUrl, type StreamEvent, type McpServerConfig } from "./claude-runner.js";
import { logger } from "./logger.js";
import {
  buildEndpointSpawnEnv,
  findAcpEndpoint,
  getAcpEndpoints,
  getAvailableModelsFromSettings,
  getClaudeEnv,
  getDefaultEffortFromSettings,
  getDefaultEndpointId,
  getDefaultModelFromSettings,
  resolveBackendModel,
} from "./claude-settings.js";
import { filterHealthyEndpoints } from "./endpoint-health.js";
import {
  validateCwd,
  validateMcpCommand,
  validateMcpArgs,
} from "./validation.js";
import { isAbsolute as isAbsolutePath, relative as relativePath, resolve as resolvePath, join as joinPath } from "node:path";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";

function generateSessionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Normalize the ACP `mcpServers` request param into internal
 * `McpServerConfig[]` (the shape `claude-runner.buildMcpArgs` consumes).
 *
 * Accepts the ACP *wire* shape (`McpServerStdio`: flat
 * `{name, command, args, env: EnvVariable[]}` — what vscode-acp sends in
 * newSession/loadSession/resumeSession) as well as the legacy nested
 * `{transport: {type, command, args, env}}` form, and normalizes `env` to a
 * `Record<string,string>`. Non-stdio entries are dropped.
 */
function normalizeMcpServers(servers: any[]): McpServerConfig[] {
  return servers
    .filter(
      (s: any) =>
        (s && s.transport && s.transport.type === "stdio") ||
        (s && s.command && typeof s.command === "string")
    )
    .map((s: any) => {
      const t = s.transport && s.transport.type === "stdio" ? s.transport : s;
      const command = t.command;
      const args = t.args ?? [];
      // env may be the ACP wire form (Array<{name,value}>) or a plain object.
      const rawEnv = t.env;
      const env: Record<string, string> = {};
      if (Array.isArray(rawEnv)) {
        for (const v of rawEnv) {
          if (v && typeof v.name === "string" && typeof v.value === "string") {
            env[v.name] = v.value;
          }
        }
      } else if (rawEnv && typeof rawEnv === "object") {
        for (const [k, val] of Object.entries(rawEnv)) {
          env[k] = String(val);
        }
      }
      try {
        validateMcpCommand(command);
        validateMcpArgs(args);
      } catch (err) {
        throw RequestError.invalidParams(
          `Invalid MCP server config: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return {
        name: s.name ?? s.id ?? "unknown",
        transport: {
          type: "stdio" as const,
          command,
          args,
          env,
        },
      };
    });
}

// Monotonic id for one-shot agent_message_chunk emits (slash-command
// responses, status notices). Each gets a distinct id so a client grouping
// by messageId treats each as its own message (never merges them with
// adjacent assistant text). See ACP spec: ContentChunk.messageId.
let commandMessageCounter = 0;
function nextCommandMessageId(): string {
  return `cmd_msg_${++commandMessageCounter}`;
}

/**
 * One ACP prompt block, narrowed to the fields this adapter reads.
 * `resource` carries inline text when the client was told `embeddedContext`
 * is supported. `resource_link` is a path the model can open itself.
 */
export interface PromptContextBlock {
  type: string;
  text?: string;
  name?: string;
  uri?: string | null;
  resource?: { uri?: string | null; text?: string };
}

function xmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

/** `file://` path plus the `#Lstart:end` fragment Zed/vscode-acp put on a selection. */
function fileUriParts(uri: string): { path: string; directory: boolean; start: number; end: number } | null {
  if (!uri.startsWith("file:")) return null;
  try {
    const url = new URL(uri);
    const path = fileURLToPath(url).replace(/[\\/]+$/, "");
    const directory = url.pathname.endsWith("/");
    const fragment = decodeURIComponent(url.hash.replace(/^#/, ""));
    const range = /^L(\d+)(?::(\d+))?$/.exec(fragment);
    if (!range) {
      return { path, directory, start: 0, end: 0 };
    }
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : start;
    return { path, directory, start, end };
  } catch {
    return null;
  }
}

function formatEmbeddedResource(uri: string | null | undefined, text: string): string {
  const file = uri ? fileUriParts(uri) : null;
  if (file && !file.directory && file.start > 0) {
    const lines = file.start === file.end ? String(file.start) : `${file.start}-${file.end}`;
    return `<ide_selection path="${xmlAttr(file.path)}" lines="${lines}">\n${text}\n</ide_selection>`;
  }
  if (file && !file.directory) {
    return `<file path="${xmlAttr(file.path)}">\n${text}\n</file>`;
  }
  if (file && file.directory) {
    return `<directory path="${xmlAttr(file.path)}">\n${text}\n</directory>`;
  }
  // Clipboard, terminal, diagnostics, and memory already carry their own tags.
  return text;
}

function formatResourceLink(name: string | undefined, uri: string | null | undefined): string {
  const file = uri ? fileUriParts(uri) : null;
  if (file && !file.directory && file.start > 0) {
    const lines = file.start === file.end ? String(file.start) : `${file.start}-${file.end}`;
    return `<ide_selection path="${xmlAttr(file.path)}" lines="${lines}" />`;
  }
  if (file && file.directory) {
    return `<directory path="${xmlAttr(file.path)}" />`;
  }
  if (file) {
    const label = name ? ` name="${xmlAttr(name)}"` : "";
    return `<file path="${xmlAttr(file.path)}"${label} />`;
  }
  if (uri && name) return `[Attached: ${name} ${uri}]`;
  if (uri) return `[Attached: ${uri}]`;
  if (name) return `[Attached: ${name}]`;
  return "";
}

/**
 * Flatten an ACP prompt into the single string the Claude CLI receives.
 *
 * The CLI has no content-block channel for editor context. Keeping only
 * `type: "text"` dropped every selection, `@file`, and `@folder`: the chat
 * pill still said "Selected code: …" while the model was told nothing was
 * attached. Inline `resource` text (the selection body) and keep a
 * `resource_link` as a path the model can Read.
 *
 * Order matches the client: broader context, then the selection, then the
 * user's sentence.
 */
export function promptBlocksToText(blocks: ReadonlyArray<PromptContextBlock>): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.length > 0) {
        parts.push(block.text);
      }
      continue;
    }
    if (block.type === "resource") {
      const resource = block.resource;
      if (resource && typeof resource.text === "string" && resource.text.length > 0) {
        parts.push(formatEmbeddedResource(resource.uri, resource.text));
      }
      continue;
    }
    if (block.type === "resource_link") {
      const line = formatResourceLink(block.name, block.uri);
      if (line) parts.push(line);
    }
  }
  return parts.join("\n\n");
}

/**
 * The client's W3C trace context from `session/prompt` `_meta`, as the header
 * lines to hand every claude spawn of this turn.
 *
 * ACP's `_meta` is the only per-turn channel between this adapter and its
 * client: the client spawns us once, and a turn is not a process, so nothing
 * per-turn can arrive through the environment. The `_meta` shape is
 * `{ traceparent, sessionId }` (what vscode-acp's `otelTurnMeta` emits).
 *
 * Empty when the client sends nothing or tracing is off there — callers merge
 * the result unconditionally.
 */
function promptTurnPropagation(params: PromptRequest): Record<string, string> {
  const meta = (params as { _meta?: Record<string, unknown> | null })._meta;
  const raw = typeof meta?.traceparent === "string" ? meta.traceparent.trim() : "";
  // W3C: `00-<32 hex>-<16 hex>-<2 hex>`. A malformed value would become a junk
  // header line on every request, so drop it rather than propagate garbage.
  if (!/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(raw)) {
    return {};
  }
  const headers: Record<string, string> = { traceparent: raw };
  const sessionId =
    typeof meta?.sessionId === "string" ? meta.sessionId.trim() : "";
  if (sessionId) {
    headers["x-session-id"] = sessionId;
  }
  return headers;
}

/** Text blocks only, in order. Slash commands are detected from this, not from attached context. */
function promptProse(blocks: ReadonlyArray<PromptContextBlock>): string {
  return blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/**
 * Converts ACP `image` content blocks into Claude SDK stdin image blocks
 * (Anthropic Messages API shape) for the `--input-format=stream-json` path.
 *
 * ACP `ImageContent` carries base64 `data` + `mimeType`; the CLI's SDK input
 * expects `{"type":"image","source":{"type":"base64","media_type":...,"data":...}}`.
 * Blocks with missing/empty base64 data are skipped (best-effort), matching
 * ericli's `extractPromptImages` behavior.
 */
export function acpImageBlocksToStdinBlocks(
  blocks: ReadonlyArray<{ type: string; data?: unknown; mimeType?: string | null }>,
): import("./claude-runner.js").StdinContentBlock[] {
  const out: import("./claude-runner.js").StdinContentBlock[] = [];
  for (const block of blocks) {
    if (block.type !== "image") continue;
    const data = block.data;
    if (typeof data !== "string" || data.length === 0) continue;
    const mediaType =
      typeof block.mimeType === "string" && block.mimeType.length > 0
        ? block.mimeType
        : "image/png";
    out.push({
      type: "image",
      source: { type: "base64", media_type: mediaType, data },
    });
  }
  return out;
}

const AVAILABLE_MODES = [
  { id: "read-only", name: "Read-only", description: "Requires approval to edit files and run commands." },
  { id: "agent", name: "Agent", description: "Read and edit files, and run commands." },
  { id: "agent-full-access", name: "Agent (full access)", description: "Edit files outside workspace and run commands with network access." },
];

const DEFAULT_MODE = "agent";

// ─── Collaboration mode (Default / Plan) ───────────────────────────────────
const COLLABORATION_MODE_CONFIG_ID = "collaboration_mode";
const DEFAULT_COLLABORATION_MODE = "default";
const PLAN_COLLABORATION_MODE = "plan";

const sessionCollaborationModes = new Map<string, string>();

/**
 * Apply a user-initiated permission-mode change (the Mode picker) and tell the
 * client, keeping every surface consistent:
 *
 *   - store.mode            → persists across restarts + drives buildConfigOptions
 *   - runner perm mode      → the --permission-mode the next claude -p spawn gets
 *                              (WITHOUT this the picker flip only took effect on
 *                              the next turn, and an in-flight turn kept its old
 *                              flags)
 *   - collaboration mode    → the two pickers flip in lockstep (read-only ↔ plan)
 *   - current_mode_update   → legacy `modes` display + permission picker label
 *   - config_option_update  → fresh configOptions so the config pickers re-render
 *
 * This is the single funnel for plan-mode changes: the CLI's native
 * EnterPlanMode/ExitPlanMode tools never fire under headless `claude -p`, so the
 * picker is the only driver and it always routes here.
 */
async function applyModeChange(
  sessionId: string,
  connection: { sessionUpdate: (p: any) => Promise<unknown> },
  store: SessionStore,
  runner?: { setSessionPermissionMode: (m: string | null) => void },
  modeId?: string,
): Promise<void> {
  const mode = modeId ?? store.getMode(sessionId) ?? DEFAULT_MODE;
  // read-only ⇔ plan are the two halves of "plan mode": flipping one flips the
  // other so the permission and collaboration pickers never disagree.
  const collab = mode === "read-only" ? PLAN_COLLABORATION_MODE : DEFAULT_COLLABORATION_MODE;
  sessionCollaborationModes.set(sessionId, collab);
  store.setMode(sessionId, mode);
  runner?.setSessionPermissionMode(mode);
  logger.info(`Session ${sessionId} mode change applied: ${mode} (collab ${collab})`);
  try {
    await connection.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: mode } as any,
    });
    await connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: await buildConfigOptions(store, sessionId),
      } as any,
    });
  } catch {
    /* non-fatal — the next turn still syncs the runner from store.getMode() */
  }
}

function buildModeState(currentModeId: string) {
  return {
    availableModes: AVAILABLE_MODES,
    currentModeId,
  };
}

/**
 * Adapter-neutral method for reporting what a finished subagent found.
 *
 * Not under a `_claude/` prefix: other adapters send the same method with the
 * same shape, and a client that persists findings should not have to learn one
 * dialect per adapter. The client treats it as a notification and may ignore it.
 */
const SUBAGENT_FINDINGS_METHOD = "_acp/subagent/findings";

/** Bound on a reported summary — enough to be useful, not a transcript dump. */
const MAX_FINDINGS_SUMMARY_CHARS = 8000;

/**
 * Pull a finished subagent's result out of its `<task-notification>`.
 *
 * Claude Code delivers a completed subagent as a user message like:
 *
 *   <task-notification>
 *   Agent "Trace interrupt message wiring" completed
 *   <summary>… what it found …</summary>
 *   </task-notification>
 *
 * The `<summary>` is the part worth keeping. When it is absent the notification
 * body is used instead, minus the agent-name line that only repeats the
 * description we already send as the task.
 *
 * Returns null when nothing substantive is left, so an empty notification is not
 * reported as a finding with no content.
 */
/**
 * True when a failed `claude` turn failed for a reason that says nothing about
 * the session id — a dead or unhappy upstream, not a stale conversation.
 *
 * This decides whether a failed `--resume` may destroy the session mapping.
 * Reported case: the local model proxy was killed mid-session, `--resume` exited
 * 1 with "API Error: Connection refused", and the resume fallback read that as
 * "expired session", cleared the persisted id and started a FRESH Claude
 * conversation. The user resumed, said "go on", and the agent answered "I don't
 * have any prior task in this session" — 68 commands of context abandoned while
 * the transcript still sat on disk. Retrying an outage costs nothing; losing the
 * conversation is unrecoverable through the UI.
 *
 * `sawApiError` comes from the stream's own result event (isError), which is the
 * most reliable signal: it is set whenever Claude reported an API-level failure,
 * whatever the wording.
 */
export function isTransientTurnFailure(message: string, sawApiError = false): boolean {
  if (sawApiError) {
    return true;
  }
  const m = String(message || '');
  return (
    /API Error/i.test(m) ||
    /connection refused|ECONNREFUSED|ECONNRESET|EPIPE/i.test(m) ||
    /ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND/i.test(m) ||
    /socket hang up|fetch failed|network error|tunnel|proxy/i.test(m) ||
    /\b(?:429|5\d\d)\b/.test(m) ||
    /overloaded|rate.?limit|too many requests|timed? ?out|timeout/i.test(m) ||
    /unauthorized|forbidden|invalid.{0,12}api.{0,4}key|token expired/i.test(m)
  );
}

export function extractTaskNotificationSummary(
  notif: string,
  description: string,
): { summary: string; stopped: boolean } | null {
  const text = String(notif || "");
  // "… [stopped]" marks a subagent that did not run to completion. Its partial
  // work is still worth recording, but not as a success.
  const stopped = /\bstopped\b/i.test(text);

  let body = "";
  const sm = /<summary>([\s\S]*?)<\/summary>/i.exec(text);
  if (sm) {
    body = sm[1];
  } else {
    body = text
      .replace(/<\/?task-notification>/gi, "")
      // Drop the "Agent \"desc\" completed" / "background agent \"desc\" …" line:
      // it carries no findings and duplicates the task we already send.
      .replace(/^\s*(background\s+)?agent\s+"[^"]*"[^\n]*\n?/gim, "");
  }
  // The description appears verbatim in the notification (that is how the
  // spawn→completion match is made) and adds nothing next to `task`.
  if (description) {
    body = body.split(description).join("").trim();
  }
  body = body.trim();
  if (!body) {
    return null;
  }
  if (body.length > MAX_FINDINGS_SUMMARY_CHARS) {
    body = body.slice(0, MAX_FINDINGS_SUMMARY_CHARS) + "\n…(truncated)";
  }
  return { summary: body, stopped };
}


const ALL_EFFORT_LEVELS: Record<string, { name: string; description: string }> = {
  low: { name: "Low", description: "Fast, minimal reasoning" },
  medium: { name: "Medium", description: "Balanced reasoning" },
  high: { name: "High", description: "Deep reasoning" },
  xhigh: { name: "XHigh", description: "Extra-deep reasoning" },
  max: { name: "Max", description: "Maximum reasoning effort" },
};

/**
 * Optional per-model effort support for known backends (e.g. EricAI via
 * CLAUDE_ACP_AVAILABLE_MODELS). Unknown models (LongCat, etc.) get the
 * standard Claude Code effort set below.
 * Empty array = non-reasoning model (effort picker hidden).
 */
const MODEL_EFFORTS: Record<string, string[]> = {
  "glm-5.2": ["low", "medium", "high"],
  "glm-5.1": ["low", "medium", "high"],
  "Qwen3-Coder": ["low", "medium", "high"],
  "deepseek-v4-pro": ["low", "medium", "high", "xhigh"],
  // DeepSeek-Flash family (V4-Flash, V4.1-Flash, …): supports the full ladder
  // including xhigh — an EricAI-specific extension these deployments honour
  // (verified via ericli's supportedReasoningEffortsForModel). Matched by the
  // case-insensitive deepseek.*flash regex below, NOT this literal key, so a
  // version bump in the /v1/models id (e.g. "deepseek-v4-flash" →
  // "DeepSeek-V4.1-Flash") does not silently drop xhigh and fall back to
  // DEFAULT_EFFORTS. The literal is retained as documentation of the family.
  "deepseek-v4-flash": ["low", "medium", "high", "xhigh"],
  "kimi-k2.7-code": ["low", "high"],
  "kimi-k2.6": ["low", "high"],
  "mimo-v2.5-pro": ["low", "high"],
  "mimo-v2.5": ["low", "high"],
  "qwen2.5-14b-1m": [],
  // Qwen3.8-27B (standard + FP8-1M): only low/medium are sendable. Verified
  // raw against the backendsso vLLM (2026-09-22): "high" 500s at the chat
  // template ("Supported types are xhigh (default), medium, and low"),
  // "xhigh" 422s at the outer schema ("Input should be 'low', 'medium' or
  // 'high'"). The proxy drops high/xhigh before the wire, so advertising
  // them would make the picker show a "High" that silently maps to
  // enable_thinking:false — hide it. (Stale "qwen38-27b" slug removed; the
  // live model id from /v1/models is "Qwen3.8-27B".)
  "Qwen3.8-27B": ["low", "medium"],
  "Qwen3.8-27B-FP8-1M": ["low", "medium"],
  "qwythos": ["low", "medium", "xhigh"],
  // Qwen3.8-Flash-Next: the Ray cluster's extra_body_suggestions advertise
  // only low/medium (verified via `ericai api models.list`). `high` 500s at
  // the deployed chat template; upstream's `xhigh` 422s at the vLLM schema.
  "Qwen3.8-Flash-Next": ["low", "medium"],
};

const DEFAULT_EFFORTS = ["low", "medium", "high"];

// Case-insensitive lookup key: lowercases both the table keys (lazily, once)
// and the incoming model id. The /v1/models id is passed through verbatim by
// the picker (e.g. "DeepSeek-V4.1-Flash", "Qwen3.8-27B"), and the table above
// mixes cases, so a raw hasOwnProperty lookup is case-fragile.
const MODEL_EFFORTS_LOWER: Record<string, string[]> = (() => {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(MODEL_EFFORTS)) out[k.toLowerCase()] = v;
  return out;
})();

function getEffortsForModel(modelId: string): string[] {
  const lower = modelId.toLowerCase();
  // DeepSeek-Flash family: version-tolerant match mirroring ericli's
  // supportedReasoningEffortsForModel (/deepseek.*flash/i). The backend was
  // upgraded from "deepseek-v4-flash" (alias) to "DeepSeek-V4.1-Flash"
  // (/v1/models id); a literal table key would miss the new slug and silently
  // drop xhigh. Any deepseek+flash id — current or future — gets the full
  // ladder. (deepseek-v4-pro is NOT a flash model and stays on its table entry.)
  if (/deepseek.*flash/.test(lower)) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (Object.prototype.hasOwnProperty.call(MODEL_EFFORTS_LOWER, lower)) {
    return MODEL_EFFORTS_LOWER[lower];
  }
  return DEFAULT_EFFORTS;
}

/** Default effort: settings.effortLevel when valid, else high if supported. */
function getDefaultEffort(modelId: string): string | undefined {
  const efforts = getEffortsForModel(modelId);
  if (efforts.length === 0) return undefined;
  const fromSettings = getDefaultEffortFromSettings();
  if (fromSettings && efforts.includes(fromSettings)) return fromSettings;
  return efforts.includes("high") ? "high" : efforts[0];
}

/**
 * Picker value for the session (endpoint id or plain model id).
 * Prefer the stored override, else the default endpoint id, else the
 * settings default model.
 */
function resolveSessionPickerValue(
  store: SessionStore,
  sessionId: string,
  modelOverride?: string,
): string {
  const override =
    modelOverride ?? (store.getConfigOverrides(sessionId)["model"] as string | undefined);
  if (override) return override;
  return getDefaultEndpointId() || getDefaultModelFromSettings();
}

/**
 * Backend model id for spawn / effort / context. Endpoint picker values
 * resolve to their configured `model`; plain ids pass through.
 */
function resolveSessionModel(
  store: SessionStore,
  sessionId: string,
  modelOverride?: string,
): string {
  return resolveBackendModel(resolveSessionPickerValue(store, sessionId, modelOverride));
}

let warnedStaticBaseUrl = false;

/** Apply selected acpEndpoint's BASE_URL / MODEL onto the ClaudeRunner spawn env. */
function applyEndpointEnvToRunner(
  runner: { setEndpointEnv?: (env: Record<string, string>) => void },
  store: SessionStore,
  sessionId: string,
  modelOverride?: string,
): void {
  if (typeof runner.setEndpointEnv !== "function") return;
  const picker = resolveSessionPickerValue(store, sessionId, modelOverride);
  const env = buildEndpointSpawnEnv(picker);
  runner.setEndpointEnv(env ?? {});
  if (env && getClaudeEnv("ANTHROPIC_BASE_URL") && !warnedStaticBaseUrl) {
    // Claude Code applies settings.env over inherited process env. A static
    // ANTHROPIC_BASE_URL in ~/.claude/settings.json would ignore the selected
    // endpoint — warn once so the dual-boot switch is not silent.
    warnedStaticBaseUrl = true;
    logger.warn(
      `acpEndpoints: settings.env still sets ANTHROPIC_BASE_URL=` +
        `${getClaudeEnv("ANTHROPIC_BASE_URL")}; remove it so the picker can ` +
        `switch hosts (selected ${picker} → ${env.ANTHROPIC_BASE_URL})`,
    );
  }
}

// Watchdog timers for web tools that can never return on the current route:
// WebSearch always (it executes on Anthropic's API, which a proxy route has no
// executor for), and WebFetch when the operator names it in
// CLAUDE_ACP_DISALLOWED_WEB_TOOLS (the CLI fetches client-side, so a
// network-blocked host — e.g. China — stalls it). Keyed by session so a
// settled turn can clear them wholesale. Each timer also no-ops if its tool
// completed or was flushed in the meantime.
const webToolWatchdogs = new Map<string, Set<NodeJS.Timeout>>();
const WEB_TOOL_TIMEOUT_MS = 90_000;

function watchedWebTools(): Set<string> {
  const names = new Set(["WebSearch"]);
  const drop = process.env.CLAUDE_ACP_DISALLOWED_WEB_TOOLS;
  if (
    drop &&
    drop
      .split(",")
      .map((t) => t.trim())
      .includes("WebFetch")
  ) {
    names.add("WebFetch");
  }
  return names;
}

/** Built-in slash commands (mirrors codex-acp's CodexCommands). */
const BUILTIN_COMMANDS = [
  {
    name: "ps",
    description: "List background terminal processes.",
    input: null,
    // Read-only snapshot: dispatchSlashCommand services it from current state
    // with no LLM turn and no state change, so vscode-acp may send it mid-turn
    // as a side-channel request (surviving any streaming turn on the agent
    // side) instead of queuing it. Mirrors ericli's /ps declaration.
    _meta: { turnSafe: true },
  },
  {
    name: "list-agents",
    description: "List other Claude Code sessions on this machine.",
    input: null,
    // Read-only: scans ~/.claude/sessions/*.json and emits a snapshot.
    // No turn, no state change.
    _meta: { turnSafe: true },
  },
  {
    name: "goal",
    description: "Set a goal to keep pursuing.",
    input: { hint: "[<objective>|clear|pause|resume]" },
    // Turn-safe for the subcommands that need NO LLM turn (bare status, /clear
    // and its aliases, /pause, /resume). exactArgs (not a plain array, not
    // true) so that `/goal <objective>` still starts a turn and therefore
    // queues mid-turn — same declaration vscode-acp's tests and ericli use.
    _meta: { turnSafe: { exactArgs: ['', 'clear', 'stop', 'off', 'reset', 'none', 'cancel', 'pause', 'resume'] } },
  },
  {
    name: "skills",
    description: "List available skills.",
    input: null,
    // Read-only: scans the skill dirs and emits a snapshot. No turn, no state.
    _meta: { turnSafe: true },
  },
  {
    name: "status",
    description: "Display session configuration and token usage.",
    input: null,
    // Read-only snapshot of config/usage; no turn, no state change.
    _meta: { turnSafe: true },
  },
  {
    name: "clear",
    description: "Clear conversation history and start fresh.",
    input: null,
  },
  {
    name: "review-branch",
    description: "Review changes relative to a base branch.",
    input: { hint: "branch name" },
  },
  {
    name: "review-commit",
    description: "Review a specific commit.",
    input: { hint: "commit sha" },
  },
  {
    name: "compact",
    description: "Summarize conversation to reduce context usage.",
    input: null,
  },
];

/**
 * Claude CLI-native slash commands that are READ-ONLY introspection — they
 * inspect session/model/context state and neither start an LLM turn nor change
 * anything. When the CLI's system_init reports them we mark them turnSafe so
 * vscode-acp can fire them mid-turn as a side-channel (same rationale as the
 * builtin /ps, /status, /skills declarations). This is a static allowlist
 * because the CLI's system_init only sends flat name strings, not
 * descriptions or capability metadata, so the adapter must know which natives
 * are safe on its own.
 *
 * Anything NOT here is conservatively treated as potentially state-mutating
 * (e.g. /model, /config, /output-style) and left non-turnSafe, which makes
 * vscode-acp queue it behind the running turn.
 */
const NATIVE_TURN_SAFE_COMMANDS = new Set([
  "context",
  "usage",
  "insights",
  "recap",
  "heapdump",
]);

/** Per-session goal state. */
const sessionGoals = new Map<string, { text: string; paused: boolean; createdAt: number; pausedAt: number | null; tokensUsed: number; timeUsedSeconds: number; status?: "active" | "paused" | "complete" | "budgetLimited" }>();
/** The live SessionStore, captured at creation so publishGoalSnapshot (module
 * scope) can persist goal state without threading store through 13 call sites. */
let goalStore: SessionStore | undefined;

/** Turns the adapter-side goal evaluator has spent pursuing a goal, per
 * session. Bounded by GOAL_EVAL_TURN_CAP so an impossible condition can't
 * loop forever (mirrors native /goal's "or stop after N turns" safety net).
 * Reset when a goal is set; cleared when it clears. */
const goalEvalTurns = new Map<string, number>();
const GOAL_EVAL_TURN_CAP = 20;

/** Slash commands the CLI itself reported at system_init, per session. The
 * unknown-command surface in dispatchSlashCommand consults this: a command the
 * CLI knows about passes through (the CLI handles it); one it does not is
 * surfaced instead of leaking "/deploy"-style text to the model. Absent until
 * system_init arrives — while absent, the old pass-through behavior is kept. */
const sessionNativeCommands = new Map<string, Set<string>>();

/**
 * Publish the current goal snapshot to the IDE via session_info_update with
 * _meta.codex.goal. This mirrors codex-acp's publishGoalSnapshot so the
 * vscode-acp goal chip works across all agents.
 */
async function publishGoalSnapshot(
  sessionId: string,
  connection: AgentSideConnection,
  store?: SessionStore,
): Promise<void> {
  const goal = sessionGoals.get(sessionId);
  // Persist goal state so a Reload Window (adapter restart) can rehydrate it
  // in loadSession — otherwise a resumed session's active goal vanishes and
  // the evaluator loop never re-arms (chip stuck active, banner never done).
  const s = store ?? goalStore;
  if (s && s.has(sessionId)) {
    try {
      if (goal) s.setGoal(sessionId, goal);
      else s.clearGoal(sessionId);
    } catch { /* persistence is best-effort; never break the snapshot emit */ }
  }
 const snapshot = goal
   ? {
       objective: goal.text,
       // goal.status is set by the adapter-side evaluator loop (complete /
       // budgetLimited); otherwise derive from paused. vscode-acp's chip maps
       // complete→"(done)", budgetLimited→"(budget)".
       status: goal.status ?? (goal.paused ? "paused" as const : "active" as const),
      tokenBudget: null,
       tokensUsed: goal.tokensUsed,
       // Accumulated goal WORK, not wall-clock since creation. The per-turn
       // accumulators (agent.ts:5140 normal end, :4663/:5248 cancelled turns)
       // already add each turn's elapsed; the old `now - createdAt` form counted
       // idle gaps between prompts as goal time (the "time added from previous"
       // symptom) and clobbered that accumulator. Pause needs no special case:
       // accumulation happens only at turn end, and pause cancels a turn (counted
       // once at :5248).
       timeUsedSeconds: goal.timeUsedSeconds,
       createdAt: Math.floor(goal.createdAt / 1000),
      controlMethod: "_codex/session/goal_control",
     }
   : null;
  await connection.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "session_info_update",
      _meta: { codex: { goal: snapshot } },
    } as any,
  }).catch(() => {});
}

/**
 * Tell vscode-acp a CLI-owned follow-up turn (no session/prompt) is starting
 * or ending. Idle `<task-notification>` relays and deferred auto-follow-ups
 * stream after promptEnd with no promptStart; without these bookends the
 * webview drops thoughts/messages (idle guards) and never shows Stop.
 */
async function notifyClaudeFollowUpTurn(
  sessionId: string,
  connection: AgentSideConnection,
  phase: "start" | "end" | "arm",
  count = 1,
): Promise<void> {
  const claudeMeta =
    phase === "arm"
      ? { armDrainFollowUps: Math.max(1, count | 0) }
      : { idleRelayTurn: phase };
  await connection
    .sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        _meta: { claude: claudeMeta },
      } as any,
    })
    .catch(() => {});
}

// ─── Context window resolution ──────────────────────────────────────────────
const DEFAULT_CONTEXT_WINDOW = 200_000;

/**
 * Models advertised in the ACP picker. When `acpEndpoints` is configured,
 * only healthy labeled endpoints are shown (dual-boot Windows/Ubuntu Strata).
 * Falls back to the static settings list when no endpoint is healthy.
 */
async function getPickerModelList(): Promise<Array<{ id: string; name: string }>> {
  const endpoints = getAcpEndpoints();
  if (endpoints.length === 0) {
    return getAvailableModelsFromSettings();
  }
  const healthy = await filterHealthyEndpoints(endpoints);
  if (healthy.length === 0) {
    logger.warn(
      "acpEndpoints: no healthy backends; falling back to CLAUDE_ACP_AVAILABLE_MODELS / ANTHROPIC_MODEL",
    );
    return getAvailableModelsFromSettings();
  }
  return healthy.map((e) => ({ id: e.id, name: e.name }));
}

/**
 * Context windows reported by Claude Code (`modelUsage[...].contextWindow`
 * on the result event). Wins over CLAUDE_CODE_MAX_CONTEXT_TOKENS and the
 * 200k default when the CLI has actually reported a window for that model.
 */
const cliReportedContextWindows = new Map<string, number>();

export function recordCliContextWindow(modelId: string, contextWindow: number): void {
  cliReportedContextWindows.set(modelId, contextWindow);
}

export function resetCliReportedContextWindows(): void {
  cliReportedContextWindows.clear();
}

/**
 * Resolve the display context window (tokens) for a model.
 *
 * 1. Window Claude Code reported on a result event.
 * 2. CLAUDE_CODE_MAX_CONTEXT_TOKENS.
 * 3. DEFAULT_CONTEXT_WINDOW (200k).
 */
export function getContextWindowForModel(modelId: string | undefined): number {
  const cliKnown = modelId ? cliReportedContextWindows.get(modelId) : undefined;
  if (cliKnown !== undefined) return cliKnown;
  const override = parsePositiveIntEnv(getClaudeEnv("CLAUDE_CODE_MAX_CONTEXT_TOKENS"));
  if (override !== undefined) return override;
  return DEFAULT_CONTEXT_WINDOW;
}

// ─── Claude Code CLI auto-compact arithmetic ────────────────────────────────
// These mirror the CLI's own constants (services/compact/autoCompact.ts) so the
// ACP layer computes the same threshold the CLI does. Keeping the two in sync
// matters because both can compact: if they disagree, whichever fires first
// wins and the other becomes unreachable, making the configured behaviour a
// coin flip that depends on undocumented internals.

/** Headroom kept below the effective window before compacting. */
const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
/** The CLI's max-output default for model ids it does not recognize. */
const DEFAULT_MAX_OUTPUT_TOKENS = 32_000;

// ─── Replay prompt framing strip ──────────────────────────────────────────
// The steer drain and the goal turn wrap the user's text in framing prefixes
// before sending it to the CLI: "[Follow-up instruction from user]\n…" and
// "[Goal: …]\n\n…" (plus the goal preamble "Please start working toward this
// goal now:\n\n…"). The Claude CLI persists the *wrapped* text into the JSONL
// transcript, so on resume/loadSession the wrapper — the framing, the goal
// annotation, and nested combinations — is replayed into the chat panel as if
// the user had typed it, duplicating the same line once per steered round.
// It also accumulates: a steer of a steer stacks wrappers. Strip the framing
// on replay so the user's own words come back clean. Iterated to a fixed
// point because the wrappers nest.
const REPLAY_PROMPT_FRAMING_RE =
  /^(?:\[Follow-up instruction from user\]\n|\[Goal:[^\]]*\]\n\n|Please start working toward this goal now:\n\n)+/;

/** Single source of truth for the three turn framings. The wrappers produced
 * here must stay in lockstep with REPLAY_PROMPT_FRAMING_RE above: whatever we
 * send to the CLI, the replay strip must be able to undo. The three framing
 * sites (main turn, steer drain, goal-start turn) used to hand-roll these
 * strings and drifted apart.
 *
 *   plain         — the body as typed.
 *   goal-context  — an active goal prepended as context to a normal prompt.
 *   goal-start    — the /goal preamble: begin working toward the objective now.
 *   steer         — a drained steer framed as a follow-up, goal context first.
 *
 * goal-context is a no-op when the session has no active (non-paused) goal. */
function frameTurnPrompt(
  sessionId: string,
  body: string,
  kind: "plain" | "goal-context" | "goal-start" | "steer",
): string {
  const goal = sessionGoals.get(sessionId);
  const goalText = goal && !goal.paused ? goal.text : null;
  switch (kind) {
    case "goal-start":
      return `Please start working toward this goal now:\n\n${body}`;
    case "goal-context":
      return goalText ? `[Goal: ${goalText}]\n\n${body}` : body;
    case "steer":
      return `[Follow-up instruction from user]\n${goalText ? `[Goal: ${goalText}]\n\n${body}` : body}`;
    default:
      return body;
  }
}

// The <collaboration_mode> developer block is prepended to effectivePrompt in
// executePrompt (plan-mode instruction injection) and is therefore SENT to the
// Claude CLI, which persists the wrapped text into the JSONL transcript as a
// `type:"user"` entry. On resume/loadSession that block would otherwise replay
// into the chat panel as a user bubble — the user's own message arrives with a
// wall of "Collaboration Mode: Default/Plan … EnterPlanMode …" instructions
// they never typed. It is authoritative for the CLI's context, so it must NOT
// be stripped from what is sent to the model — only from the REPLAYED display.
// Same wrap-sent-to-CLI / strip-on-replay pattern as the framing above.
//
// Non-greedy up to the FIRST closing tag: the user's text (and the memory /
// persona / skill blocks that follow it in the transcript) never contains a
// well-formed <collaboration_mode>…</collaboration_mode> pair, so the first
// closer delimits the injected block. Written with escaped angle brackets
// (backslash + angle) so the tag is a plain regex literal — not a character
// class.
const REPLAY_COLLAB_MODE_BLOCK_RE =
  /^\<collaboration_mode>[\s\S]*?\<\/collaboration_mode>\n*/i;

/**
 * Claude CLI names each project folder by replacing every non-alphanumeric
 * character in the cwd with `-`. `e:\projects\vscode-acp` becomes
 * `e--projects-vscode-acp`. Replacing only `/` misses Windows `\` and `:`,
 * so resume looks for a path that does not exist.
 */
export function encodeClaudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export function stripReplayPromptFraming(text: string): string {
  let prev: string;
  let cur = text;
  do {
    prev = cur;
    cur = cur.replace(REPLAY_PROMPT_FRAMING_RE, "");
    // Editor selections and @file/@folder links are inlined into the CLI
    // prompt (see promptBlocksToText). The chat already shows them as pills;
    // replaying the tags would paste the selected source into the user bubble.
    cur = cur.replace(
      /<ide_selection\b[^>]*>[\s\S]*?<\/ide_selection>\s*|<(?:file|directory)\b[^>]*\/>\s*|<(?:file|directory)\b[^>]*>[\s\S]*?<\/(?:file|directory)>\s*/g,
      "",
    );
    // Strip a leading <collaboration_mode> block, then re-apply the framing
    // strip — the mode block and the steer/goal framing can nest (a steered
    // prompt carries BOTH: <collaboration_mode>…</collaboration_mode>\n\n
    // [Follow-up instruction from user]…). Iterate both to a fixed point.
    cur = cur.replace(REPLAY_COLLAB_MODE_BLOCK_RE, "");
  } while (cur !== prev);
  return cur;
}

/**
 * Scan Claude CLI's on-disk transcripts for a working directory and surface
 * them as SessionInfo entries — the same way kiro-cli enumerates
 * `~/.kiro/sessions/cli/*.json`. The Claude CLI spawns a fresh process per
 * turn and keeps no app-server RPC (unlike `codex app-server`), so the only
 * way to list CLI-started sessions is to read the transcript files it writes
 * at `~/.claude/projects/<encoded-cwd>/<claude-session-id>.jsonl`.
 *
 * Without this, `listSessions` returned only ACP-created sessions from
 * sessions.json; sessions started from the `claude` CLI in the same workspace
 * were invisible in the ACP session list even though `loadSession` could
 * already replay their transcripts.
 */
export async function listCliTranscriptSessions(
  cwd: string | undefined
): Promise<SessionInfo[]> {
  if (!cwd) return [];
  const { homedir } = await import("node:os");
  const fs = await import("node:fs");
  const projectDir = `${homedir()}/.claude/projects/${encodeClaudeProjectSlug(cwd)}`;
  // existsSync is present in every fs mock; the heavier readdir/stat/read
  // helpers are accessed lazily below so partial fs mocks (used across the
  // test suite) don't break on missing exports when no project dir exists.
  if (!fs.existsSync(projectDir)) return [];

  let files: string[];
  try {
    files = (fs.readdirSync ?? (() => [] as string[]))(projectDir).filter(
      (f: string) => f.endsWith(".jsonl")
    );
  } catch {
    return [];
  }

  const results: SessionInfo[] = [];
  for (const file of files) {
    const filePath = `${projectDir}/${file}`;
    try {
      const raw = (fs.readFileSync as (p: string, enc: string) => string)(
        filePath,
        "utf-8"
      );
      const lines = raw.split("\n").filter((l) => l.trim());
      if (lines.length === 0) continue;

      let title: string | undefined;
      let updatedAt: string | undefined;
      // First pass: prefer a `summary` entry for the title (Claude writes
      // these as a short label), and take the last entry's timestamp as
      // updatedAt — mirroring how the store orders sessions.
      for (const line of lines) {
        let entry: any;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.timestamp) updatedAt = entry.timestamp;
        if (!title && entry.type === "summary" && entry.summary) {
          title = String(entry.summary);
        }
      }
      // Fall back to the first user message text when no summary exists.
      if (!title) {
        for (const line of lines) {
          let entry: any;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          if (entry.type === "user" && entry.message) {
            const content = entry.message.content;
            if (typeof content === "string" && content.trim()) {
              title = content.trim().slice(0, 80);
              break;
            } else if (Array.isArray(content)) {
              const text = content
                .find((b: any) => b?.type === "text" && b.text)?.text;
              if (text) {
                title = text.trim().slice(0, 80);
                break;
              }
            }
          }
        }
      }
      if (!updatedAt) {
        const stat = fs.statSync as ((p: string) => { mtimeMs: number }) | undefined;
        updatedAt = stat
          ? new Date(stat(filePath).mtimeMs).toISOString()
          : undefined;
      }

      const claudeSessionId = file.replace(/\.jsonl$/, "");
      results.push({
        sessionId: claudeSessionId,
        cwd,
        title: title ?? "Claude CLI session",
        updatedAt,
      });
    } catch {
      // Skip unreadable / corrupted transcripts.
      continue;
    }
  }
  return results;
}

/** Parse an env var as a positive integer, or undefined when unset/invalid. */
function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/** Match the CLI's `isEnvTruthy`: 1 / true / yes / on (case-insensitive). */
function isEnvTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase().trim());
}

/**
 * Max output tokens per request, as the CLI resolves it:
 * `CLAUDE_CODE_MAX_OUTPUT_TOKENS` when set, else 32000 for unrecognized models.
 */
export function getMaxOutputTokens(): number {
  return (
    parsePositiveIntEnv(getClaudeEnv("CLAUDE_CODE_MAX_OUTPUT_TOKENS")) ??
    DEFAULT_MAX_OUTPUT_TOKENS
  );
}

const PROMPT_TOO_LONG_RE = /prompt is too long/i;

/**
 * The CLI's local preflight rejection. The synthetic assistant text is this
 * sentence; a normal reply that only mentions it is longer.
 */
export function isPromptTooLongMessage(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  return trimmed.length <= 80 && PROMPT_TOO_LONG_RE.test(trimmed);
}

/**
 * Max output for the summary request after "Prompt is too long".
 *
 * The CLI refuses a prompt when prompt + maxOutput + the 13k buffer exceed
 * the window, which is how a full 32k continuation dies after max_tokens.
 * An 8k summary fits in the headroom that 32k does not. When the measured
 * prompt is already within 2k of that line, shrink further to the room left.
 */
export function summaryOutputCapForOverflow(
  usedTokens: number,
  modelId: string | undefined,
): number {
  const window = getContextWindowForModel(modelId);
  const normal = getMaxOutputTokens();
  const shrunk = Math.min(8192, normal);
  const room = window - usedTokens - AUTOCOMPACT_BUFFER_TOKENS;
  if (room >= 2048) return Math.min(shrunk, room);
  return shrunk;
}

/**
 * The capacity used for compaction maths.
 *
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` lets the compaction threshold be computed
 * against a smaller window than the model really has; the CLI caps it at the
 * real window, so it can only lower the figure.
 */
export function getAutoCompactWindow(modelId: string | undefined): number {
  const full = getContextWindowForModel(modelId);
  const configured = parsePositiveIntEnv(getClaudeEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW"));
  return configured !== undefined ? Math.min(full, configured) : full;
}

/**
 * Effective window used for compaction maths.
 *
 * Deliberately NOT reduced by the summary output reserve: we compact as late
 * as possible (matching codex-acp's ~90%-of-window behavior) instead of
 * reserving `min(maxOutput, 20000)` tokens up front. Trade-off (accepted):
 * a turn whose prompt sits at the threshold AND whose response uses the full
 * maxOutput budget can push `prompt + max_tokens` past the real window, which
 * the backend rejects. The reserve existed to guarantee `threshold + maxOutput
 * <= window`; removing it trades that safety for later compaction. A turn
 * that already overflowed (CLI result "Prompt is too long") is compacted and
 * resumed instead of ending; see summaryOutputCapForOverflow.
 */
export function getEffectiveContextWindowSize(modelId: string | undefined): number {
  return getAutoCompactWindow(modelId);
}

/**
 * Auto-compact threshold.
 *
 *   threshold = effectiveWindow - 13000
 *   with CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=N:
 *     threshold = min(floor(effectiveWindow * N/100), threshold)
 *
 * `effectiveWindow` is the (possibly capped) model window with NO summary
 * reserve subtracted (see getEffectiveContextWindowSize), so the threshold
 * sits as high as possible. The percentage applies to the effective window
 * and can only lower the threshold further — values above the default
 * (N >= ~93) have no effect because floor(effective*N/100) exceeds
 * effective - 13000.
 */
export function getAutoCompactThreshold(modelId: string | undefined): number {
  const effective = getEffectiveContextWindowSize(modelId);
  const base = effective - AUTOCOMPACT_BUFFER_TOKENS;
  const pct = parsePositiveIntEnv(getClaudeEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"));
  if (pct !== undefined && pct <= 100) {
    return Math.min(Math.floor((effective * pct) / 100), base);
  }
  return base;
}

/**
 * Whether auto-compaction should run at all, honoring the CLI's kill switches.
 * `DISABLE_COMPACT` disables everything; `DISABLE_AUTO_COMPACT` disables only
 * the automatic pass and leaves manual /compact working.
 */
export function isAutoCompactEnabled(): boolean {
  if (isEnvTruthy(getClaudeEnv("DISABLE_COMPACT"))) return false;
  if (isEnvTruthy(getClaudeEnv("DISABLE_AUTO_COMPACT"))) return false;
  return true;
}

// ─── Auto-compact ───────────────────────────────────────────────────────────
// Trigger compaction when token usage reaches the same threshold Claude Code
// CLI would use (see getAutoCompactThreshold above), so the two layers agree.
// The CLI checks mid-turn. A long tool loop can cross the threshold before
// the turn returns, so message_delta also interrupts the live CLI (see
// midTurnCompactArmed). The between-turn check still runs after the prompt
// finishes. Compaction replaces the old Claude session with a fresh one
// seeded with a summary.
// Track the last reported usage per session so the auto-compact check
// can run after the turn finishes.
const sessionLastUsage = new Map<string, { input_tokens: number; output_tokens: number }>();
// Sessions whose in-flight CLI was SIGINT'd because live usage crossed the
// auto-compact threshold. Stops a second interrupt while that process exits,
// and tells doCompact to drop the dying process instead of reusing it.
const midTurnCompactArmed = new Set<string>();
// Set for the whole of doCompact, including the "start" emit. The summarizer
// re-sends the full pre-compact prompt, so a usage callback on that call
// must not interrupt it.
const compactionBusy = new Set<string>();

/**
 * Re-emit a usage_update when the session's model is switched mid-conversation.
 *
 * The context ring's `size` (denominator) is only ever set by a usage_update
 * frame, and those fire inside the per-turn result-event handler. A model
 * switch (setSessionConfigOption with configId "model") does NOT start a turn,
 * so without this the ring keeps the OLD model's window — e.g. the user picks
 * Qwen3.8-27B-FP8-1M but the ring still reads 262144 (Qwen3.8-27B's window)
 * until the next prompt completes.
 *
 * Carries over the last known used tokens (sessionLastUsage) so the ring does
 * not falsely reset to 0%; when no turn has run yet there is nothing to show,
 * so we emit nothing (the ring stays hidden until the first real usage).
 * The new size comes from getContextWindowForModel (proxy-authoritative), not
 * a re-estimate from the model name.
 */
export function reEmitUsageOnModelSwitch(
  sessionId: string,
  connection: {
    sessionUpdate: (p: {
      sessionId: string;
      update: { sessionUpdate: "usage_update"; used: number; size: number };
    }) => Promise<unknown>;
  },
  _store: SessionStore,
  prevModel: string | undefined,
  newModel: string,
): void {
  const newWindow = getContextWindowForModel(newModel);
  const last = sessionLastUsage.get(sessionId);
  const used = last ? Math.min(last.input_tokens, newWindow) : 0;
  if (used <= 0) return;
  void connection
    .sessionUpdate({
      sessionId,
      update: { sessionUpdate: "usage_update" as const, used, size: newWindow },
    })
    .catch(() => {
      // Best effort — a failed usage_update must not break the model switch.
    });
  logger.info(
    `Session ${sessionId} model ${prevModel} → ${newModel}: re-emitted usage_update size=${newWindow} used=${used}`,
  );
}

// Monotonic id source for compaction lifecycle tool calls.
let compactionCounter = 0;

// Per-session context estimator for the in-flight prompt() turn. Stored on a
// map (not a local) so doCompact() — which runs in its own scope — can reset
// it after compaction replaces the conversation with a short summary. Without
// a reset, the estimator keeps counting pre-compaction content and over-reports.
const sessionEstimators = new Map<string, TurnContextEstimator>();

// ─── Real-time context estimation ──────────────────────────────────────────
// Claude CLI reports the REAL prompt size on every `assistant` message
// (`message.usage.input_tokens` + cache read/creation tokens = the exact
// number of prompt tokens the provider counted for that API call). That value
// is authoritative and is used as the context size whenever available.
//
// Character-based estimation is only a fallback for the window before the
// first assistant message of a session arrives, and as a short-lived
// increment on top of the last real count so the usage ring still moves while
// a long tool sequence runs. Measured against a real 118k-token transcript,
// the old pure-character estimate was off by ~25% (it read 91,336 for a real
// 118,035), and it counted subagent traffic that never enters the parent's
// context at all — which is what made the ring diverge from reality and let
// auto-compact fire at the wrong time.
//
// Approximate token count for the fallback path: ~3 chars per token. (4 was
// measured to under-report by ~25% on code/JSON-heavy conversations.)
const CHARS_PER_TOKEN = 3;
// Claude CLI system prompt is ~7KB. Tools (24 defs) are ~65KB. These are sent
// on EVERY API call. Pre-computed: 7148 + 65600 = 72748 bytes overhead.
const CLAUDE_OVERHEAD_BYTES = 72748;

/** Estimate tokens from a character count (rough: 3 chars ≈ 1 token). */
function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Per-turn accumulator for estimating real-time context size.
 *  Exported for unit testing only — all callers inside agent.ts use the
 *  per-session instance held in `sessionEstimators`. */
export class TurnContextEstimator {
  private contentBytes = 0;
  private apiCallCount = 0;
  /**
   * Real prompt tokens from the most recent non-sidechain assistant message.
   * 0 until the first one arrives. Authoritative when > 0.
   */
  private realTokens = 0;
  /** Content accumulated since `realTokens` was last refreshed. */
  private bytesSinceReal = 0;
  /**
   * Tokens claimed by inline images attached to the current conversation.
   * `addText` cannot account for them — the ACP `image` block carries a
   * base64 payload, but Anthropic's backend does NOT token-count that
   * base64; it bills a per-image cost derived from image dimensions
   * (≈ (W*H)/750, capped near 1600 for vision models). A pixel-accurate
   * estimate is impossible client-side without decoding every image, so
   * we use a flat per-image figure that is conservative for typical
   * screenshots and is corrected by the real `prompt_tokens` from the
   * first API response.
   *
   * Without this, a 10-image prompt looks ~0 bytes to the pre-turn
   * compaction guard (`getEstimatedTokensWithPending`), the guard does
   * not trip, and the request reaches vLLM / Claude CLI oversized.
   * Observed symptom: ring jumps to 100% after the first API call and
   * stays there because the real `prompt_tokens` landed above the
   * compaction threshold on arrival.
   */
  private imageTokens = 0;
  /** Image-token portion accumulated since `realTokens` was last refreshed. */
  private imageTokensSinceReal = 0;

  /** Called when a new assistant event arrives (marks an API call boundary). */
  markApiCall(): void {
    this.apiCallCount++;
  }

  /**
   * Record the REAL prompt size reported by Claude CLI for one API call.
   * Supersedes character estimation from this point on. Callers must skip
   * sidechain (subagent) events — those measure a different conversation.
   */
  setRealTokens(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.realTokens = tokens;
    this.bytesSinceReal = 0;
    // The real count from the backend already includes every image Claude
    // CLI saw this turn — our pre-real image estimate becomes obsolete the
    // moment the real number arrives, same lifecycle as `bytesSinceReal`.
    this.imageTokensSinceReal = 0;
  }

  /** True once a real per-call token count has been observed. */
  hasRealTokens(): boolean {
    return this.realTokens > 0;
  }

  /** Characters accumulated since the last real per-call count (for logging). */
  getPendingChars(): number {
    return this.bytesSinceReal;
  }

  /** Accumulate text content (assistant messages, thinking, tool results). */
  addText(text: string): void {
    if (text) {
      this.contentBytes += text.length;
      this.bytesSinceReal += text.length;
    }
  }

  /**
   * Record the per-image token cost for inline image blocks attached to the
   * current turn (prompt, steer, or follow-up). Pass the array of stdin
   * blocks that will actually be sent — non-image blocks are ignored.
   *
   * The flat per-image figure matches Anthropic's typical inline-image cost
   * (1500 is a safe mid-point: real cost is ~85 tokens for a 256×256
   * thumbnail and ~2500 for a 1080p screenshot). It over-counts tiny
   * thumbnails (safe direction — triggers compaction slightly early) and
   * under-counts giant photos a bit; the real `prompt_tokens` from the
   * first API response corrects both.
   */
  addImages(blocks: ReadonlyArray<{ type?: string }> | undefined): void {
    if (!blocks || blocks.length === 0) return;
    const TOKENS_PER_IMAGE = 1500;
    let count = 0;
    for (const b of blocks) {
      if (b && b.type === "image") count++;
    }
    if (count === 0) return;
    const add = count * TOKENS_PER_IMAGE;
    this.imageTokens += add;
    this.imageTokensSinceReal += add;
  }

  /**
   * Reset accumulated conversation content (keep the fixed overhead).
   * Called after compaction, which replaces the entire conversation with a
   * short summary — without this, the estimator would keep counting the
   * pre-compaction content and over-report context size. The real count is
   * cleared too: it describes the pre-compaction conversation, so keeping it
   * would pin usage at its pre-compaction value until the next API call.
   */
  reset(): void {
    this.contentBytes = 0;
    this.apiCallCount = 0;
    this.realTokens = 0;
    this.bytesSinceReal = 0;
    this.imageTokens = 0;
    this.imageTokensSinceReal = 0;
  }

  /** Accumulate tool call content (JSON-serialized input). */
  addToolCall(toolName: string, toolInput: unknown): void {
    let added = toolName.length;
    try {
      added += JSON.stringify(toolInput ?? {}).length;
    } catch {
      added += 50; // fallback estimate
    }
    this.contentBytes += added;
    this.bytesSinceReal += added;
  }

  /**
   * Context size in tokens.
   *
   * Once a real per-call count has arrived it is reported VERBATIM. Adding a
   * character-based increment on top used to inflate it: tool results and
   * subagent traffic were counted at a guessed chars-per-token ratio, and
   * subagent content never enters this conversation's prompt at all. The real
   * figure refreshes on every API call (message_delta), so holding it steady
   * between calls is both accurate and what Claude Code's own UI does.
   *
   * The character estimate is only used before the first real count arrives.
   */
  getEstimatedTokens(): number {
    if (this.realTokens > 0) return this.realTokens;
    return estimateTokensFromChars(CLAUDE_OVERHEAD_BYTES + this.contentBytes) + this.imageTokens;
  }

  /**
   * Context size INCLUDING content accumulated since the last real per-call
   * count (the new user prompt + any trailing tool results added between API
   * calls).
   *
   * `getEstimatedTokens` returns `realTokens` verbatim and ignores
   * `bytesSinceReal` — correct mid-turn (the real count refreshes on every
   * API call) but stale for the pre-turn compaction check. Between turns the
   * next prompt's text has already been `addText`-ed into `bytesSinceReal`,
   * so the verbatim figure under-counts what vLLM is about to receive by
   * exactly the new prompt's token contribution. That gap is what let a turn
   * sit at 174,239 (under the 176,947 threshold) yet arrive at vLLM as
   * 176,609 input + 20,000 maxOutput → 1-token overflow.
   *
   * Used ONLY by the pre-turn compaction guard, not the live usage UI (the
   * char-based increment over-inflates when subagent/tool traffic is in
   * `bytesSinceReal` — see the getEstimatedTokens comment).
   */
  getEstimatedTokensWithPending(): number {
    if (this.realTokens > 0) {
      return this.realTokens + estimateTokensFromChars(this.bytesSinceReal) + this.imageTokensSinceReal;
    }
    return estimateTokensFromChars(CLAUDE_OVERHEAD_BYTES + this.contentBytes) + this.imageTokens;
  }

  getApiCallCount(): number {
    return this.apiCallCount;
  }
}

/**
 * Send a usage_update with the context the next request will carry.
 *
 * `trailingOutput` is the output of the call whose prompt `estimator` is
 * holding. That output is not in the prompt count yet; the following request
 * appends it. Omitting it left the ring on the previous input (for example
 * 80%) after a max_tokens reply had already filled the window.
 */
function sendEstimatedUsage(
  estimator: TurnContextEstimator,
  connection: AgentSideConnection,
  sessionId: string,
  modelId: string | undefined,
  trailingOutput = 0,
  breakdown?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheCreation?: number;
  },
): void {
  const contextWindow = getContextWindowForModel(modelId);
  const estimated = estimator.getEstimatedTokens() + Math.max(0, trailingOutput);
  // Cap at contextWindow so the UI never shows >100%.
  const capped = Math.min(estimated, contextWindow);
  connection.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "usage_update",
      used: capped,
      size: contextWindow,
      // Per-call token breakdown (additive; older clients ignore unknown
      // fields). Tracing stamps these onto the iteration's generation span so
      // Langfuse can compute cost for IDE-hosted sessions.
      ...(breakdown
        ? {
            inputTokens: breakdown.input,
            outputTokens: breakdown.output,
            cacheReadInputTokens: breakdown.cacheRead,
            cacheCreationInputTokens: breakdown.cacheCreation,
          }
        : {}),
    } as any,
  }).catch(() => {
    // Best effort — don't fail the turn.
  });
}

/**
 * Basename of a file path for compact titles (e.g. "/a/b/c.ts" → "c.ts").
 * Falls back to the full path if it's already short or not a string.
 */
function shortName(filePath: unknown): string {
  const p = typeof filePath === "string" ? filePath : "";
  if (!p) return "";
  // Windows paths use backslashes — split on both separators or the whole
  // path becomes the "basename" and renders as a truncated full path.
  const base = p.split(/[\\/]/).pop() || p;
  return base.length <= 48 ? base : base.slice(0, 45) + "…";
}

/**
 * True if `line` ends with an unclosed single or double quote — i.e. an odd
 * number of that quote char on the line, so the quoted region opens here and
 * closes on a later line (e.g. `node -e '`, `bash -c "…`). Used to detect
 * multi-line quoted scripts whose first line would render as a truncated title.
 */
function hasUnclosedQuote(line: string): boolean {
  const single = (line.match(/'/g) ?? []).length;
  const double = (line.match(/"/g) ?? []).length;
  return single % 2 === 1 || double % 2 === 1;
}

/**
 * Relative path when `target` is a directory INSIDE `cwd`, else null.
 *
 * `cwd` itself returns null — running in the session directory is the default.
 * A relative target resolves against `cwd`, never process.cwd(), so applying
 * this to an already-normalized command is a no-op.
 */
function subdirOfCwd(target: string, cwd?: string): string | null {
  if (!cwd) {
    return null;
  }
  try {
    const base = resolvePath(cwd);
    const abs = isAbsolutePath(target) ? resolvePath(target) : resolvePath(base, target);
    const rel = relativePath(base, abs);
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolutePath(rel)) {
      return null;
    }
    return rel;
  } catch {
    return null;
  }
}

function isSameDir(a: string, b: string): boolean {
  const normalize = (p: string) => p.replace(/\/+$/, "") || "/";
  return normalize(resolvePath(a)) === normalize(resolvePath(b));
}

/**
 * Split Claude Code's `cd <cwd>` prefix off a Bash command.
 *
 * Claude Code CLI prepends the working directory to EVERY Bash command, as
 * either `cd <dir> && <cmd>` or `cd <dir>\n<cmd>`. ACP clients surface the
 * command from `rawInput.command`; vscode-acp specifically takes its FIRST
 * line and, when it differs from the agent-supplied `title`, overwrites the
 * title with it (ChatWebviewProvider.ts: `firstLine = detailHint.split('\n')[0]`
 * → `displayTitle = firstLine`). With the `cd` still attached, every execute
 * tool call therefore renders as `cd /workspace/...` and the real command is
 * never shown.
 *
 * Reporting the directory out-of-band as `cwd` (the shape codex-acp uses:
 * `rawInput: { command, cwd }`) makes the first line of `command` the actual
 * command, so the client's override becomes a no-op and no information is lost.
 *
 * Returns the command with the `cd` clause removed plus the extracted `cwd`.
 * When no `cd` prefix is present, the command is returned unchanged and `cwd`
 * is undefined.
 */
export function splitCdPrefix(command: string, cwd?: string): { command: string; cwd?: string } {
  const nl = command.indexOf("\n");
  const firstLine = (nl === -1 ? command : command.slice(0, nl)).trim();
  const rest = nl === -1 ? "" : command.slice(nl + 1);

  // `cd <dir> && <cmd>` / `cd <dir>; <cmd>` — cd and the command share the
  // first line. Claude Code emits the `&&` form; other agents use `;`.
  const cdAnd = firstLine.match(/^cd\s+(\S[^;&]*?)\s*(&&|;)\s*(.+)$/);
  if (cdAnd) {
    const target = cdAnd[1].trim();
    const inline = cdAnd[3].trim();
    const remainder = rest ? `${inline}\n${rest}` : inline;
    const sub = subdirOfCwd(target, cwd);
    if (sub) {
      // Inside the session cwd: the location carries information, so keep it in
      // the title — but relative, not as a long absolute path.
      const joined = `cd ${sub}${cdAnd[2] === ";" ? ";" : " &&"} ${inline}`;
      return { command: rest ? `${joined}\n${rest}` : joined, cwd: target };
    }
    if (cwd && isSameDir(target, cwd)) {
      // The session already runs there — drop the cd entirely and do not report
      // a redundant cwd.
      return { command: remainder };
    }
    return { command: remainder, cwd: target };
  }

  // Bare `cd <dir>` on its own line — the command starts on the next line.
  const cdOnly = firstLine.match(/^cd\s+(\S.*)$/);
  if (cdOnly && rest.trim()) {
    const target = cdOnly[1].trim();
    const body = rest.replace(/^\n+/, "");
    // The cd is always removed from the newline form — clients render only the
    // first line, so keeping it would hide the command. The directory still
    // travels out-of-band in rawInput.cwd (except when it IS the session cwd).
    if (cwd && isSameDir(target, cwd)) {
      return { command: body };
    }
    return { command: body, cwd: target };
  }

  return { command };
}

/**
 * Derive a one-line title for a Bash command. Claude Code prefixes commands
 * with `cd <cwd>` (either as a leading `cd <dir> && <cmd>` on one line, or as
 * a `cd <dir>` line followed by `\n<cmd>`). vscode-acp renders only the first
 * line of the title, so the raw command would show as `✓ cd /workspace/...`
 * with the real command hidden. Strip the leading `cd` so the meaningful
 * command is visible. Multi-line commands collapse to their first non-empty,
 * non-`cd` line. The full command is still preserved in `rawInput`.
 */
function titleForCommand(command: string, description?: string, cwd?: string): string {
  const c = command.trim();
  // Claude Code prefixes commands with `cd <cwd>`. Two shapes occur:
  //   1. `cd <dir> && <cmd>` — cd and the real command on ONE line.
  //   2. `cd <dir>\n<cmd>`  — cd alone on its own line, command on the next.
  // vscode-acp renders only the first line of the title, so the raw command
  // would show as `✓ cd /workspace/...` with the real command hidden. Strip
  // the leading `cd` clause and collapse to the first meaningful line.
  //
  // Process line-by-line from the top so the `&&` strip never crosses a
  // newline (a prior `[^&]*&&` regex ate across `\n` and dropped real
  // commands like `git diff --stat` when a later line contained `&&`).
  const lines = c.split("\n");
  for (const ln of lines) {
    let t = ln.trim();
    if (!t) continue;
    // `cd <dir> && <rest>` / `cd <dir>; <rest>` on a single line.
    //  - target is the session cwd      → drop the cd, keep <rest>
    //  - target is INSIDE the cwd       → keep it, rewritten relative
    //  - target is anywhere else        → drop the cd, keep <rest>
    const cdAnd = t.match(/^cd\s+(\S[^;&]*?)\s*(&&|;)\s*(.*)$/);
    if (cdAnd) {
      const sub = subdirOfCwd(cdAnd[1].trim(), cwd);
      if (sub) {
        const joined = `cd ${sub}${cdAnd[2] === ";" ? ";" : " &&"} ${cdAnd[3].trim()}`.trim();
        return joined.length <= 120 ? joined : joined.slice(0, 117) + "…";
      }
      t = cdAnd[3].trim();
      if (!t) continue; // `cd <dir> && ` with nothing after — next line.
    } else if (/^cd\s+(\S.*)$/.test(t)) {
      const cdOnly = t.match(/^cd\s+(\S.*)$/);
      // Bare leading `cd <dir>` line — the real command is on a later line.
      continue;
    }
    // Skip comment-only lines so a `# note` after `cd` isn't shown as the
    // title instead of the actual command.
    if (/^(#|\/\/)/.test(t)) continue;
    // A line ending in an UNCLOSED quote (e.g. `node -e '`, `bash -c "`)
    // opens a multi-line quoted script that closes many lines later. Showing
    // it verbatim renders as a truncated `node -e '` title. If the quote is
    // unclosed on this line, prefer the tool's `description` field; otherwise
    // append an ellipsis so it reads as a continuation rather than complete.
    if (hasUnclosedQuote(t) && description) {
      return description.length <= 120 ? description : description.slice(0, 117) + "…";
    }
    return t.length <= 120 ? t : t.slice(0, 117) + "…";
  }
  // Only `cd`/comment/blank lines (or empty) — no real command was found. This
  // happens for a standalone `cd <dir>` with no `&&` suffix and no following
  // command line: the loop skipped the `cd` line and found nothing after it,
  // so falling back to the last line would render the bare `cd /workspace/…`
  // path as the title. Claude Code supplies a meaningful `description` for
  // ~97% of Bash commands (e.g. "Change to project directory"), so prefer it;
  // only fall back to the raw last line when no description exists.
  if (description) {
    return description.length <= 120 ? description : description.slice(0, 117) + "…";
  }
  const last = lines[lines.length - 1]?.trim() ?? c;
  return last.length <= 120 ? last : last.slice(0, 117) + "…";
}

/**
 * Build an ACP tool_call session update from a Claude CLI tool_use event,
 * mirroring codex-acp's CodexToolCallMapper: a descriptive title, the correct
 * `kind`, and — for file edits — a diff `content` block plus `locations` so
 * vscode-acp renders the action verb and a click-to-open diff instead of a
 * bare filename + checkmark.
 *
 * Claude tool_input shapes:
 * - Read / Write / Edit: { file_path, ... }
 * - Edit: { file_path, old_string, new_string }
 * - MultiEdit: { file_path, edits: [{ old_string, new_string }] }
 * - Bash: { command }
 * - Glob: { pattern }, Grep: { pattern, path? }, etc.
 */
function buildToolCallUpdate(
  toolCallId: string,
  toolName: string,
  toolInput: unknown,
  cwd?: string,
): {
  sessionUpdate: "tool_call";
  toolCallId: string;
  title: string;
  kind: ToolKind;
  status: "completed";
  rawInput: unknown;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
} {
  const input = (toolInput ?? {}) as Record<string, any>;
  const filePath: string | undefined =
    typeof input.file_path === "string" ? input.file_path : undefined;
  const name = shortName(filePath);

  switch (toolName) {
    case "Read": {
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: filePath ? `Read file '${name}'` : "Read file",
        kind: "read",
        status: "completed",
        rawInput: toolInput ?? {},
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
      };
    }
    case "Write": {
      // New/overwritten file: oldText null, newText = full content.
      const content = typeof input.content === "string" ? input.content : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: filePath ? `Write file '${name}'` : "Write file",
        kind: "edit",
        status: "completed",
        rawInput: toolInput ?? {},
        content: filePath
          ? [{ type: "diff", path: filePath, oldText: null, newText: content, _meta: { kind: "add" } }]
          : undefined,
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
      };
    }
    case "Edit": {
      const oldText = typeof input.old_string === "string" ? input.old_string : "";
      const newText = typeof input.new_string === "string" ? input.new_string : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: filePath ? `Edit file '${name}'` : "Edit file",
        kind: "edit",
        status: "completed",
        rawInput: toolInput ?? {},
        content: filePath
          ? [{ type: "diff", path: filePath, oldText, newText, _meta: { kind: "update" } }]
          : undefined,
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
      };
    }
    case "MultiEdit": {
      // Merge all edits into one diff: oldText = joined old_strings,
      // newText = joined new_strings (good enough for a visual diff preview).
      const edits: Array<{ old_string?: string; new_string?: string }> =
        Array.isArray(input.edits) ? input.edits : [];
      const oldText = edits.map((e) => e.old_string ?? "").join("\n");
      const newText = edits.map((e) => e.new_string ?? "").join("\n");
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: filePath ? `Edit file '${name}'` : "Edit file",
        kind: "edit",
        status: "completed",
        rawInput: toolInput ?? {},
        content: filePath
          ? [{ type: "diff", path: filePath, oldText, newText, _meta: { kind: "update" } }]
          : undefined,
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
      };
    }
    case "Bash":
    case "bash": {
      const command =
        typeof input.command === "string"
          ? input.command
          : Array.isArray(input.command)
            ? input.command.join(" ")
            : toolName;
      const description =
        typeof input.description === "string" ? input.description : undefined;
      // Report the working directory out-of-band instead of leaving Claude
      // Code's `cd <cwd>` prefix inside `command`. ACP clients derive the
      // displayed command from the first line of `rawInput.command`, so the
      // prefix would mask every command (see splitCdPrefix).
      const split = splitCdPrefix(command, cwd);
      const rawInput: Record<string, unknown> = {
        ...(typeof toolInput === "object" && toolInput !== null ? input : {}),
        command: split.command,
      };
      if (split.cwd !== undefined) rawInput.cwd = split.cwd;
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: titleForCommand(command, description, cwd),
        kind: "execute",
        status: "completed",
        rawInput,
      };
    }
    case "Glob": {
      const pattern = typeof input.pattern === "string" ? input.pattern : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: pattern ? `Search for '${pattern}'` : "Search files",
        kind: "search",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
    case "Grep": {
      const pattern = typeof input.pattern === "string" ? input.pattern : "";
      const path = typeof input.path === "string" ? input.path : "";
      const title = pattern && path
        ? `Search for '${pattern}' in ${shortName(path)}`
        : pattern
          ? `Search for '${pattern}'`
          : "Search";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title,
        kind: "search",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
    case "Skill": {
      // Claude Code's Skill tool invokes a skill (loading its SKILL.md and
      // references). Mirror ericli's "Read skill: <name>" convention so
      // vscode-acp's detectSkillLoad() recognizes it and folds it into the
      // collapsed "loaded N skill(s)" summary instead of counting it as a
      // generic execute/command. rawInput keeps the skill name under `skill`
      // (detectSkillLoad's EricCLI branch reads ri.name || ri.skill).
      const skillName =
        typeof input.skill === "string" ? input.skill :
        typeof input.name === "string" ? input.name : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: skillName ? `Read skill: ${skillName}` : "Read skill",
        kind: "execute",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
    case "NotebookEdit": {
      // Notebook cell edit — treat like a file edit (kind:edit) so it
      // categorizes with the other edits in the collapsed summary.
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: filePath ? `Edit notebook '${name}'` : "Edit notebook",
        kind: "edit",
        status: "completed",
        rawInput: toolInput ?? {},
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
      };
    }
    case "WebSearch": {
      // Mirrors codex-acp/ericli: kind:search, "Web search: <query>".
      const query =
        typeof input.query === "string" ? input.query :
        typeof input.prompt === "string" ? input.prompt : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: query ? `Web search: ${query}` : "Web search",
        kind: "search",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
    case "WebFetch": {
      // kind:fetch (the only ACP fetch kind), "Fetch '<url>'".
      const url = typeof input.url === "string" ? input.url : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: url ? `Fetch '${url}'` : "Fetch URL",
        kind: "fetch",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
    case "Task":
    case "Agent": {
      // Subagent spawn. Title from the task description/prompt (codex-acp
      // uses "Start subagent <name>"); fall back to a generic label. Status
      // is overridden to in_progress by the caller's subagent lifecycle.
      const desc =
        typeof input.description === "string" ? input.description :
        typeof input.prompt === "string" ? input.prompt :
        typeof input.subagent_type === "string" ? input.subagent_type : "";
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: desc ? `Start subagent: ${desc.slice(0, 60)}` : "Start subagent",
        kind: "other",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
    default: {
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: toolName,
        kind: "execute",
        status: "completed",
        rawInput: toolInput ?? {},
      };
    }
  }
}

/** Parse a slash command from prompt text. Returns null if not a command. */
function parseSlashCommand(prompt: string): { name: string; rest: string } | null {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith("/")) return null;
  const commandText = trimmed.slice(1).trim();
  if (!commandText) return null;
  const [name, ...restParts] = commandText.split(/\s+/);
  if (!name) return null;
  return {
    name: name.toLowerCase(),
    rest: restParts.join(" ").trim(),
  };
}

/** Read-only /goal subcommands that need no LLM turn (matches the exactArgs
 *  declared in BUILTIN_COMMANDS for /goal's turnSafe meta). */
const GOAL_READ_ONLY_SUBS = new Set([
  "", "clear", "stop", "off", "reset", "none", "cancel", "pause", "resume",
]);

/**
 * Native Claude CLI slash commands that the CLI services itself as a `local`
 * command WITH a non-interactive (headless / `claude -p`) text result — no LLM
 * turn, no API call. The CLI runs the command and returns the output as the
 * `result` field of a single `result` event with `stop_reason: null` (see
 * processSlashCommand's `case 'local'` → `{ shouldQuery: false, resultText }`,
 * then QueryEngine yielding `{ type: 'result', result: resultText,
 * stop_reason: null }`).
 *
 * Verified against CLI v2.1.88 source (claude-code-source-code):
 *   - /heapdump  — type 'local', supportsNonInteractive: true, isHidden: true.
 *                  Writes the JS heap to ~/Desktop and returns the path(s) as
 *                  text. Headless text result → surfaced here.
 *   - /context   — has TWO definitions: an interactive 'local-jsx' colored-grid
 *                  modal AND a 'local' non-interactive variant
 *                  (supportsNonInteractive: true) that returns a markdown token
 *                  breakdown. In a headless ACP session only the 'local'
 *                  variant is enabled (isEnabled: getIsNonInteractiveSession),
 *                  so it produces headless text → surfaced here.
 *
 * Deliberately NOT in this set (verified against CLI source):
 *   - /usage     — type 'local-jsx', availability: ['claude-ai']. It renders a
 *                  React <Settings> Usage modal — a VISUAL screen, not text. In
 *                  a non-interactive session processSlashCommand's
 *                  'local-jsx' case hits `if (isNonInteractiveSession) →
 *                  resolve({ messages: [], shouldQuery: false })` and emits NO
 *                  result text. There is nothing to surface, and it is not
 *                  available to API-key (proxy) users anyway.
 *   - /insights  — type 'prompt'. It CALLS THE MODEL to analyze sessions and
 *                  write an HTML report; it is not a 'local' command and does
 *                  not return via the result field with stop_reason null. It
 *                  runs as a normal turn.
 *   - /recap     — not present in CLI 2.1.88.
 *
 * These reach the adapter through the SAME queued-and-drained path as any
 * prompt (they are NOT in isReadOnlyCommand, so vscode-acp does not fire them
 * mid-turn as a side-channel; they run serially and are drained like a normal
 * turn). The adapter used to DROP their output (the `result` handler ignored
 * `event.text`), so /heapdump and /context showed nothing in the ACP chat even
 * though the CLI had produced a result. This set names the natives whose
 * result text is surfaced to the client as a transient commandOutput row when
 * it arrives — giving the CLI's own (precise) data without fabricating it on
 * the adapter side.
 *
 * Kept as an explicit allowlist (not "any result with no stop reason") so a
 * genuine end_turn that happens to carry no text is never mis-rendered, and a
 * future native command can be added deliberately.
 */
const CLI_LOCAL_COMMAND_NAMES = new Set(["heapdump", "context"]);

/** True when the prompt being forwarded to the CLI is a native `local`
 *  slash command (e.g. /heapdump, /context) that the CLI services itself with
 *  a headless text result. Used to recognize its result event so the CLI's
 *  output can be surfaced as a commandOutput row instead of being dropped. */
function isCliLocalCommandPrompt(text: string): boolean {
  const cmd = parseSlashCommand(text);
  return !!cmd && CLI_LOCAL_COMMAND_NAMES.has(cmd.name);
}

/** Check if a slash command is read-only (no LLM turn needed). Used both for
 *  the per-session prompt-lock bypass (read-only commands run concurrently
 *  with an in-flight turn) and for dispatchSlashCommand's fast path. */
function isReadOnlyCommand(name: string, rest?: string): boolean {
  if (name === "ps" || name === "status" || name === "skills" || name === "list-agents") {
    return true;
  }
  if (name === "goal" && GOAL_READ_ONLY_SUBS.has((rest ?? "").trim().toLowerCase())) {
    return true;
  }
  return false;
}

/**
 * Build the prompt for /review-branch and /review-commit. The model has Bash
 * tool access, so it runs the diff command itself and reviews the result in a
 * single turn — standing in for codex-acp's app-server-side review/start.
 */
function buildReviewTurnPrompt(diffCommand: string, scope: string): string {
  return [
    `Please review ${scope}.`,
    ``,
    `Run \`${diffCommand}\` to see the changes, then review them for:`,
    `- correctness and potential bugs`,
    `- security issues`,
    `- readability and style`,
    `- anything that could be simplified or is missing (e.g. tests, error handling)`,
    ``,
    `Report findings grouped by severity (critical → minor), each with the file and line. If there is nothing to review, say so.`,
  ].join("\n");
}

async function buildConfigOptions(store: SessionStore, sessionId: string) {
  const availableModels = await getPickerModelList();
  const modelOverride = store.getConfigOverrides(sessionId)["model"] as string | undefined;
  let currentPicker =
    modelOverride || getDefaultEndpointId() || getDefaultModelFromSettings();
  // Picker options come from healthy acpEndpoints (or settings). If the
  // resolved default is not in that list, snap to the first available entry.
  // A just-selected override that is temporarily unhealthy (or a plain model
  // id outside the endpoint list) stays visible so the UI does not drop it.
  if (!availableModels.some((m) => m.id === currentPicker)) {
    if (modelOverride) {
      const ep = findAcpEndpoint(modelOverride);
      availableModels.unshift({
        id: modelOverride,
        name: ep?.name ?? modelOverride,
      });
    } else {
      currentPicker = availableModels[0].id;
    }
  }
  const currentMode = store.getMode(sessionId) ?? DEFAULT_MODE;
  const effortOverride = store.getConfigOverrides(sessionId)["effort"] as string | undefined;
  const currentCollabMode = sessionCollaborationModes.get(sessionId) ?? DEFAULT_COLLABORATION_MODE;

  // Effort levels follow the backend model id, not the endpoint label id.
  const backendModel = resolveBackendModel(currentPicker);
  const modelEfforts = getEffortsForModel(backendModel);
  const defaultEffort = getDefaultEffort(backendModel);
  const currentEffort =
    effortOverride && modelEfforts.includes(effortOverride)
      ? effortOverride
      : defaultEffort;

  const configOptions: any[] = [
    {
      id: "mode",
      name: "Mode",
      type: "select" as const,
      category: "mode",
      description: "Approval and sandboxing preset for the session",
      options: AVAILABLE_MODES.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
      currentValue: currentMode,
    },
    {
      id: COLLABORATION_MODE_CONFIG_ID,
      name: "Collaboration mode",
      type: "select" as const,
      category: "collaboration_mode",
      description: "How the agent collaborates for subsequent turns",
      options: [
        { value: DEFAULT_COLLABORATION_MODE, name: "Default" },
        { value: PLAN_COLLABORATION_MODE, name: "Plan", description: "Plan before making changes" },
      ],
      currentValue: currentCollabMode,
    },
    {
      id: "model",
      name: "Model",
      type: "select" as const,
      category: "model",
      description: "Model / Strata host from Claude Code settings (~/.claude/settings.json)",
      options: availableModels.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.id,
      })),
      currentValue: currentPicker,
    },
  ];

  // Only show effort picker if the model supports thinking
  if (modelEfforts.length > 0) {
    configOptions.push({
      id: "effort",
      name: "Effort",
      type: "select" as const,
      category: "effort",
      description: "Thinking effort level",
      options: modelEfforts.map((e) => ({
        value: e,
        name: ALL_EFFORT_LEVELS[e]?.name ?? e,
        description: ALL_EFFORT_LEVELS[e]?.description ?? "",
      })),
      currentValue: currentEffort,
    });
  }

  return configOptions;
}

export interface ClaudeCodeAgentOptions {
  /**
   * How long to wait (ms) at turn end for pending subagent
   * <task-notification> messages to arrive before marking them completed as
   * a fallback. Real Claude awaits subagents before ending the turn;
   * GLM/EricAI ends the turn early and the notifications land within 1-5s.
   * Overridable so tests can avoid the full wait.
   * @default 15000
   */
  pendingAgentWaitMs?: number;
}

export function createClaudeCodeAgent(
  connection: AgentSideConnection,
  options: ClaudeCodeAgentOptions = {}
): Agent {
  const pendingAgentWaitMs = options.pendingAgentWaitMs ?? 15000;
  const store = new SessionStore();
  goalStore = store;
  const runner = new ClaudeRunner();
  // A spawn-key mismatch (e.g. switching collaboration mode) respawns the CLI
  // with --resume, which SIGTERMs the old process tree — including any
  // background bash it hosts. Give pending background commands a bounded
  // window to finish before the respawn pulls the rug out.
  runner.onRespawnGuard = async (trackingId: string) => {
    const drained = await awaitBackgroundBashDrain(trackingId, 30_000);
    if (!drained) {
      logger.warn(
        `[agent-cli-acp] background bash still running 30s after drain window for ${trackingId}; it dies with the respawned process`,
      );
    }
  };
  const cancelledSessions = new Set<string>();
  // A queued steer carries its text PLUS any image content blocks the client
  // attached (session/steer now carries `images` ACP blocks). Images are
  // converted to stream-json stdin blocks up front so drainSteerQueue can send
  // them via continueSessionStreamingWithContent (mirroring the main turn).
  type SteerItem = {
    text: string;
    images: import("./claude-runner.js").StdinContentBlock[];
  };
  const steerQueues = new Map<string, SteerItem[]>();
  // Per-session prompt serialization + cancel scoping.
  //
  // The bug: cancel() latches cancelledSessions for the in-flight prompt, but
  // prompts serialize per session (sessionPromptLocks), so a NEW prompt queued
  // behind the cancelled one reaches executePrompt right after the in-flight one
  // settles — while the latch is still set — and was wrongly cancelled before it
  // started ("stop mid-stream, then the queued 'Send Now' message vanishes
  // instead of running as its own turn").
  //
  // Fix: tag each prompt with a monotonically-increasing generation
  // (promptGenCounter, assigned at queue time). executePrompt records the
  // generation it's running as the in-flight one (inFlightGen). cancel() latches
  // the session AND records the in-flight generation as the cancel's target
  // (cancelledGen). A prompt is treated as "cancelled before start" only if the
  // cancel's target generation matches its OWN, so a fresh post-cancel prompt
  // (a later generation) is not hit by the stale latch.
  const promptGenCounter = new Map<string, number>();
  // sessionId -> generation of the prompt currently executing.
  const inFlightGen = new Map<string, number>();
  // sessionId -> the generation a cancel was aimed at (the in-flight prompt).
  const cancelledGen = new Map<string, number>();
  /**
   * True if the session's current cancel latch targets `gen` — i.e., a cancel()
   * was aimed at the prompt with this generation AND the session is still
   * latched. A prompt should only treat itself as cancelled when the cancel
   * was aimed at ITS generation; a stale latch from an earlier (already-settled)
   * prompt must not cancel a fresh prompt that merely shares the session.
   */
  const isCancelledForGen = (sessionId: string, gen: number): boolean =>
    cancelledSessions.has(sessionId) && cancelledGen.get(sessionId) === gen;
  // Per-session auto-follow-up counter. When a turn ends with subagent(s)
  // still pending (premature end_turn), we enqueue a synthetic steer that
  // starts a new turn so the Claude CLI injects the pending
  // <task-notification> results. This is bounded per session to prevent an
  // infinite cascade (an auto-follow-up turn that itself spawns subagents
  // could re-trigger). See `ericli-subagent-late-arrival-turn-trigger`.
  const autoFollowUpCount = new Map<string, number>();
  const AUTO_FOLLOW_UP_CAP = 3;
  // Auto follow-up runs AFTER session/prompt returns, so a queued Send Now
  // (Zed: cancel then session/prompt; vscode-acp: promptEnd then sendPrompt)
  // is not stuck behind the subagent turn. A newer prompt bumps the epoch and
  // the follow-up skips or aborts. Pending = scheduled or echoing; active =
  // its CLI turn is in flight and must be killed before the user prompt.
  const followUpEpoch = new Map<string, number>();
  const autoFollowUpPending = new Set<string>();
  const autoFollowUpActive = new Set<string>();
  const bumpFollowUpEpoch = (sessionId: string): void => {
    followUpEpoch.set(sessionId, (followUpEpoch.get(sessionId) ?? 0) + 1);
  };
  // Degenerate empty-turn retry guard: when a turn returns end_turn with
  // zero tokens, no text, and no tool call, the CLI was answering a synthetic
  // control frame rather than the user's prompt. Re-deliver the same turn
  // once (bounded) so the user does not get a silent empty bubble. Mirrors
  // ericli's MAX_REFUSAL_RETRIES but smaller — each retry here is a full
  // subprocess turn, not an in-loop continue.
  const emptyTurnRetries = new Map<string, number>();
  const MAX_EMPTY_TURN_RETRIES = 1;
  // Sessions whose steer queue is currently being drained. drainSteerQueue()
  // awaits LLM turns, so without this a second call (pre-turn vs post-turn vs
  // post-compaction) could run concurrently and interleave two consumers over
  // the same queue, delivering messages out of order.
  const steerDraining = new Set<string>();

  // Background drain promises started by executePrompt's post-turn
  // non-blocking drainSteerQueue(). The next prompt() chains on these so it
  // waits for the drain's LLM turns to finish before starting its own turn —
  // otherwise a new prompt would race with the drain's continueSessionStreaming
  // (same onEvent closure, same --resume session id). Cleared on settle.
  const pendingDrainPromises = new Map<string, Promise<unknown>>();

  // ─── Per-session prompt serialization ─────────────────────────────────────
  // The ACP SDK dispatches each incoming `session/prompt` request concurrently
  // — its read loop (acp.js #receive) calls #processMessage without awaiting
  // it, so a second prompt that arrives while the first is still streaming
  // (e.g. vscode-acp sends a read-only slash command like /skills mid-turn)
  // runs a SECOND prompt() handler on the same session in parallel. That race
  // corrupts shared per-session state (sessionTodos, sessionEstimators, the
  // Claude --resume session id, the onEvent closure) and can drop the slash
  // command's agent_message_chunk entirely. Serialize prompts per session: a
  // prompt that arrives mid-turn simply waits for the in-flight one to finish
  // before running. Read-only slash commands are fast (no LLM turn), so the
  // wait is short; mutating commands (/compact, /clear) and regular prompts
  // queue behind the active turn as the user expects.
  const sessionPromptLocks = new Map<string, Promise<unknown>>();

  // sessionId -> a mid-turn default→plan flip that interrupted the in-flight
  // prompt (interruptForPlanMode). The flip SIGINTs the running turn and
  // re-prompts internally, so WITHOUT a hold the victim prompt() resolves the
  // moment its turn dies: the client sees promptEnd (button flips to Send,
  // and a "Turn ended with status: error_during_execution" line lands in the
  // chat) while the re-prompted turn streams on for minutes with no way to
  // Stop it. The hold makes the victim prompt() await the re-prompt and
  // return ITS result, so the client-side turn spans the interrupt.
  // victimGen ties the hold to exactly one prompt generation: only the
  // prompt() whose turn was SIGINT'd claims it; later prompts have a greater
  // generation and never match. An unclaimed hold (the victim was an internal
  // turn whose prompt() had already returned, e.g. a goal-eval continuation)
  // is dropped when the re-prompt settles.
  const modeFlipHolds = new Map<
    string,
    { victimGen: number; result: Promise<PromptResponse> }
  >();

  // True for the entire duration of a executePrompt() call — from entry through
  // the LLM turn, steer drain, auto-compact, and the end_turn return. Unlike
  // runner.isRunning() (which flips false the moment the Claude subprocess
  // closes, before the drain runs) this spans the whole turn tail. Used by
  // handleSteer() to decide whether a steer should be queued vs. dropped: a
  // steer typed in the last moments of streaming arrives after the subprocess
  // closes but while a turn is still in flight, and must be queued (then
  // drained at line ~2056) rather than silently dropped. Cleared in a finally
  // so it can't get stuck true if executePrompt throws.
  const sessionPromptInFlight = new Set<string>();

  // ─── Subagent (Agent tool) lifecycle tracking ─────────────────────────────
  // The Agent tool spawns a subagent that runs ASYNCHRONOUSLY: the tool_result
  // it emits immediately ("Async agent launched successfully...") is a launch
  // acknowledgment, NOT a completion signal. The subagent keeps running for
  // seconds to minutes afterwards.
  //
  // Completion is signaled by a <task-notification> that Claude injects back
  // into the main conversation as a `user` text message once the subagent
  // finishes (or is stopped). The notification carries a task-id (NOT the
  // tool_use_id) and a <summary> that names the agent by its description
  // (e.g. `Agent "Trace interrupt..." completed` / `background agent
  // "Trace interrupt..."`). We link spawn→completion by description, since
  // the tool_use_id is never reused by the notification.
  //
  // We emit status:"in_progress" at the tool_use, flip to "completed" when the
  // matching <task-notification> arrives mid-turn, and fall back to a turn-end
  // flush for any still pending (the premature-end_turn case — see below).
  // Maps Claude's native tool_use id → { acpCallId, description }.
  const sessionPendingAgents = new Map<
    string,
    Map<string, { acpCallId: string; description: string }>
  >();

  /**
   * Mark every still-pending subagent tool_call as failed and drop the map.
   * Used when the live Claude process is about to die (mid-turn auto-compact
   * SIGINT, discardLiveSession before summarize) so ghost `in_progress` rows
   * cannot defer `drainSteerQueue` forever or trigger a false auto-follow-up
   * against a process that will never emit `<task-notification>`.
   */
  const clearSessionPendingAgents = (sid: string, reason: string): void => {
    const pending = sessionPendingAgents.get(sid);
    if (!pending || pending.size === 0) {
      sessionPendingAgents.delete(sid);
      return;
    }
    logger.info(
      `Clearing ${pending.size} pending subagent(s) for session ${sid} (${reason})`,
    );
    for (const [, info] of pending) {
      connection
        .sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: info.acpCallId,
            status: "failed",
          } as any,
        })
        .catch(() => {});
    }
    pending.clear();
    sessionPendingAgents.delete(sid);
  };

  // Non-subagent tools (Bash/Read/Edit/Grep/…) use the same in_progress →
  // completed lifecycle, but resolve on the tool_result message (not a
  // <task-notification>). The runner collects the tool_use_ids a user message
  // resolves (claude-runner.ts `toolResultIds`); we flip each matching pending
  // tool to "completed" when that user event arrives. Without this, every tool
  // is emitted as status:"completed" at the tool_use and the chat UI never
  // shows a running phase — the command text appears only after the tool ends.
  // Maps sessionId → (Claude tool_use_id → ACP toolCallId).
  const sessionPendingTools = new Map<string, Map<string, string>>();
  // Parallel to sessionPendingTools: maps toolUseId → toolName so the
  // permission_request handler can correlate a permission event (which
  // carries toolName but NOT toolUseId) back to the in-progress tool row
  // that was emitted for the same tool_use.
  const sessionPendingToolNames = new Map<string, Map<string, string>>();
  // Background Bash commands: a Bash tool_use with run_in_background:true
  // returns an immediate "Command running in background" tool_result within
  // the SAME turn. The interactive CLI (and a live `claude -p` stream-json
  // process) later opens its own turn when the command finishes: it enqueues
  // a `<task-notification>` and, if no prompt is in flight, dequeues it as a
  // user message and runs the model. Record each command so that turn can be
  // relayed. Do not invent a "still running" follow-up at end_turn — that
  // holds a turn open and the real notification is absorbed into it.
  // Maps sessionId → (Claude tool_use_id → { acpCallId, command, startedAt }).
  const sessionBackgroundBash = new Map<string, Map<string, { acpCallId: string; command: string; startedAt: number }>>();
  /** Poll until the session's background bash entries drain (notifications
   *  delete them) or the bound expires. Returns true when drained. */
  async function awaitBackgroundBashDrain(sessionId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while ((sessionBackgroundBash.get(sessionId)?.size ?? 0) > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return (sessionBackgroundBash.get(sessionId)?.size ?? 0) === 0;
  }
  // sessionId → true once loadSession's transcript replay has rehydrated
  // sessionBackgroundBash for it. Lets /ps tell a resumed session's empty
  // tracker apart from a fresh session's empty tracker — see the /ps
  // handler ("restored session" notice). Cleared by /clear.
  const sessionResumedFromReplay = new Set<string>();

  // ─── Todo list (plan) tracking ───────────────────────────────────────────
  // Claude Code's TaskCreate/TaskUpdate/TaskList tools manage a todo list.
  // We mirror them into ACP `session/update` with sessionUpdate:"plan" +
  // entries:PlanEntry[] so vscode-acp renders a plan bar with the task count
  // (like codex-acp's update_plan). The plan is a full snapshot replacement
  // each time, so the count reflects the current list size — not a running
  // total of updates (the user wants "how many todo list", not "how many
  // updates").
  // taskId → { content, status }. Order preserved by insertion.
  const sessionTodos = new Map<string, Map<string, { content: string; status: string }>>();

  /** Normalize Claude's task status to an ACP PlanEntryStatus. */
  function toPlanStatus(s: unknown): "pending" | "in_progress" | "completed" {
    const v = String(s ?? "").toLowerCase();
    if (v === "completed" || v === "done") return "completed";
    if (v === "in_progress" || v === "in-progress" || v === "running") return "in_progress";
    return "pending";
  }

  /**
   * Apply a TaskCreate/TaskUpdate/TaskList tool call to the per-session todo
   * map and emit a `plan` session update snapshot. Returns true if the event
   * was a task tool (and thus handled here).
   *
   * Claude tool_input shapes observed from GLM-5.2 (two valid TaskCreate forms):
   * - Batch:    { tasks: [{ subject, description, activeForm }] }
   * - Scalar:   { subject, description, activeForm }   (one task, top-level)
   *   ids are assigned by Claude CLI and surface only in the tool_result, so
   *   we assign synthetic ids `task-N` in creation order.
   * - TaskUpdate: { taskId, status?, subject?, addBlockedBy?, owner? }
   *   `taskId` is a numeric string ("1", "2") referencing the Nth task, OR a
   *   Claude-internal id we never saw. We match by synthetic id (`task-N`),
   *   then by `task-N` derived from a bare numeric id, then by subject.
   * - TaskList: {} (no-op; the list is already tracked)
   */
  // Optional receiver for the plan snapshot handleTaskTool builds. The live
  // path leaves this undefined (handleTaskTool emits nothing itself); the
  // session/load replay path passes one so the snapshot is buffered with the
  // rest of the replayed updates instead of emitted inline.
  function handleTaskTool(
    sessionId: string,
    toolName: string,
    toolInput: unknown,
    out?: { snapshot?: any },
  ): boolean {
    if (toolName !== "TaskCreate" && toolName !== "TaskUpdate" && toolName !== "TaskList") {
      return false;
    }
    let todos = sessionTodos.get(sessionId);
    if (!todos) {
      todos = new Map();
      sessionTodos.set(sessionId, todos);
    }

    const input = (toolInput ?? {}) as Record<string, any>;
    // Where the built plan snapshot goes. When `out` is provided (replay path),
    // write it there for the caller to buffer; otherwise emit it directly on
    // the connection (live path).
    const deliver = (snapshot: any) => {
      if (!snapshot) return;
      if (out) {
        out.snapshot = snapshot;
      } else {
        connection.sessionUpdate({ sessionId, update: snapshot } as any).catch(() => {
          // Best effort.
        });
      }
    };

    if (toolName === "TaskCreate") {
      // Accept BOTH schemas: a `tasks` array (batch) OR a single task
      // described by top-level subject/description/activeForm (scalar).
      // GLM-5.2 emits the scalar form most often.
      const batch: Array<Record<string, any>> = Array.isArray(input.tasks)
        ? input.tasks
        : [];
      const scalar =
        typeof input.subject === "string" || typeof input.description === "string"
          ? [input]
          : [];
      const tasks = batch.length ? batch : scalar;
      let deduped = 0;
      for (const t of tasks) {
        const content =
          (typeof t.subject === "string" && t.subject) ||
          (typeof t.description === "string" && t.description) ||
          (typeof t.activeForm === "string" && t.activeForm) ||
          "task";
        // Dedup by content: the model (notably GLM-5.2) sometimes re-emits a
        // TaskCreate for a task it already created earlier in the session
        // (re-planning). Appending a second `task-N` with the same content
        // produced duplicate plan entries that never cleared. If an entry with
        // the same content already exists, skip it rather than adding a dupe.
        let alreadyTracked = false;
        for (const existing of todos.values()) {
          if (existing.content === content) {
            alreadyTracked = true;
            break;
          }
        }
        if (alreadyTracked) {
          deduped++;
          continue;
        }
        // Assign a synthetic id in creation order. Claude's real task ids
        // only surface in the tool_result (not the tool_use input), so we
        // can't key on them; we match TaskUpdate by derived id/subject below.
        const id = `task-${todos.size + 1}`;
        todos.set(id, { content, status: "pending" });
      }
      logger.debug(
        `TaskCreate: +${tasks.length - deduped} task(s)${deduped ? ` (${deduped} dup skipped)` : ""}, list now ${todos.size}`,
      );
    } else if (toolName === "TaskUpdate") {
      const rawTaskId = String(input.taskId ?? input.task_id ?? "");
      const status = toPlanStatus(input.status);
      const subject =
        typeof input.subject === "string" && input.subject.trim()
          ? input.subject.trim()
          : "";
      // Resolve a bare numeric id ("1") to our synthetic `task-N` form so a
      // status flip keyed only by position still lands on the right entry.
      let synthId = rawTaskId;
      if (rawTaskId && !todos.has(rawTaskId) && /^\d+$/.test(rawTaskId)) {
        synthId = `task-${rawTaskId}`;
      }
      // Try to match an existing entry: synthetic id first, then by subject
      // content. Claude's TaskUpdate sometimes references Claude-internal ids
      // we never saw, so id matching can fail — subject matching is the
      // reliable fallback. We must NOT add a spurious new entry on a failed
      // match (that would inflate the count and is what caused "3 created,
      // only N shown" drift).
      let matchedId: string | null = null;
      if (synthId && todos.has(synthId)) {
        matchedId = synthId;
      } else if (subject) {
        for (const [id, t] of todos) {
          if (t.content === subject) { matchedId = id; break; }
        }
      }
      // Final fallback: a status-only TaskUpdate (taskId + status, no subject)
      // whose taskId is a Claude-internal id we never tracked. The model emits
      // these to mark the task it just finished as completed/in_progress. When
      // there is exactly ONE task currently in_progress, that is almost
      // certainly the one being updated (the active task transitions to
      // completed when done; a pending task flips to in_progress when started).
      // Match it so the plan panel reflects the transition instead of leaving
      // every entry stuck at "pending". If there are zero or multiple
      // in_progress tasks, don't guess — leave the list unchanged.
      if (!matchedId && input.status !== undefined && !subject) {
        let inProgressId: string | null = null;
        let inProgressCount = 0;
        for (const [id, t] of todos) {
          if (t.status === "in_progress") {
            inProgressId = id;
            inProgressCount++;
          }
        }
        if (inProgressCount === 1 && inProgressId) {
          matchedId = inProgressId;
          logger.debug(
            `TaskUpdate: taskId=${rawTaskId} unmatched by id/subject; ` +
              `applying status=${status} to the sole in_progress task`,
          );
        }
      }
      if (matchedId) {
        const existing = todos.get(matchedId)!;
        if (subject) existing.content = subject;
        // Only mutate status when the update actually carries one. A
        // TaskUpdate with only `addBlockedBy`/`owner` (no `status`) must not
        // reset an in_progress task back to pending.
        if (input.status !== undefined) existing.status = status;
      } else if (subject) {
        // Update for a task we didn't see created AND we can't match by
        // subject — only then add it, so the count reflects a genuinely new
        // tracked item. Bare taskId with no subject is ignored (can't render
        // it meaningfully and it's almost certainly a Claude-internal id).
        const id = `task-${todos.size + 1}`;
        todos.set(id, { content: subject, status });
      }
      logger.debug(`TaskUpdate: taskId=${rawTaskId} status=${input.status ?? "(none)"} matched=${matchedId ?? "none"}, list ${todos.size}`);
    }
    // TaskList: nothing to apply; we already track the list.

    // Build a full plan snapshot — but ONLY when there is at least one tracked
    // todo. An empty snapshot would render as "Plan (no content)" in the UI,
    // which happens when the model calls TaskUpdate on tasks it never created
    // (e.g. GLM-5.2 replaying task ids it saw in memory/prior context across a
    // new session where sessionTodos is empty). In that case there is genuinely
    // nothing to plan, so we return null (no emission) rather than flash an
    // empty bar. Returning the snapshot (instead of emitting inline) lets the
    // caller decide delivery: the live path emits immediately, the session/load
    // replay path buffers it with the rest of the replayed updates.
    if (todos.size === 0) {
      return true;
    }
    const entries = Array.from(todos.entries()).map(([_id, t]) => ({
      content: t.content,
      priority: "medium" as const,
      status: t.status as "pending" | "in_progress" | "completed",
    }));
    const snapshot = {
      sessionUpdate: "plan",
      entries,
      // These come from Claude Code's TaskCreate/TaskUpdate/TaskList tools — a
      // TODO list, as the note at the top of this section says. ACP has one
      // channel for both a plan and a task list, and the client titles the bar
      // "Plan" by default, so a checklist read as a strategy.
      //
      // Adapter-neutral hint, shared with the other adapters: a client that ignores
      // _meta renders exactly as before.
      _meta: { acp: { plan: { kind: "todo", title: "Todos" } } },
    } as any;
    // When the caller supplies a receiver (session/load replay, or the
    // post-compaction re-push below), buffer the snapshot there instead of
    // emitting inline — the caller decides delivery timing.
    if (out) {
      out.snapshot = snapshot;
    } else {
      deliver(snapshot);
    }
    return true;
  }

  /**
   * Collapse all whitespace runs to a single space and trim, for robust steer
   * matching. The client (vscode-acp) sends and echoes steer text through the
   * same collapsed rule (its `collapseWhitespaceChars` / `steerEchoMatchesEntry`),
   * so comparing collapsed forms tolerates the line-wrap / trailing-space drift
   * between what the user typed, what was queued, and what is echoed back.
   */
  const collapseSteerText = (s: string): string => s.replace(/\s+/g, " ").trim();

  /**
   * Steering notification — a user message sent while a turn is active.
   * Never injected into the running Claude turn: it is queued on `steerQueues`
   * and delivered as a clean follow-up turn by `drainSteerQueue` after the
   * current turn ends (via `continueSessionStreaming` on the persistent CLI).
   * Injecting into the live turn's stdin makes the CLI re-plan around the
   * injected line (a 5-11s pause with no events), so the steer is kept local
   * and answered as its own turn instead.
   *
   * Custom ACP extension: `session/steer`.
   */
  async function handleSteer(params: { sessionId: string; text: string; images?: ReadonlyArray<{ type: string; data?: unknown; mimeType?: string | null }> }): Promise<void> {
    const { sessionId, text } = params;
    if (!store.has(sessionId)) {
      logger.warn(`Steer request for unknown session ${sessionId}`);
      return;
    }
    // A turn is "active" for steering while EITHER the Claude subprocess is
    // streaming OR a executePrompt() is still in flight. runner.isRunning() flips
    // false the moment the subprocess closes (claude-runner.ts proc.on('close'))
    // — but executePrompt() still runs the steer drain + auto-compact + return
    // end_turn after that. Without the in-flight check, a steer typed in the
    // last moments of streaming (subprocess closed, executePrompt in its drain
    // tail) would hit this guard, log "no active turn", and be silently
    // dropped instead of queued — so it never appeared in the chat before the
    // next turn.
    if (!runner.isRunning(sessionId) && !sessionPromptInFlight.has(sessionId)) {
      logger.info(`Steer request for idle session ${sessionId} — ignoring (no active turn)`);
      return;
    }
    // The turn this steer was aimed at is being cancelled. Queuing it now would
    // reintroduce exactly what the cancel discards: the steer would sit here
    // until the NEXT turn's drain and be answered after a message the user sent
    // later. The client still holds it queued, so it drains as its own prompt.
    if (cancelledSessions.has(sessionId)) {
      logger.info(`Steer request for cancelled session ${sessionId} — ignoring (turn is stopping)`);
      return;
    }

    // Never inject into the running turn's stdin — the Claude CLI queues a
    // second `user` line and re-plans around it (a multi-second pause with no
    // events). Instead queue the steer for delivery as a clean follow-up turn
    // by `drainSteerQueue` once the current turn ends.
    if (!steerQueues.has(sessionId)) {
      steerQueues.set(sessionId, []);
    }
    // Convert the ACP image blocks to stream-json stdin blocks now (same
    // helper the main prompt path uses). Best-effort: blocks with empty data
    // are skipped, matching acpImageBlocksToStdinBlocks.
    const steerImages = params.images
      ? acpImageBlocksToStdinBlocks(params.images)
      : [];
    steerQueues.get(sessionId)!.push({ text, images: steerImages });
    logger.info(`Steer queued for session ${sessionId}: ${text.length} chars${steerImages.length ? ` (+${steerImages.length} image(s))` : ""}`);
    // Stage 1 of the two-stage steer receipt (mirrors ericli's Option A):
    // emit a DISTINCT `user_message_accepted` notification so vscode-acp can
    // show the user's mid-turn bubble immediately (inserted before the running
    // turn) instead of leaving a queue chip tagged "in turn" for the whole
    // tool call.
    //
    // This is deliberately NOT a delivered-echo chunk. A plain delivered chunk
    // on receipt would be treated by the client as DELIVERED — it would splice
    // the queue entry and release the next queued message, so several
    // interjections during one long tool call all arrive at the drain at once
    // and the model answers only the last (the pile-up bug ericli hit). The
    // `user_message_accepted` type is visually-only: the client shows the
    // bubble but keeps the entry in the queue. The stage-2 delivered echo
    // (emitted in drainSteerQueue when the message is actually sent to the
    // model) is the only signal that splices the entry and releases the next
    // message — so the queue semantics stay intact.
    await connection
      .sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "user_message_accepted",
          content: { type: "text", text },
        } as any,
      })
      .catch(() => { /* non-fatal: visual-only ack */ });
  }

  /**
   * Retract a steer that the client queued (via `session/steer`) but then removed
   * from its own queue (the user deleted the queue chip). `session/steer` is a
   * notification with no retract, so without this the message would sit in
   * `steerQueues` and be delivered as a follow-up turn at the end of the current
   * one — i.e. the model would answer a message the user deleted.
   *
   * Symmetric with `handleSteer`: match on collapsed text, remove the first
   * queued entry that matches, and emit a `user_message_removed` sessionUpdate so
   * the client can drop the bubble it showed at stage-1 accept. If the matching
   * steer was already delivered to the model (drainSteerQueue ran), there is
   * nothing left in the queue to remove and this is a documented no-op — a steer
   * the model already saw cannot be unsent.
   */
  async function handleSteerRemove(params: { sessionId: string; text: string }): Promise<void> {
    const { sessionId, text } = params;
    if (!store.has(sessionId)) {
      logger.warn(`Steer-remove for unknown session ${sessionId}`);
      return;
    }
    const queue = steerQueues.get(sessionId);
    const target = collapseSteerText(text);
    if (!queue || !target) {
      // Nothing queued (or empty text) — the steer was either already drained
      // into the model or never accepted. No-op.
      logger.info(`Steer-remove for session ${sessionId}: no queued steer to retract (queueLen=${queue?.length ?? 0})`);
      return;
    }
    const idx = queue.findIndex((q) => collapseSteerText(q.text) === target);
    if (idx === -1) {
      logger.info(`Steer-remove for session ${sessionId}: no matching queued steer (already delivered or never queued)`);
      return;
    }
    queue.splice(idx, 1);
    logger.info(`Steer removed for session ${sessionId}: ${text.length} chars (remaining=${queue.length})`);
    await connection
      .sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "user_message_removed",
          content: { type: "text", text },
        } as any,
      })
      .catch(() => { /* non-fatal: visual-only retract ack */ });
  }

  /**
   * Reusable compaction flow — used by both the /compact slash command
   * and the auto-compact trigger. Asks the LLM to summarize the current
   * conversation, then replaces the old Claude session with a fresh one
   * seeded with the summary.
   *
   * Returns true if compaction succeeded.
   */
  /**
   * Dispatch a built-in slash command (/ps, /clear, /compact, /status,
   * /skills, /goal). Shared by prompt() and the steer-drain loop so both entry
   * points behave identically — previously the steer path was a hand-rewritten
   * copy that silently dropped several cases.
   *
   * Returns:
   *   - { handled: false }            — not a slash command (or unknown); caller should send it as a plain prompt.
   *   - { handled: true, startTurn?, goalStart? } — command handled. If startTurn is set, the caller should start an LLM turn with it; goalStart marks a /goal objective whose preamble the caller applies via frameTurnPrompt (startTurn is then the bare objective), while other startTurns (e.g. /review's built prompt) are sent as-is. Otherwise the command was fully serviced (read-only, /clear, /compact, /goal clear|pause|resume) and the caller should do nothing further.
   */
  async function dispatchSlashCommand(
    sessionId: string,
    connection: AgentSideConnection,
    runner: ClaudeRunner,
    store: SessionStore,
    text: string,
  ): Promise<{ handled: boolean; startTurn?: string; goalStart?: boolean }> {
    const command = parseSlashCommand(text);
    if (!command) return { handled: false };
    const { name, rest } = command;

    if (name === "ps") {
      // List the session's background Bash commands (started with
      // run_in_background:true). A command is "running" while its completion
      // (a later tool_result reusing the tool_use_id / a <task-notification>)
      // has NOT yet been detected — collectCompletedBackgroundBash removes it
      // from sessionBackgroundBash when it finishes, so what remains here is
      // the live set. Previously this was a hardcoded "No background terminals
      // running." stub; now it reflects the real tracked background commands.
      const bg = sessionBackgroundBash.get(sessionId);
      let psText: string;
      if (!bg || bg.size === 0) {
        psText = "No background terminals running.";
        // A resumed (session/load-replayed) session with an empty tracker
        // would otherwise read as a bug: the user's pre-reload background
        // commands are NOT tracked — the live map is per-agent-process, and
        // replay only rehydrates commands whose completion never surfaced
        // in the transcript. Say so, so "No background terminals running."
        // is self-explanatory instead of looking like a stale/wrong answer.
        if (sessionResumedFromReplay.has(sessionId)) {
          psText +=
            "\n(restored session — background commands started before the resume are tracked only while their completion has not been reported; start a new background command to see it listed)";
        }
      } else {
        const fmtElapsed = (ms: number): string => {
          const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
          if (s < 60) return `${s}s`;
          const m = Math.floor(s / 60);
          if (m < 60) return `${m}m ${s % 60}s`;
          const h = Math.floor(m / 60);
          return `${h}h ${m % 60}m`;
        };
        psText =
          `${bg.size} background command(s) running:\n` +
          [...bg.values()]
            .map((info) => `- [${fmtElapsed(info.startedAt)}] ${info.command}`)
            .join("\n");
      }
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: psText },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
          // Without this marker a client cannot tell command output from the
          // assistant's own text, so vscode-acp's compact mode folded it into the
          // running turn's collapsed block instead of showing it beside the command.
          _meta: { commandOutput: true },
        } as any,
      });
      return { handled: true };
    }

    if (name === "list-agents") {
      const { readdirSync, readFileSync } = await import("node:fs");
      const { join: joinPath } = await import("node:path");
      const { homedir } = await import("node:os");

      const sessionsDir = joinPath(homedir(), ".claude", "sessions");
      interface SessionEntry {
        pid?: number;
        sessionId?: string;
        name?: string;
        cwd?: string;
        startedAt?: number;
        status?: string;
      }
      const entries: SessionEntry[] = [];
      let dirEntries: import("node:fs").Dirent[];
      try {
        dirEntries = readdirSync(sessionsDir, { withFileTypes: true });
      } catch {
        dirEntries = [];
      }
      for (const d of dirEntries) {
        if (!d.isFile() || !d.name.endsWith(".json")) continue;
        try {
          const raw = readFileSync(joinPath(sessionsDir, d.name), "utf-8");
          entries.push(JSON.parse(raw) as SessionEntry);
        } catch {
          // skip unreadable
        }
      }

      const myPid = process.pid;
      const claudeSid = store.getClaudeSessionId(sessionId);
      const isSelf = (e: SessionEntry) =>
        e.pid === myPid || (claudeSid && e.sessionId === claudeSid);

      const self = entries.find(isSelf);
      const others = entries.filter((e) => !isSelf(e));

      const fmtElapsed = (ms: number): string => {
        const s = Math.floor((Date.now() - ms) / 1000);
        if (s < 60) return `${s}s ago`;
        const m = Math.floor(s / 60);
        if (m < 60) return `${m}m ago`;
        const h = Math.floor(m / 60);
        if (h < 24) return `${h}h ago`;
        return `${Math.floor(h / 24)}d ago`;
      };

      const lines: string[] = [];
      if (self?.name) {
        const shortId = self.sessionId ? self.sessionId.slice(0, 6) : "";
        lines.push(`This session: ${self.name}${shortId ? ` [${shortId}]` : ""} (the name other sessions use to message it)`);
      }
      if (others.length > 0) {
        lines.push(`\nOther Claude sessions (${others.length}):`);
        for (const o of others) {
          const nm = o.name ?? "unknown";
          const cwd = o.cwd ?? "";
          const started = o.startedAt ? fmtElapsed(o.startedAt) : "";
          const status = o.status ?? "";
          lines.push(`  [${status}] · ${nm} · ${cwd}${started ? ` · started ${started}` : ""}`);
        }
      } else {
        lines.push("\nNo other Claude sessions running.");
      }

      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: lines.join("\n") },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
          // Without this marker a client cannot tell command output from the
          // assistant's own text, so vscode-acp's compact mode folded it into the
          // running turn's collapsed block instead of showing it beside the command.
          _meta: { commandOutput: true },
        } as any,
      });
      return { handled: true };
    }

    if (name === "clear") {
      const cwd = store.getCwd(sessionId)!;
      store.clearPersistedSession(cwd);
      store.setClaudeSessionId(sessionId, "");
      sessionGoals.delete(sessionId);
      // /clear wipes the conversation — drop the persisted goal too, or a
      // later resume would rehydrate a goal for a conversation that no longer
      // exists. (The other goal-delete sites publish a null snapshot, which
      // clears persistence via publishGoalSnapshot's store branch.)
      store.clearGoal(sessionId);
      sessionTodos.delete(sessionId);
      // /clear drops the whole conversation, so the rehydrated background
      // commands and the "restored session" notice go with it.
      sessionBackgroundBash.delete(sessionId);
      sessionResumedFromReplay.delete(sessionId);
      // Clearing drops the entire conversation, so the context estimate must
      // reset too — otherwise the ring would keep showing the pre-clear size.
      const clearedEstimator = sessionEstimators.get(sessionId);
      if (clearedEstimator) clearedEstimator.reset();
      sessionLastUsage.delete(sessionId);
      midTurnCompactArmed.delete(sessionId);
      compactionBusy.delete(sessionId);
      // The ring is fed ONLY by usage_update frames, and /clear has no
      // continuation turn that would send one — without this frame the ring
      // keeps the pre-clear value from the last usage_update, so the user sees
      // "Conversation cleared" while the ring never drops until the NEXT real
      // prompt. The estimator was just reset, so its estimate IS the fresh
      // session's context (~0). Mirror the manual-/compact emission so the ring
      // shows the cleared state immediately.
      const clearedWindow = getContextWindowForModel(resolveSessionModel(store, sessionId));
      if (clearedWindow > 0) {
        connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: Math.min(clearedEstimator ? clearedEstimator.getEstimatedTokens() : 0, clearedWindow),
            size: clearedWindow,
          } as any,
        }).catch(() => {
          // Best effort — a dropped frame just leaves the ring stale.
        });
      }
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
         content: { type: "text", text: "Conversation cleared. Starting fresh." },
         messageId: nextCommandMessageId(),
         // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
         // Without this marker a client cannot tell command output from the
         // assistant's own text, so vscode-acp's compact mode folded it into the
         // running turn's collapsed block instead of showing it beside the command.
         _meta: { commandOutput: true },
       } as any,
     });
      await publishGoalSnapshot(sessionId, connection);
     return { handled: true };
    }

    if (name === "review-branch") {
      if (!rest) {
        await connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: 'Command "/review-branch" requires branch name.' },
            messageId: nextCommandMessageId(),
            // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
            // Without this marker a client cannot tell command output from the
            // assistant's own text, so vscode-acp's compact mode folded it into the
            // running turn's collapsed block instead of showing it beside the command.
            _meta: { commandOutput: true },
          } as any,
        });
        return { handled: true };
      }
      // Like /goal, return a prompt the caller starts an LLM turn with. The
      // model has Bash tool access, so it gathers the diff itself (mirrors how
      // codex-acp's review delegates diff-gathering to its app-server, which
      // here is just the agent's own tool use).
      return { handled: true, startTurn: buildReviewTurnPrompt(`git diff ${rest}...HEAD`, `changes on this branch relative to \`${rest}\``) };
    }

    if (name === "review-commit") {
      if (!rest) {
        await connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: 'Command "/review-commit" requires commit sha.' },
            messageId: nextCommandMessageId(),
            // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
            // Without this marker a client cannot tell command output from the
            // assistant's own text, so vscode-acp's compact mode folded it into the
            // running turn's collapsed block instead of showing it beside the command.
            _meta: { commandOutput: true },
          } as any,
        });
        return { handled: true };
      }
      return { handled: true, startTurn: buildReviewTurnPrompt(`git show ${rest}`, `commit ${rest}`) };
    }

    if (name === "compact") {
      const compactEffort = resolveEffort(store, sessionId);
      await doCompact(sessionId, connection, runner, store, store.getConfigOverrides(sessionId)["model"] as string | undefined, compactEffort, true);
      return { handled: true };
    }

    if (name === "status") {
      const cwd = store.getCwd(sessionId)!;
      const configOverrides = store.getConfigOverrides(sessionId);
      const currentModel = resolveSessionModel(store, sessionId, configOverrides["model"] as string | undefined);
      const currentMode = store.getMode(sessionId) ?? DEFAULT_MODE;
      const goal = sessionGoals.get(sessionId);
      // Context usage, using the same figures that drive auto-compaction so
      // what /status reports and what actually triggers cannot disagree.
      const contextWindow = getContextWindowForModel(currentModel);
      const threshold = getAutoCompactThreshold(currentModel);
      const usage = sessionLastUsage.get(sessionId);
      const usedTokens = usage ? usage.input_tokens + usage.output_tokens : 0;
      const usedPct = contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0;
      const compactState = isAutoCompactEnabled()
        ? `at ${threshold.toLocaleString()} tokens (${((threshold / contextWindow) * 100).toFixed(1)}% of window)`
        : "disabled";
      // Plain text, not markdown: this is delivered as a transient SNAPSHOT row
      // (_meta.commandOutput) and vscode-acp renders command-output rows via
      // textContent (addCommandOutputRow → addMessageDOM 'system'), which shows
      // markdown source verbatim — the literal "**Model:**" asterisks. Plain
      // "Label: value" lines render cleanly and match the /ps panel's look.
      const lines = [
        `Model: ${currentModel}`,
        `Mode: ${currentMode}`,
        `Directory: ${cwd}`,
        `Session: ${sessionId}`,
        goal ? `Goal: ${goal.paused ? "(paused) " : ""}${goal.text.slice(0, 100)}` : "Goal: none",
        `Context: ${usedTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${usedPct.toFixed(1)}%)`,
        `Max output: ${getMaxOutputTokens().toLocaleString()} tokens`,
        `Auto-compact: ${compactState}`,
      ];
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: lines.join("\n") },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
          // Without this marker a client cannot tell command output from the
          // assistant's own text, so vscode-acp's compact mode folded it into the
          // running turn's collapsed block instead of showing it beside the command.
          _meta: { commandOutput: true },
        } as any,
      });
      return { handled: true };
    }

    if (name === "skills") {
      const { readdirSync, readFileSync, existsSync } = await import("node:fs");
      const { join: joinPath, dirname } = await import("node:path");
      const { homedir } = await import("node:os");

      const cwd = store.getCwd(sessionId)!;
      const skillsMap = new Map<string, { description: string; source: string }>();

      const scanSkillsDir = (skillsDir: string, source: string) => {
        if (!existsSync(skillsDir)) return;
        let entries;
        try {
          entries = readdirSync(skillsDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const skillFile = joinPath(skillsDir, entry.name, "SKILL.md");
          let description = "";
          if (existsSync(skillFile)) {
            try {
              const content = readFileSync(skillFile, "utf-8");
              const descMatch = content.match(/^description:\s*(.+)$/m);
              if (descMatch) {
                description = descMatch[1].trim().replace(/^[\'"]|[\'"]$/g, "");
              } else {
                const headingMatch = content.match(/^#\s+(.+)$/m);
                if (headingMatch) description = headingMatch[1].trim();
              }
            } catch {
              // skip unreadable
            }
          }
          if (!skillsMap.has(entry.name)) {
            skillsMap.set(entry.name, { description, source });
          }
        }
      };

      scanSkillsDir(joinPath(homedir(), ".claude", "skills"), "global");
      scanSkillsDir(joinPath(homedir(), ".agents", "skills"), "global");
      scanSkillsDir(joinPath(cwd, ".agents", "skills"), "project");
      let dir = cwd;
      for (let i = 0; i < 10; i++) {
        const parent = dirname(dir);
        if (parent === dir) break;
        scanSkillsDir(joinPath(parent, ".agents", "skills"), "workspace");
        dir = parent;
      }

      let skillsList: string;
      if (skillsMap.size === 0) {
        skillsList = "No skills configured.\n\nSkills are loaded from:\n- ~/.claude/skills/\n- ~/.agents/skills/\n- <project>/.agents/skills/\n- <workspace>/.agents/skills/";
      } else {
        const lines: string[] = ["Available skills:\n"];
        for (const [sname, info] of skillsMap) {
          const desc = info.description ? `: ${info.description}` : "";
          lines.push(`- /${sname}${desc}`);
        }
        skillsList = lines.join("\n");
      }

      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: skillsList },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
          // Without this marker a client cannot tell command output from the
          // assistant's own text, so vscode-acp's compact mode folded it into the
          // running turn's collapsed block instead of showing it beside the command.
          _meta: { commandOutput: true },
        } as any,
      });
      return { handled: true };
    }

   if (name === "goal") {
     const argument = rest.trim();
     if (!argument) {
       // /goal with no argument — show current goal status (matches Claude Code CLI behavior).
       const g = sessionGoals.get(sessionId);
       // Plain text (not markdown) — this is a transient command-output row that
       // the client renders via textContent, so markdown source would show verbatim.
       const statusText = g
         ? `Goal: ${g.paused ? "(paused) " : ""}${g.text.slice(0, 200)}`
         : "Goal: none";
       await connection.sessionUpdate({
         sessionId,
         update: {
           sessionUpdate: "agent_message_chunk",
           content: { type: "text", text: statusText },
           messageId: nextCommandMessageId(),
           // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
           // Without this marker a client cannot tell command output from the
           // assistant's own text, so vscode-acp's compact mode folded it into the
           // running turn's collapsed block instead of showing it beside the command.
           _meta: { commandOutput: true },
         } as any,
       });
       await publishGoalSnapshot(sessionId, connection);
       return { handled: true };
     }

      const lowerArg = argument.toLowerCase();
      // Claude Code CLI accepts: clear, stop, off, reset, none, cancel
      if (["clear", "stop", "off", "reset", "none", "cancel"].includes(lowerArg)) {
       sessionGoals.delete(sessionId);
       await connection.sessionUpdate({
         sessionId,
         update: {
           sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Goal cleared." },
           messageId: nextCommandMessageId(),
           // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
           // Without this marker a client cannot tell command output from the
           // assistant's own text, so vscode-acp's compact mode folded it into the
           // running turn's collapsed block instead of showing it beside the command.
           _meta: { commandOutput: true },
         } as any,
       });
        await publishGoalSnapshot(sessionId, connection);
       return { handled: true };
      }
      if (lowerArg === "pause") {
        const goal = sessionGoals.get(sessionId);
       if (goal) {
         goal.paused = true;
         goal.pausedAt = Date.now();
         await connection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
             content: { type: "text", text: "Goal paused. Use /goal resume to continue." },
             messageId: nextCommandMessageId(),
             // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
             // Without this marker a client cannot tell command output from the
             // assistant's own text, so vscode-acp's compact mode folded it into the
             // running turn's collapsed block instead of showing it beside the command.
             _meta: { commandOutput: true },
           } as any,
         });
          await publishGoalSnapshot(sessionId, connection);
       } else {
          await connection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "No goal to pause. Set one with /goal <objective>." },
              messageId: nextCommandMessageId(),
              // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
              // Without this marker a client cannot tell command output from the
              // assistant's own text, so vscode-acp's compact mode folded it into the
              // running turn's collapsed block instead of showing it beside the command.
              _meta: { commandOutput: true },
            } as any,
          });
        }
        return { handled: true };
      }
      if (lowerArg === "resume") {
        const goal = sessionGoals.get(sessionId);
       if (goal) {
         goal.paused = false;
         if (goal.pausedAt) {
           // Shift createdAt forward by the paused duration so timeUsedSeconds
           // excludes the pause interval.
           goal.createdAt += Date.now() - goal.pausedAt;
           goal.pausedAt = null;
         }
         await connection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
             content: { type: "text", text: `Goal resumed: ${goal.text.slice(0, 100)}` },
             messageId: nextCommandMessageId(),
             // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
             // Without this marker a client cannot tell command output from the
             // assistant's own text, so vscode-acp's compact mode folded it into the
             // running turn's collapsed block instead of showing it beside the command.
             _meta: { commandOutput: true },
           } as any,
         });
          await publishGoalSnapshot(sessionId, connection);
       } else {
          await connection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "No goal to resume. Set one with /goal <objective>." },
              messageId: nextCommandMessageId(),
              // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
              // Without this marker a client cannot tell command output from the
              // assistant's own text, so vscode-acp's compact mode folded it into the
              // running turn's collapsed block instead of showing it beside the command.
              _meta: { commandOutput: true },
            } as any,
          });
        }
        return { handled: true };
      }

      if (argument.length > 4000) {
        await connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: 'Command "/goal" requires goal text of at most 4000 characters.' },
            messageId: nextCommandMessageId(),
            // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
            // Without this marker a client cannot tell command output from the
            // assistant's own text, so vscode-acp's compact mode folded it into the
            // running turn's collapsed block instead of showing it beside the command.
            _meta: { commandOutput: true },
          } as any,
        });
        return { handled: true };
      }
     sessionGoals.set(sessionId, { text: argument, paused: false, createdAt: Date.now(), pausedAt: null, tokensUsed: 0, timeUsedSeconds: 0 });
     // Fresh goal → reset the evaluator turn budget.
     goalEvalTurns.set(sessionId, 0);
     // Send user_message_chunk so the IDE shows the /goal command as a user
     // message bubble before the agent's "Goal set:" response. Without this,
     // the "Goal set:" text and the LLM's first response appear as two agent
     // messages with no user message separating them, looking concatenated.
     await connection.sessionUpdate({
       sessionId,
       update: {
         sessionUpdate: "user_message_chunk",
         content: { type: "text", text },
       } as any,
     });
     await connection.sessionUpdate({
       sessionId,
       update: {
         sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Goal set: ${argument.slice(0, 200)}` },
         messageId: nextCommandMessageId(),
         // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
         // Without this marker a client cannot tell command output from the
         // assistant's own text, so vscode-acp's compact mode folded it into the
         // running turn's collapsed block instead of showing it beside the command.
         _meta: { commandOutput: true },
       } as any,
     });
      await publishGoalSnapshot(sessionId, connection);
     // Caller should start an LLM turn pursuing the goal. The preamble is
     // applied by frameTurnPrompt (goal-start kind), not baked in here.
     return { handled: true, startTurn: argument, goalStart: true };
    }

    // Unknown slash command. If the CLI reported it at system_init, let it
    // through — the CLI handles it natively. If we HAVE the native set and the
    // name is not in it, surface the mistake instead of leaking "/deploy"-style
    // text to the model as a bare prompt. While the native set is still unknown
    // (no system_init yet), keep the old pass-through behavior.
    const natives = sessionNativeCommands.get(sessionId);
    if (natives && !natives.has(name)) {
      const known = BUILTIN_COMMANDS.map((b) => `/${b.name}`).join(", ");
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Unknown command: /${name}. Built-in commands: ${known}.`,
          },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
          _meta: { commandOutput: true },
        } as any,
      });
      return { handled: true };
    }
    return { handled: false };
  }

  /**
   * Resolve the effort to pass to claude CLI for a session: the stored override
   * if the current model supports it, otherwise the model's default effort.
   * Centralized so /compact, normal turns, steer drains, and auto-compact all
   * agree on the effort for a given model+session (previously /compact via
   * prompt() used getDefaultEffort=high while steer/auto /compact passed
   * undefined for reasoning models).
   */
  function resolveEffort(store: SessionStore, sessionId: string): string | undefined {
    const effortOverride = store.getConfigOverrides(sessionId)["effort"] as string | undefined;
    const effectiveModel = resolveSessionModel(store, sessionId);
    const modelEfforts = getEffortsForModel(effectiveModel);
    if (effortOverride && modelEfforts.includes(effortOverride)) return effortOverride;
    return getDefaultEffort(effectiveModel);
  }

  /**
   * Emit the ACP compaction lifecycle that clients use to render a DEDICATED,
   * transient compaction notice — mirroring codex-acp's `contextCompaction`
   * tool-call pair instead of announcing compaction as assistant text.
   *
   * Why not `agent_message_chunk`: vscode-acp only treats compaction text as a
   * standalone notice when nothing is mid-stream (`currentAssistantText.trim()
   * .length === 0 && text.length < 200`). Auto-compact runs right after a turn
   * in which the assistant just streamed text, so that guard fails and the
   * notice is appended to the previous assistant bubble — concatenated with
   * older output, and never dismissed because it lands in normal history.
   *
   * With `_meta.contextCompaction` the client instead:
   *  - shows "Compacting conversation..." progress while `in_progress`;
   *  - on `completed`, clears the compacted-away history and renders the notice
   *    as a DOM-only `compact-notice` system message that is transient (not
   *    persisted to history, cleared when the next user message arrives);
   *  - on `failed`, hides progress and shows a "Compaction failed" error.
   *
   * The client supplies the notice text itself, so no assistant text is sent.
   */
  async function emitCompactionLifecycle(
    connection: AgentSideConnection,
    sessionId: string,
    toolCallId: string,
    phase: "start" | "completed" | "failed",
    detail?: string,
    stats?: Record<string, unknown>,
  ): Promise<void> {
    // stats (compactTrigger / compactPreTokens / compactPostTokens /
    // compactSummary) ride along in _meta so downstream OTel consumers
    // (vscode-acp) can render the compaction as a graph node with its
    // summary — see otelCompactionStart/End there.
    const meta = { contextCompaction: true, ...(stats ?? {}) };
    const update =
      phase === "start"
        ? {
            sessionUpdate: "tool_call",
            toolCallId,
            kind: "other",
            title: "Context compacting",
            status: "in_progress",
            _meta: meta,
          }
        : {
            sessionUpdate: "tool_call_update",
            toolCallId,
            // On failure the client renders its own error text; the detail is
            // kept in the title so it still shows in the ACP traffic log.
            title:
              phase === "completed"
                ? "Context compacted"
                : `Compaction failed${detail ? `: ${detail}` : ""}`,
            status: phase === "completed" ? "completed" : "failed",
            _meta: meta,
          };
    await connection
      .sessionUpdate({ sessionId, update: update as any })
      .catch(() => {
        // Best effort — a missing notice must not fail the compaction itself.
      });
  }

  async function doCompact(
    sessionId: string,
    connection: AgentSideConnection,
    runner: ClaudeRunner,
    store: SessionStore,
    modelOverride: string | undefined,
    effectiveEffort: string | undefined,
    announce: boolean,
    skipCompleted: boolean = false,
    summaryMaxOutputTokens?: number,
  ): Promise<{ compactionId: string; summary: string } | boolean> {
    const claudeSid = store.getClaudeSessionId(sessionId);
    if (!claudeSid) {
      if (announce) {
        await connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "No conversation to compact yet." },
            messageId: nextCommandMessageId(),
            // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
            // Without this marker a client cannot tell command output from the
            // assistant's own text, so vscode-acp's compact mode folded it into the
            // running turn's collapsed block instead of showing it beside the command.
            _meta: { commandOutput: true },
          } as any,
        });
      }
      return false;
    }
    // Announce compaction through the dedicated lifecycle instead of assistant
    // text, so the client can render a standalone, self-dismissing notice.
    // Emitted for BOTH manual /compact and auto-compact — the client tells them
    // apart by whether it already set `isCompacting` from the user's command.
    const compactionId = `compaction_${++compactionCounter}`;
    compactionBusy.add(sessionId);
    try {
    await emitCompactionLifecycle(connection, sessionId, compactionId, "start");
    // Ask the LLM to produce a concise summary of the conversation. The summary
    // seeds a FRESH session (see startSessionStreaming below), so anything the
    // ongoing work depends on that is NOT in the compacted transcript must be
    // named here — most importantly the current task board, which the model
    // manages with the TaskCreate/TaskUpdate tools. We inject the LIVE board
    // (sessionTodos, maintained from every TaskCreate/TaskUpdate — it survives
    // compaction on purpose, see the note after the success block) so the
    // summary reproduces it exactly (ids + statuses) rather than re-deriving
    // it from prose. Without this the fresh session starts with a board the
    // model has to rebuild from the summary's free-text "pending tasks", and
    // the client's plan bar (wiped by the compaction flush) is never re-pushed.
    const preCompactTodos = sessionTodos.get(sessionId);
    const todoBlock =
      preCompactTodos && preCompactTodos.size > 0
        ? `\n\nCurrent task board (preserve it verbatim in your summary — every task with its status):\n${Array.from(preCompactTodos.entries())
            .map(([_id, t]) => `- [${t.status}] ${t.content}`)
            .join("\n")}`
        : "";
    const compactPrompt =
      "Please provide a concise summary of our conversation so far, including key decisions, context, and any pending tasks. This summary will be used to continue the conversation with reduced context." +
      todoBlock;
      // Mid-turn compact already SIGINT'd this process. Its next stdout result
      // is that interrupt, so reusing it returns an empty summary and the
      // fresh-session call then runs with no events. Drop it and summarize
      // through a new process that --resumes the same session id.
      if (midTurnCompactArmed.has(sessionId) || summaryMaxOutputTokens !== undefined) {
        // Process is dying — any in-flight subagent notification is lost.
        // Clear ghosts before discard so a concurrent/post-compact steer
        // drain cannot defer forever on them.
        clearSessionPendingAgents(
          sessionId,
          "process drop before summarize",
        );
        runner.discardLiveSession(sessionId);
        logger.info(
          `Dropped Claude process before summarizing session ${sessionId}`,
        );
      }
      // The live process was spawned with the normal 32k output cap. A
      // prompt-too-long recovery must spawn the summary under a smaller cap
      // or the CLI rejects it the same way. requestSummary applies that cap
      // only for the summary spawn, then clears it before the fresh session.
      const requestSummary = async (maxOut: number | undefined): Promise<string> => {
        if (maxOut !== undefined) {
          runner.setSpawnEnvOverlay({
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOut),
          });
        }
        try {
          const result = await runner.continueSessionStreaming(
            claudeSid,
            compactPrompt,
            () => {}, // no streaming events for compact
            sessionId,
            modelOverride,
            effectiveEffort,
            store.getMcpServers(sessionId),
          );
          return (result.text ?? "").trim();
        } finally {
          if (maxOut !== undefined) runner.setSpawnEnvOverlay(undefined);
        }
      };
      let summary = await requestSummary(summaryMaxOutputTokens);
      // The CLI preflight answers with the sentence "Prompt is too long"
      // when prompt + max output + the 13k buffer exceed the window. That
      // sentence is not a summary — seeding a fresh session with it is what
      // shows "Previous conversation summary: Prompt is too long".
      if (isPromptTooLongMessage(summary)) {
        const last = sessionLastUsage.get(sessionId);
        const usedTokens = last ? last.input_tokens + last.output_tokens : 0;
        const fitted = summaryOutputCapForOverflow(usedTokens, modelOverride);
        const cap =
          summaryMaxOutputTokens !== undefined && summaryMaxOutputTokens <= fitted
            ? Math.min(summaryMaxOutputTokens, 2048)
            : fitted;
        if (summaryMaxOutputTokens === undefined || cap < summaryMaxOutputTokens) {
          logger.info(
            `Summary prompt is too long for session ${sessionId}; retrying with max output ${cap}`,
          );
          runner.discardLiveSession(sessionId);
          summary = await requestSummary(cap);
        }
      }
      if (!summary || isPromptTooLongMessage(summary)) {
        throw new Error(
          isPromptTooLongMessage(summary)
            ? "Compaction summary was rejected: Prompt is too long"
            : "Compaction summary was empty; the interrupted turn did not produce one",
        );
      }
      // Now clear the old session and start fresh with the summary.
      const cwd = store.getCwd(sessionId)!;
      store.clearPersistedSession(cwd);
      store.setClaudeSessionId(sessionId, "");
      const summarySeed =
        `Previous conversation summary:\n\n${summary}\n\nPlease continue from this context.`;
      let freshPromptTokens = 0;
      const newResult = await runner.startSessionStreaming(
        cwd,
        summarySeed,
        (event) => {
          if (event.type !== "message_delta" || !event.usage || event.isSidechain) return;
          const real =
            (event.usage.input_tokens ?? 0) +
            (event.usage.cache_read_input_tokens ?? 0) +
            (event.usage.cache_creation_input_tokens ?? 0);
          if (real > 0) freshPromptTokens = real;
        },
        sessionId,
        modelOverride,
        effectiveEffort,
      );
      store.setClaudeSessionId(sessionId, newResult.sessionId);
      // Clear usage tracking so auto-compact doesn't immediately re-trigger.
      sessionLastUsage.delete(sessionId);
      // Intentionally NOT clearing sessionTodos here. Compaction summarizes the
      // conversation but does not invalidate the tracked task list — the tasks
      // are still pending/in-progress/completed. Wiping the mirror here (while
      // the upstream CLI's task files survive compaction) left the plan panel
      // empty until the model happened to re-emit TaskCreate, which it usually
      // doesn't. codex and ericli both correctly avoid clearing plan state on
      // compaction; this matches them. The compaction summary already asks the
      // model for "pending tasks", so the surviving entries stay accurate.
      // Reset the context estimator: compaction replaced the entire
      // conversation with a short summary, so the pre-compaction content the
      // estimator accumulated no longer reflects the session's real context.
      // Re-seed with the summary prompt that started the fresh session.
      const estimator = sessionEstimators.get(sessionId);
      if (estimator) {
        estimator.reset();
        estimator.addText(summarySeed);
        if (freshPromptTokens > 0) estimator.setRealTokens(freshPromptTokens);
      }
      // Completion drives the client's history clear + transient notice. The
      // client renders the notice text itself, so nothing is sent as assistant
      // text (which is what previously got concatenated onto the prior reply).
      if (!skipCompleted) {
        await emitCompactionLifecycle(connection, sessionId, compactionId, "completed", undefined, {
          compactSummary: summary,
        });
        // Repaint the client's context ring with the post-compaction estimate.
        // The ring is fed ONLY by usage_update frames, and manual /compact has
        // no continuation turn that would send one — without this frame the
        // ring keeps the pre-compaction value from the last usage_update, so
        // the user sees the "compacted" notice while the ring never drops.
        // The estimator was just reset+reseeded with the summary, so its
        // estimate IS the fresh session's context. Auto-compact re-sends its
        // own frame after the continuation; this one carries the same value
        // and the client debounces, so the duplicate is harmless.
        const postWindow = getContextWindowForModel(resolveSessionModel(store, sessionId, modelOverride));
        if (estimator && postWindow > 0) {
          connection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "usage_update",
              used: Math.min(estimator.getEstimatedTokens(), postWindow),
              size: postWindow,
            } as any,
          }).catch(() => {
            // Best effort — a dropped frame just leaves the ring stale.
          });
        }
      }
      // Re-push the plan snapshot. The client wipes its plan bar when it
      // processes the compaction "completed" lifecycle frame (its history
      // flush), so without this the board the model still tracks — and that we
      // deliberately keep in sessionTodos — vanishes from the IDE until the
      // model happens to call TaskCreate/TaskUpdate again (which it usually
      // doesn't, since the surviving entries are accurate). Passing `out`
      // makes handleTaskTool buffer the snapshot instead of emitting inline;
      // we then emit it on the connection now that "completed" has flushed.
      // Only on the non-deferred path: with skipCompleted the client is still
      // mid-flush, so a plan frame here would race the wipe (the auto-compact
      // continuation re-pushes from the "completed" it defers to).
      if (!skipCompleted) {
        const out: { snapshot?: any } = {};
        handleTaskTool(sessionId, "TaskList", {}, out);
        if (out.snapshot) {
          connection
            .sessionUpdate({ sessionId, update: out.snapshot } as any)
            .catch(() => {
              // Best effort — a dropped re-push just means the bar stays
              // empty until the next task update, not a failure.
            });
          logger.debug(`Re-pushed plan snapshot after compaction for session ${sessionId}`);
        }
      }
      logger.info(`Compaction succeeded for session ${sessionId}`);
      return { compactionId, summary };
    } catch (compactErr) {
      const detail = compactErr instanceof Error ? compactErr.message : String(compactErr);
      logger.error(`Compaction failed for session ${sessionId}: ${detail}`);
      // `failed` makes the client hide the progress indicator and surface an
      // error instead of leaving a stuck "Compacting conversation..." banner.
      await emitCompactionLifecycle(connection, sessionId, compactionId, "failed", detail);
      return false;
    } finally {
      compactionBusy.delete(sessionId);
      midTurnCompactArmed.delete(sessionId);
    }
  }




  /**
   * Interrupt a running turn and re-prompt with the fresh <collaboration_mode>
   * block. Used by the mid-turn plan-mode flip when the USER flips the
   * collaboration picker (setSessionConfigOption, configId "collaboration_mode"):
   * a deliberate mode change mid-turn.
   *
   * (The CLI's native EnterPlanMode/ExitPlanMode tools never fire under headless
   * `claude -p`, so there is no model-initiated flip path to share this with.)
   *
   * Why an interrupt is required at all: the Claude CLI is spawned PER PROMPT
   * (`claude -p --resume <id>`), and the per-turn spawn flags are fixed at spawn
   * time. A turn started in Default mode runs with `--permission-mode
   * acceptEdits` + `--dangerously-skip-permissions` (ACP needs the latter to
   * auto-approve). `--dangerously-skip-permissions` OVERRIDES `--permission-mode
   * plan` at the CLI layer — verified empirically: a plan-mode spawn WITHOUT it
   * hard-blocks writes (Write tool → permission_denials), but the SAME spawn WITH
   * it lets the write through. So merely flipping the runner's permission mode on
   * a running turn does nothing to the already-spawned process: the model keeps
   * full edit/Bash access for the rest of the turn. The only way to enforce
   * read-only (or default) mid-turn is to SIGINT the running CLI and re-spawn it
   * with the new mode's flags, carrying the fresh <collaboration_mode> block.
   *
   * @param planActive the mode the re-prompted turn should run in.
   * @param repromptModel the model override to reuse (so the flip doesn't change model).
   * @param repromptEffort the effort to reuse (so the flip doesn't change effort).
   */
  const interruptForPlanMode = (
    sessionId: string,
    planActive: boolean,
    repromptModel: string | undefined,
    repromptEffort: string | undefined,
  ): Promise<unknown> => {
    const repromptText = buildMidTurnModeChangeNotice(planActive);
    // Capture the generation of the prompt this SIGINT is about to kill BEFORE
    // cancelling, so its prompt() can be held across the re-prompt (see
    // modeFlipHolds) instead of resolving early.
    const victimGen = inFlightGen.get(sessionId);
    // SIGINT the running Claude subprocess (keeps the session id valid).
    // The current executePrompt settles with stopReason:"cancelled"; the
    // re-prompt chains after it on the per-session lock.
    runner.cancel(sessionId);
    // Chain the re-prompt on the lock: it runs once the cancelled turn
    // settles. .then(onFulfilled, onRejected) means we start the re-prompt
    // regardless of how the cancelled turn resolved — a cancelled turn that
    // threw (rare) must not block the mode switch.
    const prevLock = sessionPromptLocks.get(sessionId) ?? Promise.resolve();
    // A fresh generation so the cancel-latch scoping tracks this re-prompt
    // (a later queued prompt is not cancelled by the stale latch; runner.cancel
    // does not latch cancelledSessions, so the reprompt is not treated as a
    // cancelled-before-start prompt).
    const repromptGen = (promptGenCounter.get(sessionId) ?? 0) + 1;
    promptGenCounter.set(sessionId, repromptGen);
    const repromptLock = prevLock.then(
      () => executePrompt(sessionId, repromptText, repromptModel, repromptEffort, [], repromptGen),
      () => executePrompt(sessionId, repromptText, repromptModel, repromptEffort, [], repromptGen),
    );
    // Keep the lock chain alive for any further prompts queued behind.
    sessionPromptLocks.set(sessionId, repromptLock.catch(() => {}));
    // Hold the victim prompt() on the re-prompt's outcome (see modeFlipHolds).
    // The victim settles as soon as the SIGINT lands, but the client must not
    // see promptEnd until the re-prompted turn finishes — otherwise the button
    // flips to Send while the new turn is still streaming.
    if (victimGen !== undefined) {
      const held: Promise<PromptResponse> = repromptLock.catch(
        (): PromptResponse => ({ stopReason: "end_turn" }),
      );
      modeFlipHolds.set(sessionId, { victimGen, result: held });
      // If nobody claims the hold (the victim was an internal turn whose
      // prompt() had already returned — e.g. a goal-eval continuation), drop
      // it once the re-prompt settles so it cannot linger.
      void held.finally(() => {
        const h = modeFlipHolds.get(sessionId);
        if (h && h.result === held) modeFlipHolds.delete(sessionId);
      });
    }
    return repromptLock;
  };

  /**
   * The full prompt-turn body (slash dispatch, LLM turn, steer drain,
   * auto-compact, usage/plan/goal bookkeeping). Hoisted to closure scope so
   * BOTH prompt() (the normal ACP entry point) AND setSessionConfigOption()
   * (the plan→exit interrupt, which cancels the running turn and re-prompts
   * with the fresh <collaboration_mode> block) can chain a turn on the
   * per-session lock.
   */
  // A previous turn armed a mid-turn compact and then returned cancelled
  // before doCompact ran. Drop the SIGINT'd CLI so this prompt does not
  // write into it. doCompact itself discards when it still owns the flag.
  const releaseArmedMidTurnCompact = (sessionId: string): void => {
    if (!midTurnCompactArmed.has(sessionId)) return;
    clearSessionPendingAgents(
      sessionId,
      "release armed mid-turn compact",
    );
    runner.discardLiveSession(sessionId);
    midTurnCompactArmed.delete(sessionId);
  };

  const executePrompt = async (sessionId: string, bodyText: string, modelOverride: string | undefined, effectiveEffort: string | undefined, promptImages: import("./claude-runner.js").StdinContentBlock[] = [], promptGen: number = 0, turnPropagation: Record<string, string> = {}): Promise<PromptResponse> => {
    // Applied for the whole turn and cleared in the finally at the end of this
    // body. Keyed by session inside the runner, so concurrent sessions do not
    // pick up each other's traceparent.
    runner.setTurnPropagation(sessionId, turnPropagation);
    // Scheduled when this turn ends with subagents still pending. Run from the
    // post-turn chain AFTER session/prompt returns — awaiting it here is what
    // kept Zed on Generating for the whole follow-up, so Send Now's cancel
    // waited on a turn the model had already finished and the queued text
    // never became a prompt.
    let deferredAutoFollowUp: ((capturedEpoch: number) => Promise<void>) | null = null;
    // Mark this session as having a prompt in flight for the entire executePrompt
    // body (LLM turn + steer drain + auto-compact + return). Cleared when the
    // lock chain settles (below). See sessionPromptInFlight.
    sessionPromptInFlight.add(sessionId);
    releaseArmedMidTurnCompact(sessionId);
    // Record which generation is now the in-flight one, so a concurrent cancel()
    // targets precisely this prompt (not a later queued one).
    inFlightGen.set(sessionId, promptGen);
    // If THIS prompt was cancelled while waiting in the serialization queue
    // behind a prior turn, don't start a new turn — drain-and-return.
    //
    // The latch is generation-scoped: cancel() records the generation of the
    // prompt that was in flight at cancel time (cancelledGen). Only a prompt
    // whose OWN generation matches that recorded cancel is treated as
    // cancelled-before-start. A fresh prompt queued behind a cancelled turn has
    // a LATER generation, so it is NOT hit by the stale latch — this is the
    // fix for "stop mid-stream, then the queued 'Send Now' message vanishes
    // instead of running as its own turn."
    if (isCancelledForGen(sessionId, promptGen)) {
      cancelledSessions.delete(sessionId);
      cancelledGen.delete(sessionId);
      logger.info(`Queued prompt (gen ${promptGen}) cancelled before start for session ${sessionId}`);
      return { stopReason: "cancelled" };
    }
    // ── Slash command handling ──────────────────────────────────
    // Intercept built-in commands (/ps, /goal, /skills, /status, /clear,
    // /compact) before starting an LLM turn. Shared dispatch logic lives in
    // dispatchSlashCommand() so prompt() and the steer-drain loop behave
    // identically. Read-only commands and /clear|/compact|/goal clear|pause
    // |resume are fully serviced and return immediately. /goal <objective>
    // returns startTurn (the bare objective) + goalStart to start an LLM turn
    // with, framed by frameTurnPrompt.
    const dispatchResult = await dispatchSlashCommand(sessionId, connection, runner, store, bodyText);
    // When /goal sets a new objective, this holds the prompt to send to the
    // LLM to start working on it immediately.
    const startTurn = dispatchResult.startTurn ?? null;
    const goalStart = dispatchResult.goalStart === true;
    // A fully-serviced command (read-only, /clear, /compact, /goal subcmds)
    // needs no main LLM turn — but we still drain any steers queued during it
    // (e.g. steers queued while /compact was summarizing) and run the
    // auto-compact check, so we skip the main turn rather than returning early.
    const skipMainTurn = dispatchResult.handled && !startTurn;
    const command = dispatchResult.handled ? parseSlashCommand(bodyText) : null;

    // If there's an active (non-paused) goal, prepend it to the prompt.
   // A command's startTurn starts the LLM turn directly: /goal's objective
   // gets the goal-start preamble via frameTurnPrompt (goalStart flag), while
   // other startTurns (e.g. /review's built prompt) are sent as-is. For
   // subsequent prompts, prepend the active goal as context.
   const activeGoal = sessionGoals.get(sessionId);
   let effectivePrompt: string;
   if (startTurn) {
     effectivePrompt = frameTurnPrompt(sessionId, startTurn, goalStart ? "goal-start" : "plain");
   } else if (activeGoal && !activeGoal.paused && !command) {
     effectivePrompt = frameTurnPrompt(sessionId, bodyText, "goal-context");
   } else {
     effectivePrompt = bodyText;
   }

    // Inject collaboration mode (plan mode) instructions
    const collabMode = sessionCollaborationModes.get(sessionId) ?? DEFAULT_COLLABORATION_MODE;
    if (collabMode === PLAN_COLLABORATION_MODE) {
      effectivePrompt = `<collaboration_mode># Collaboration Mode: Plan\n\nYou are now in Plan mode. Any previous instructions for other modes (e.g. Default mode) are no longer active.\n\nYour active mode changes only when new developer instructions with a different \`<collaboration_mode>...</collaboration_mode>\` change it; user requests or tool descriptions do not change mode by themselves.\n\nIn Plan mode, you MUST NOT make any changes to the codebase. Instead, analyze the request, investigate the codebase, and produce a detailed plan. Do not execute commands that modify files. Read-only investigation (searching, reading files, running read-only commands) is allowed.\n</collaboration_mode>\n\n${effectivePrompt}`;
    } else {
      // Default mode. The Claude CLI does NOT expose EnterPlanMode/ExitPlanMode
      // in headless -p mode (verified 2026-09-23: tools are interactive-only),
      // so the model cannot self-enter Plan mode. Plan mode is entered by the
      // user flipping the Collaboration Mode picker in the webview, which
      // triggers applyModeChange → --permission-mode plan on the next spawn.
      effectivePrompt = `<collaboration_mode># Collaboration Mode: Default\n\nYou are in Default mode: you may read and edit the codebase and execute commands.\n\nWhen a task requires exploration, architectural decisions, or multi-file changes — i.e. it is complex enough that planning first would avoid rework — present a plan and ask the user to switch to Plan mode via the Collaboration Mode picker before making changes. For simple, well-scoped tasks, proceed directly without planning.\n</collaboration_mode>\n\n${effectivePrompt}`;
    }

    const claudeSessionId = store.getClaudeSessionId(sessionId);
    const cwd = store.getCwd(sessionId)!;
   // Tool-call ids must be unique for the whole SESSION: clients resolve tool
   // elements by id, so a per-turn counter made a new turn adopt the previous
   // turn's rows. Kept on the store; the local reset below is gone too, since a
   // steer drain used to restart numbering mid-turn.
   const nextToolCallId = () => `call_${store.nextToolCallSeq(sessionId)}`;
   // Monotonic counter for ACP `messageId` on agent_message_chunk. The ACP
   // spec (ContentChunk.messageId) groups chunks into one logical message:
   // "All chunks belonging to the same message share the same messageId. A
   // change in messageId indicates a new message has started." Without it,
   // vscode-acp cannot tell that text emitted before and after a tool call
   // belong to the SAME assistant message, so it renders them as separate
   // bubbles (text→tool→text = 2 bubbles). We rotate the id at each
   // `assistant` event (one per LLM API call) so all text_delta chunks in
   // one API call share it; the next API call (after a tool result) gets a
   // new id → correctly starts a new bubble.
   let messageCounter = 0;
   let currentMessageId: string | null = null;

    // Background Bash commands that FINISHED during this turn (their completion
    // tool_result / <task-notification> arrived mid-turn). The post-turn flush
    // reads this to inject a synthetic user message with the final output so
    // the model learns the command finished — see sessionBackgroundBash.
    const backgroundBashCompletedForTurn = new Map<string, Array<{ command: string; output: string; via: string }>>();
    // Background Bash commands still UNRESOLVED at end_turn (their completion
    // did not surface this turn — the classic premature-end_turn case). The
    // post-turn flush injects a status-only synthetic message so the model is
    // not left believing they are still running.
    const backgroundBashPendingForTurn = new Map<string, string[]>();

    // Real-time context estimator — tracks conversation content to estimate
    // context size during the turn (before the result event arrives).
    // REUSE the session-persistent estimator across turns: a fresh estimator
    // each turn would reset to ~overhead-only and the usage ring would DROP
    // at the start of every new turn (then climb again as content streams),
    // making the context usage visibly flip down→up non-monotonically. By
    // persisting accumulated content across turns, the estimate stays
    // monotonic-growing (as a real context window does). Only /clear,
    // /compact, and auto-compact reset it (see dispatchSlashCommand /
    // doCompact).
    const existing = sessionEstimators.get(sessionId);
    const ctxEstimator = existing ?? new TurnContextEstimator();
    sessionEstimators.set(sessionId, ctxEstimator);
    // Accumulate the user's prompt text (it's part of the conversation).
    ctxEstimator.addText(effectivePrompt);
    // Account for any inline images attached to this prompt — their payload
    // is sent to the CLI alongside `effectivePrompt` (see `turnContent` below)
    // but was previously invisible to the pre-turn compaction guard. On a
    // multi-image prompt that under-count let the request reach the backend
    // oversized and the ring then landed at 100% on the first API response.
    ctxEstimator.addImages(promptImages);

    // Get model and effort overrides from session config (set via pickers)
    const configOverrides = store.getConfigOverrides(sessionId);
    const runModel = configOverrides["model"] as string | undefined;
    // Only pass effort if the selected model actually supports it; otherwise
    // fall back to the model's default effort. Using resolveEffort() keeps
    // the actually-sent effort consistent with what the picker shows and
    // what /compact, steer drains, and auto-compact use (previously normal
    // turns fell back to undefined for reasoning models, while /compact via
    // prompt() used the default "high").
    const runModelResolved = resolveSessionModel(store, sessionId, runModel);
    const runEffort = resolveEffort(store, sessionId);
    applyEndpointEnvToRunner(runner, store, sessionId, runModel);

    logger.info(`Prompt for session ${sessionId}: ${bodyText.length} chars`);
    logger.debug(
      `Prompt content: ${bodyText.slice(0, 100)}${bodyText.length > 100 ? "..." : ""}`
    );

    const permissionPromises: Promise<void>[] = [];

   let lastUsage: { input_tokens?: number; output_tokens?: number } | null = null;
   // Track turn start time for goal budget accounting.
   const _turnStartTime = Date.now();
   // Output tokens of the most recent non-sidechain API call. The result
    // event's output_tokens is summed over every call in the turn, which
    // over-states how much the conversation actually grew.
    let lastRealOutputTokens = 0;
    // Track whether Claude CLI's final result was an error (e.g.
    // error_max_turns) so we can surface it to the user instead of
    // returning a silent end_turn. Mirrors codex-acp, which maps upstream
    // turn failures to a visible error rather than an empty success.
    let turnErrored = false;
    let turnStopReason: string | undefined;
    // Text of an isError result (the CLI's "Prompt is too long" sentence).
    let turnErrorText: string | undefined;
    // Highest real prompt/output seen this turn. A later synthetic error
    // message reports 0 tokens and must not wipe these.
    let peakPromptTokens = 0;
    let peakOutputTokens = 0;
    // True when this turn forwards a native Claude CLI `local` slash command
    // (/usage, /heapdump, /context, /insights, /recap) that the CLI services
    // itself without an LLM turn. The CLI's output arrives as the `result`
    // field of the single `result` event (stop_reason null); when this flag
    // is set we surface that text as a commandOutput row so it is not
    // silently dropped. See isCliLocalCommandPrompt / CLI_LOCAL_COMMAND_NAMES.
    const isCliLocalTurn = isCliLocalCommandPrompt(bodyText);
    // A new user prompt means any subagents still marked in_progress from a
    // prior turn are stale — their <task-notification> either already arrived
    // (and was consumed) or will never come (CLI process restarted, session
    // resumed). Clearing here prevents the post-turn flush from firing a false
    // auto-follow-up for subagents that are no longer running.
    sessionPendingAgents.delete(sessionId);
    autoFollowUpCount.delete(sessionId);
    emptyTurnRetries.delete(sessionId);
    // Claude CLI emits per-token text deltas only when launched with
    // --include-partial-messages (claude-runner passes it), and wraps them in
    // a `stream_event` envelope that claude-runner unwraps. It ALSO emits the
    // completed `assistant` message block re-stating the FULL text. Emitting
    // both would duplicate the reply, so the final block is dropped for the
    // UI when deltas already delivered it (context estimation still counts
    // the final block — see below). Before the flag was passed there were no
    // deltas at all, so the whole reply arrived as one chunk and the client
    // painted a bubble it immediately superseded: the empty bubble that
    // flashed and vanished at every text→tool boundary.
    let streamedTextThisMessage = false;
    // Did THIS turn deliver any assistant text to the UI at all? A turn that
    // ends on tool calls with no streamed text carries its summary only in the
    // result event's text — the CLI prints it, but the adapter used to drop it,
    // so the panel showed tool calls + end_turn and the summary appeared only
    // after Reload Window (session/load replay renders it from the transcript).
    // The result handler surfaces that text when this flag stayed false.
    let turnStreamedText = false;
    // Did THIS turn emit any non-sidechain tool call? A turn that produced
    // only a tool call is not degenerate even if it streamed no text and
    // reported zero tokens — the tool call IS the progress. Used by the
    // empty-turn guard to avoid retrying a tool-only turn.
    let turnHadToolCall = false;
    // Captured at the result branch (before the per-turn reset) so the
    // empty-turn guard can evaluate the fingerprint using the values from
    // the turn that just ended, not the (already-reset) state of the next
    // turn.
    let lastTurnStreamedText = false;
    let lastTurnHadToolCall = false;
    // Headless `claude -p` does not present ExitPlanMode's approval dialog, and
    // plan mode disallows the tool, so proxy models write the call as
    // `<tool_call><function=ExitPlanMode><parameter=plan>…`. Pull it out of the
    // text stream and approve it through the same plan→default path as the
    // collaboration picker.
    const planModeXml = new PlanModeToolXmlFilter();
    let exitPlanRequested = false;
    const emitAssistantText = (text: string) => {
      if (!text) return;
      turnStreamedText = true;
      connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
          messageId: currentMessageId ?? undefined,
        },
      });
    };
    const presentExitPlanMode = (plan: string | undefined) => {
      const planText = (plan ?? "").trim();
      if (planText) emitAssistantText(planText);
      // A second copy in the same turn (streamed deltas plus the final block,
      // or the model retrying the call) must not open another approval.
      if (exitPlanRequested) return;
      exitPlanRequested = true;
      turnStreamedText = true;
      turnHadToolCall = true;
      const inPlan =
        (sessionCollaborationModes.get(sessionId) ?? DEFAULT_COLLABORATION_MODE) ===
        PLAN_COLLABORATION_MODE;
      if (!inPlan) {
        logger.info(`ExitPlanMode ignored for session ${sessionId}: not in plan mode`);
        return;
      }
      const toolCallId = nextToolCallId();
      const rawInput = { plan: planText };
      connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Exit plan mode",
          kind: "switch_mode",
          status: "pending",
          rawInput,
        },
      });
      const permPromise = Promise.resolve()
        .then(() =>
          connection.requestPermission({
            sessionId,
            toolCall: {
              toolCallId,
              title: "Exit plan mode",
              kind: "switch_mode",
              status: "pending",
              rawInput,
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Approve and implement" },
              { optionId: "reject_once", kind: "reject_once", name: "Keep planning" },
            ],
          }),
        )
        .then(async (response) => {
          const outcome = response.outcome as { outcome?: string; type?: string; optionId?: string };
          const isSelected = outcome.outcome === "selected" || outcome.type === "selected";
          const approved =
            isSelected && (outcome.optionId === "allow_once" || outcome.optionId === "allow_always");
          connection
            .sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: approved ? "completed" : "failed",
              },
            })
            .catch(() => {});
          if (!approved) {
            logger.info(`ExitPlanMode rejected for session ${sessionId}`);
            return;
          }
          const previousCollab = sessionCollaborationModes.get(sessionId);
          const stored = store.getMode(sessionId) ?? DEFAULT_MODE;
          const targetMode = stored === "read-only" ? DEFAULT_MODE : stored;
          await applyModeChange(sessionId, connection, store, runner, targetMode);
          const inFlight =
            runner.isRunning(sessionId) || sessionPromptInFlight.has(sessionId);
          if (
            shouldAnnounceModeChange(previousCollab, DEFAULT_COLLABORATION_MODE) &&
            inFlight &&
            !cancelledSessions.has(sessionId)
          ) {
            if (!steerQueues.has(sessionId)) steerQueues.set(sessionId, []);
            const queue = steerQueues.get(sessionId)!;
            for (let i = queue.length - 1; i >= 0; i -= 1) {
              if (queue[i].text.startsWith("<collaboration_mode>")) queue.splice(i, 1);
            }
            queue.push({ text: buildMidTurnModeChangeNotice(false), images: [] });
            logger.info(
              `ExitPlanMode approved for session ${sessionId}; queued implementation turn`,
            );
          }
        })
        .catch((err) => {
          logger.error(
            `ExitPlanMode permission failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          connection
            .sessionUpdate({
              sessionId,
              update: { sessionUpdate: "tool_call_update", toolCallId, status: "failed" },
            })
            .catch(() => {});
        });
      permissionPromises.push(permPromise);
    };
    const deliverPlanModeText = (parts: { text: string; calls: PlanModeToolCall[] }) => {
      emitAssistantText(parts.text);
      for (const call of parts.calls) {
        if (call.name === "ExitPlanMode") {
          presentExitPlanMode(call.plan);
        } else {
          // EnterPlanMode is picker-driven under headless -p. Drop the leaked
          // tags so they are not painted as the assistant reply.
          logger.info(`Dropped leaked ${call.name} text for session ${sessionId}`);
          turnStreamedText = true;
        }
      }
    };
    const onEvent = (event: StreamEvent) => {
      // Handle system/init — extract native Claude CLI slash commands and
      // surface them to vscode-acp via available_commands_update.
      if (event.type === "system_init" && event.slashCommands && event.slashCommands.length > 0) {
        // Remember the CLI's own command set for the unknown-command surface
        // (dispatchSlashCommand). Full list, unfiltered: the pass-through test
        // asks "does the CLI know this name", and skills/agents are invocable
        // as /<name> at the CLI layer even if they are not ACP commands.
        sessionNativeCommands.set(sessionId, new Set(event.slashCommands));
        // The CLI's slash_commands list is the UNION of its builtins, skills,
        // and agents (plus plugin commands). Two of those categories are not
        // "commands" in the ACP sense, so exclude them before merging:
        //   - skills: invocable as /<name> but they're skill invocations, not
        //     session commands; showing them as "Claude Code: /<skill>" is
        //     misleading and they're already surfaced by /skills.
        //   - agents: subagent types (Explore, Plan, ...) — you never type
        //     /Explore as a slash command; the CLI lists them for the Task
        //     tool. Listing them here made the picker full of bogus entries.
        const skillSet = new Set(event.skillNames ?? []);
        const agentSet = new Set(event.agentNames ?? []);
        const builtinNames = new Set(BUILTIN_COMMANDS.map((b) => b.name));
        // Native command name → is it read-only/turn-safe? A native is
        // turn-safe ONLY if it's in the static read-only allowlist. We do NOT
        // trust the CLI's terminal_slash_commands (doctor/color/reload-plugins)
        // as a turnSafe signal: that list means "the CLI handles it in the
        // terminal layer", which is true for cosmetic or state-mutating
        // commands (color = terminal theme, reload-plugins = re-read config)
        // that are not read-only introspection useful to fire mid-turn.
        // Everything not in the allowlist is left unsafe so vscode-acp queues
        // it behind the running turn.
        const nativeCommands = event.slashCommands
          .filter((name) => !builtinNames.has(name) && !skillSet.has(name) && !agentSet.has(name))
          .map((name) => {
            const turnSafe = NATIVE_TURN_SAFE_COMMANDS.has(name);
            return {
              name,
              description: `Claude Code: /${name}`,
              input: null,
              ...(turnSafe ? { _meta: { turnSafe: true } } : {}),
            };
          });
        const allCommands = [...BUILTIN_COMMANDS, ...nativeCommands];
        connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: allCommands,
          } as any,
       }).catch(() => {
         // Best effort
       });
     }
    // Handle assistant event — marks an API call boundary. Each assistant
    // message in Claude CLI's stream-json output = one LLM API call.
    // Send a real-time usage_update so the context ring shows during the turn.
    if (event.type === "assistant") {
      ctxEstimator.markApiCall();
      // Rotate the messageId at each API call boundary so all text_delta
      // chunks in THIS call share one id (→ one bubble in the client), and
      // the next call (after a tool result) starts a fresh id (→ new bubble).
      currentMessageId = `msg_${++messageCounter}`;
      // Secondary source. Through the CCR/proxy path the completed assistant
      // message reports input_tokens: 0, so this usually contributes nothing;
      // setRealTokens ignores non-positive values. `message_delta` below is
      // the reliable source.
      if (event.usage && !event.isSidechain) {
        const real =
          (event.usage.input_tokens ?? 0) +
          (event.usage.cache_read_input_tokens ?? 0) +
          (event.usage.cache_creation_input_tokens ?? 0);
        // A synthetic error ("Prompt is too long") reports 0/0. Adopting that
        // output would wipe the real call's output and the ring would drop
        // back to the input-only figure. setRealTokens already ignores a
        // non-positive prompt.
        if (real > 0) {
          ctxEstimator.setRealTokens(real);
          lastRealOutputTokens = event.usage.output_tokens ?? 0;
          peakPromptTokens = real;
          if (typeof event.usage.output_tokens === "number") {
            peakOutputTokens = event.usage.output_tokens;
          }
        }
      }
      sendEstimatedUsage(
        ctxEstimator,
        connection,
        sessionId,
        runModelResolved,
        ctxEstimator.hasRealTokens() ? lastRealOutputTokens : 0,
        event.usage
          ? {
              input: event.usage.input_tokens,
              output: event.usage.output_tokens,
              cacheRead: event.usage.cache_read_input_tokens,
              cacheCreation: event.usage.cache_creation_input_tokens,
            }
          : undefined,
      );
      // NOTE: do NOT reset streamedTextThisMessage here. The `assistant`        // event fires at the START of the final assistant block (after the
      // per-token content_block_delta stream for the same message already
      // arrived). Resetting here would wipe the flag right before the
      // final-block text_delta below checks it. The flag is consumed and
      // cleared by the final-block text_delta itself.
    }
    // Handle message_delta — the authoritative per-call context size.
    //
    // This is the figure Claude Code and the Anthropic SDK use for their own
    // context accounting: the exact prompt token count the provider charged
    // for the API call that just completed. Adopting it verbatim is why the
    // usage ring no longer needs an estimate. Subagent calls (non-null
    // parent_tool_use_id on the stream envelope) measure a different
    // conversation and must not be attributed here.
    if (event.type === "message_delta" && event.usage && !event.isSidechain) {
      const realPrompt =
        (event.usage.input_tokens ?? 0) +
        (event.usage.cache_read_input_tokens ?? 0) +
        (event.usage.cache_creation_input_tokens ?? 0);
      if (realPrompt > 0) {
        ctxEstimator.setRealTokens(realPrompt);
        lastRealOutputTokens = event.usage.output_tokens ?? lastRealOutputTokens;
        peakPromptTokens = realPrompt;
        if (typeof event.usage.output_tokens === "number") {
          peakOutputTokens = event.usage.output_tokens;
        }
        sendEstimatedUsage(
          ctxEstimator,
          connection,
          sessionId,
          runModelResolved,
          lastRealOutputTokens,
          {
            input: event.usage.input_tokens,
            output: event.usage.output_tokens,
            cacheRead: event.usage.cache_read_input_tokens,
            cacheCreation: event.usage.cache_creation_input_tokens,
          },
        );
        // Auto-compact used to wait until the turn returned. A long tool loop
        // can sit past the threshold for the whole turn. Interrupt this CLI
        // (not a user cancel: cancelledSessions stays clear) so the post-turn
        // check compacts and continues the same prompt. runner.cancel resolves
        // the turn; it does not latch a user cancel.
        // Compare prompt + this call's output. The output is what the next
        // request will carry; the prompt alone can sit at 80% while the
        // reply has already filled the window.
        if (
          !compactionBusy.has(sessionId) &&
          !midTurnCompactArmed.has(sessionId) &&
          !isCancelledForGen(sessionId, promptGen) &&
          isAutoCompactEnabled()
        ) {
          const threshold = getAutoCompactThreshold(runModelResolved);
          const occupied = realPrompt + lastRealOutputTokens;
          if (occupied >= threshold) {
            midTurnCompactArmed.add(sessionId);
            sessionLastUsage.set(sessionId, {
              input_tokens: realPrompt,
              output_tokens: lastRealOutputTokens,
            });
            // SIGINT kills the process; orphaned subagents will never notify.
            // Clear now so the post-turn flush does not auto-follow-up into a
            // dying process, and so drainSteerQueue does not defer forever.
            clearSessionPendingAgents(
              sessionId,
              "mid-turn auto-compact",
            );
            const contextWindow = getContextWindowForModel(runModelResolved);
            logger.info(
              `Mid-turn auto-compact for session ${sessionId}: ${occupied} >= ${threshold} ` +
                `(${contextWindow > 0 ? ((occupied / contextWindow) * 100).toFixed(1) : "?"}% of ${contextWindow})`,
            );
            runner.cancel(sessionId);
          }
        }
      }
    }
    // Handle user event (tool results / injected text) — accumulate for
    // context estimation.
    if (event.type === "user" && event.text) {
      ctxEstimator.addText(event.text);
    }
    // Subagent completion detection via <task-notification>.
    // Claude Code delivers a finished subagent's result as a `user` text
    // message containing a <task-notification> block — NOT as a tool_result
    // reusing the tool_use_id (the only tool_result for a subagent is the
    // immediate launch ack "Async agent launched successfully..."). The
    // notification carries a task-id (distinct from the tool_use_id) and a
    // <summary> naming the agent by its description, e.g.:
    //   Agent "Trace interrupt message wiring" completed
    //   background agent "Trace interrupt message wiring" ... [stopped]
    // So we link spawn→completion by DESCRIPTION: if a pending subagent's
    // description appears inside a <task-notification> in this user message,
    // flip its tool_call to "completed" and drop it from the pending map.
    // The post-turn flush then only catches subagents whose notification
    // never arrived before end_turn (the premature-end_turn case).
    if (event.type === "user" && event.text) {
      const text = event.text;
      const notifIdx = text.indexOf("<task-notification>");
      if (notifIdx >= 0) {
        const notif = text.slice(notifIdx);
        const pending = sessionPendingAgents.get(sessionId);
        if (pending && pending.size > 0) {
          // A single user message can carry multiple <task-notification>
          // blocks (several subagents finishing at once). Match each pending
          // subagent whose description the notification text references.
          for (const [tuId, info] of pending) {
            if (info.description && notif.includes(info.description)) {
              pending.delete(tuId);
              connection
                .sessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: info.acpCallId,
                    status: "completed",
                  } as any,
                })
                .catch(() => {});
              // Report what the subagent actually FOUND, not just that it
              // stopped.
              //
              // This notification is the only place its result exists on this
              // side: Claude Code delivers a finished subagent as this user
              // message, its content never enters the main conversation's
              // prompt, and the client's own memory capture records tool_call
              // titles plus the main assistant text — never tool results. So
              // without this the work is unrecoverable the moment the turn
              // ends, and could never become memory or a skill.
              //
              // Fire-and-forget: a client that does not implement the method,
              // or does not want the data, must not disturb a subagent that has
              // already finished.
              const findings = extractTaskNotificationSummary(notif, info.description);
              if (findings) {
                connection
                  .extNotification(SUBAGENT_FINDINGS_METHOD, {
                    sessionId,
                    id: tuId,
                    type: "subagent",
                    label: info.description,
                    task: info.description,
                    status: findings.stopped ? "stopped" : "completed",
                    summary: findings.summary,
                  })
                  .catch(() => {});
              }
              logger.info(
                `Subagent "${info.description}" (${tuId}) completion ` +
                  `notified via <task-notification>; marked completed.`,
              );
            }
          }
          if (pending.size === 0) {
            sessionPendingAgents.delete(sessionId);
          }
        }
      }
    }
    // A subagent's tool results live only in the subagent's own stream —
    // the main conversation sees the launch ack ("Async agent launched
    // successfully…") and the eventual <task-notification>, never a
    // tool_result carrying the subagent's child tool_use_ids. If any
    // tool_progress heartbeat ever mapped a sidechain id into the parent's
    // pending-tools map, it could never flip to completed here; drop such
    // stale entries so they don't sit in_progress until the post-turn flush.
    if (
      event.type === "user" &&
      event.isSidechain &&
      event.toolResultIds?.length
    ) {
      const staleTools = sessionPendingTools.get(sessionId);
      if (staleTools && staleTools.size > 0) {
        for (const tuId of event.toolResultIds) {
          staleTools.delete(tuId);
        }
        if (staleTools.size === 0) {
          sessionPendingTools.delete(sessionId);
        }
      }
    }
    // Non-subagent tools: flip any in_progress tool whose Claude tool_use_id
    // is resolved by this user message's tool_results to "completed". The
    // runner emits toolResultIds on the user event (claude-runner.ts). This
    // is what surfaces the running → completed transition for Bash/Read/Edit.
    if (event.type === "user" && event.toolResultIds?.length) {
      const pendingTools = sessionPendingTools.get(sessionId);
      if (pendingTools && pendingTools.size > 0) {
        for (const tuId of event.toolResultIds) {
          const acpCallId = pendingTools.get(tuId);
          if (acpCallId) {
            pendingTools.delete(tuId);
            connection
              .sessionUpdate({
                sessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: acpCallId,
                  status: "completed",
                  // Observability: carry the tool-result text (truncated) so
                  // ACP clients (vscode-acp → Langfuse Output panel) can show
                  // what the tool returned. Single-result events only — when
                  // several results share one event the text cannot be split
                  // per tool_use_id, so those stay as before.
                  ...(event.toolResultIds.length === 1 && event.text
                    ? {
                        content: [
                          { type: "content", content: { type: "text", text: event.text.slice(0, 4096) } },
                        ],
                      }
                    : {}),
                } as any,
              })
              .catch(() => {});
          }
        }
        if (pendingTools.size === 0) {
          sessionPendingTools.delete(sessionId);
        }
      }
      // Detect a background Bash command that just FINISHED (a completion
      // tool_result reusing its tool_use_id, or a <task-notification>).
      // Capture the result so the post-turn flush can inject a synthetic
      // user message with the final output — otherwise the model (in headless
      // `claude -p`) never learns the command finished.
      for (const done of collectCompletedBackgroundBash(
        sessionId,
        event.text,
        event.toolResultIds,
      )) {
        // Lazy-init: the per-turn array may not exist yet if events arrive
        // synchronously before the turn bookkeeping is set up (tests) — real
        // streaming is async so the key is present, but init here regardless.
        let arr = backgroundBashCompletedForTurn.get(sessionId);
        if (!arr) {
          arr = [];
          backgroundBashCompletedForTurn.set(sessionId, arr);
        }
        arr.push(done);
      }
    }
  // A backgrounded Bash command's launch-ack tool_result ("Command running in
  // background…") arrives in the SAME turn as the tool_use, so the pending-tool
  // row flips completed then and the model never learns the command FINISHED.
  // The CLI (in headless `claude -p`) re-injects the FINAL completion as a
  // separate user event reusing the same tool_use_id (or a <task-notification>).
  // This recognizes that second event, removes the command from
  // sessionBackgroundBash, and returns its captured output so the caller can
  // decide whether to inject a synthetic user message with the result.
  function collectCompletedBackgroundBash(
    sessionId: string,
    text: string | undefined,
    toolResultIds: string[] | undefined,
  ): Array<{ command: string; output: string; via: "tool_result" | "task-notification" }> {
    const bg = sessionBackgroundBash.get(sessionId);
    if (!bg || bg.size === 0) return [];
    const isCompletionText = (t: string): boolean =>
      /<task-notification>/i.test(t) ||
      /finished|exited|completed|done\b|terminated|killed|exited with|exit code/i.test(t);
    const out: Array<{ command: string; output: string; via: "tool_result" | "task-notification" }> = [];
    // A completion <task-notification> may arrive without repeating the
    // tool_use_id — match on the command text embedded in it.
    const notifHit = (t: string): string | null => {
      if (!t || !/<task-notification>/i.test(t)) return null;
      for (const [tuId, info] of bg) {
        // The CLI's notification names the tool_use_id, not the shell text
        // (`<tool-use-id>…</tool-use-id>`, summary is the description).
        if ((info.command && t.includes(info.command)) || t.includes(tuId)) {
          bg.delete(tuId);
          if (bg.size === 0) sessionBackgroundBash.delete(sessionId);
          return info.command;
        }
      }
      return null;
    };
    for (const tuId of toolResultIds ?? []) {
      const info = bg.get(tuId);
      if (!info) continue;
      const snippet = text && text.length > 0 ? text : "(no output)";
      const via: "tool_result" | "task-notification" =
        text && /<task-notification>/i.test(text) ? "task-notification" : "tool_result";
      if (via === "tool_result" && !isCompletionText(snippet)) continue; // launch-ack, not completion
      bg.delete(tuId);
      if (bg.size === 0) sessionBackgroundBash.delete(sessionId);
      const pend = backgroundBashPendingForTurn.get(sessionId);
      if (pend) {
        const idx = pend.indexOf(info.command);
        if (idx >= 0) pend.splice(idx, 1);
        if (pend.length === 0) backgroundBashPendingForTurn.delete(sessionId);
      }
      out.push({ command: info.command, output: snippet, via });
    }
    if (text) {
      const matched = notifHit(text);
      if (matched) {
        out.push({ command: matched, output: text, via: "task-notification" });
      }
    }
    return out;
  }

  // Handle result event — Claude CLI reports CUMULATIVE usage across all
  // API calls in the turn (accumulateUsage in QueryEngine.ts). For a
  // single-call turn, input_tokens = real context size (accurate). For a
   // multi-call turn (tool calls), input_tokens = sum of all calls' input
   // tokens, which inflates the usage UI (e.g. 3 calls × 20k = 60k shown,
   // but real context is ~20k).
   //
   // Per-call usage comes from each `assistant` message's `message.usage`
   // (see the assistant handler above), which is exact. The result event's
   // usage is only a fallback for the pre-first-call window.
   //
  // Strategy:
  // - For the UI: use our real-time estimate (ctxEstimator), which is more
  //   accurate than the cumulative result value. Cap at contextWindow.
   // - For auto-compact: use ONLY our estimate. The cumulative result
   //   value (sum of all API calls) is inflated on multi-call turns and
   //   triggers compaction way too early (e.g. 340k for a 27k context).
   //   Our estimate tracks actual conversation growth and is accurate.
   // Handle the CLI's OWN native compaction (system/compact_boundary).
  //
  // The spawned CLI has DISABLE_AUTO_COMPACT set (see ClaudeRunner.sanitizeEnv)
  // so this is a fallback for a CLI that still compacts (prompt-too-long, or a
  // process started before that env). It announces with compact_boundary only
  // — no start — so the client shows the notice without a "Compacting…" spinner.
  //
  // A subagent (.isSidechain) compacts ITS OWN conversation — relaying that
  // would wipe the parent panel, so it is ignored, exactly as the result
  // branch below ignores a sidechain result.
  if (event.type === "compact_boundary" && !event.isSidechain) {
    // The pre-compaction count is stale — the CLI just rewrote the
    // conversation. Drop it so a later fallback path cannot repaint the old
    // figure, and reseed the estimator with the CLI's own post_* measurement
    // (raw tokens, no character guessing) so the ring repaints at the notice
    // rather than at the next API call. Mirrors doCompact's reset+reseed.
    sessionLastUsage.delete(sessionId);
    ctxEstimator.reset();
    if (typeof event.compactPostTokens === "number" && event.compactPostTokens > 0) {
      ctxEstimator.setRealTokens(event.compactPostTokens);
    }
    // Completion-only relay: the CLI emits no separate "start" boundary, and
    // the client synthesises the in-progress state when it sees `completed`.
    // Reuses doCompact's id counter so the two paths can never collide.
    // Fire-and-forget: onEvent is sync (the runner does not await it), and the
    // helper already swallows its own errors.
    void emitCompactionLifecycle(
      connection,
      sessionId,
      `compaction_${++compactionCounter}`,
      "completed",
      undefined,
      {
        compactTrigger: event.compactTrigger,
        compactPreTokens: event.compactPreTokens,
        compactPostTokens: event.compactPostTokens,
      },
    );
    const postWindow = getContextWindowForModel(runModelResolved);
    if (postWindow > 0) {
      const used = event.compactPostTokens ?? ctxEstimator.getEstimatedTokens();
      connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: Math.min(used, postWindow),
          size: postWindow,
        } as any,
      }).catch(() => {
        // Best effort — a dropped frame just leaves the ring stale.
      });
    }
  }
  if (event.type === "result" && !event.isSidechain) {
    // Release a plan-mode tool block that was still open when the turn ended,
    // before the result-text fallback below can replay the raw XML.
    deliverPlanModeText(planModeXml.flush());
    // A subagent's own conversation ends with its own result line (flagged
    // isSidechain by the runner). It must NOT overwrite the parent turn's
    // stop reason / error flag / usage accounting — the parent's own result
    // (parent_tool_use_id null) is the authoritative end_turn signal.
    // Capture the stop reason / error flag for the prompt return path.
    // This runs even when the result carries no usage (some error results
    // omit it), so an error_max_turns / failed turn is never silently
    // swallowed as a plain end_turn.
    turnStopReason = event.stopReason;
    if (event.isError) {
      turnErrored = true;
      if (typeof event.text === "string" && event.text.trim()) turnErrorText = event.text;
    }
    // Surface the CLI's own output for a native `local` command (/usage,
    // /heapdump, /context, /insights, /recap). These are queued-and-drained
    // like a normal prompt (NOT bypassed mid-turn) and the CLI services them
    // itself — no LLM turn, no API call — returning the result as the `text`
    // of a single `result` event with no stop reason. Without this the text
    // was dropped here and /usage and /heapdump showed nothing in the ACP
    // chat. Emit it as a transient commandOutput SNAPSHOT row (like /ps and
    // /status) so it appears beside the command, not as a persistent
    // assistant bubble. Only when this turn was actually a CLI local command
    // (isCliLocalTurn) and the result carries text, so a normal end_turn that
    // happens to carry no/extra text is never mis-rendered.
    if (isCliLocalTurn && !event.isError && typeof event.text === "string" && event.text.trim()) {
      connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: event.text },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId
          // above. Without this marker a client cannot tell command output
          // from the assistant's own text, so vscode-acp's compact mode
          // folded it into the running turn's collapsed block instead of
          // showing it beside the command.
          _meta: { commandOutput: true },
        } as any,
      }).catch(() => {
        // Best effort — a missing command-output row must not fail the turn.
      });
    } else if (!isCliLocalTurn && !event.isError && !turnStreamedText &&
        typeof event.text === "string" && event.text.trim()) {
      // The turn ended on tool calls with NO streamed assistant text — its
      // summary lives only in the result event's text. The CLI prints it, but
      // the adapter used to drop it, so the panel showed tool calls + end_turn
      // and the summary appeared only after Reload Window (session/load replay
      // renders it from the transcript). Surface it as the turn's final
      // assistant bubble. This also covers the harness "no visible output"
      // retry: the retry is a second turn inside the same prompt, and the
      // flag below resets per result so each turn is judged on its own.
      connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: event.text },
          messageId: `msg_${++messageCounter}`,
        } as any,
      }).catch(() => {
        // Best effort — a missing summary must not fail the turn.
      });
    }
    // Start the next turn's streamed-text tracking fresh (a result ends a
    // turn; the harness retry is a new turn within the same prompt). Capture
    // the just-finished turn's state first so the empty-turn guard can use it.
    lastTurnStreamedText = turnStreamedText;
    lastTurnHadToolCall = turnHadToolCall;
    turnStreamedText = false;
    turnHadToolCall = false;
    // Record the context window Claude Code resolved for this model.
    if (event.contextWindow && event.contextWindow > 0) {
      const cwModel = resolveSessionModel(store, sessionId, runModel);
      if (cliReportedContextWindows.get(cwModel) !== event.contextWindow) {
        recordCliContextWindow(cwModel, event.contextWindow);
        logger.info(
          `Claude Code reports contextWindow=${event.contextWindow} for ${cwModel}`
        );
      }
    }
    // Log the stop reason so premature turn termination (end_turn vs
    // max_turns vs error) is diagnosable from the ACP stderr log.
    if (event.stopReason || event.isError) {
      logger.info(
        `Turn result: stopReason=${event.stopReason ?? "unknown"} isError=${!!event.isError}`,
      );
    }
    if (event.usage) {
    lastUsage = event.usage;
    const inputTokens = event.usage.input_tokens ?? 0;
    const outputTokens = event.usage.output_tokens ?? 0;
    const runModelResolved = resolveSessionModel(store, sessionId, runModel);
    const contextWindow = getContextWindowForModel(runModelResolved);
    // Context size for both the UI and auto-compact. Once a real per-call
    // prompt count has been seen (message.usage on an assistant event) the
    // estimator returns that; the result event's own usage is accumulated
    // across every API call in the turn and would over-report badly on
    // multi-tool turns, so it is never used for sizing.
    const estimatedTokens = ctxEstimator.getEstimatedTokens();
    // The next request's prompt = this prompt + this turn's final output, so
    // add the LAST call's output rather than the turn-cumulative figure.
    const trailingOutput = ctxEstimator.hasRealTokens()
      ? lastRealOutputTokens
      : outputTokens;
    sessionLastUsage.set(sessionId, { input_tokens: estimatedTokens, output_tokens: trailingOutput });
    // The ring shows the next request's context: this call's prompt plus its
    // output. The result event's own usage is cumulative across the turn, so
    // it is not added again — trailingOutput is the last real call's output.
    // Before any real per-call count, keep the character estimate alone.
    const ringOutput = ctxEstimator.hasRealTokens() ? lastRealOutputTokens : 0;
    const cappedUsed = Math.min(estimatedTokens + ringOutput, contextWindow);
     connection.sessionUpdate({
       sessionId,
       update: {
         sessionUpdate: "usage_update",
         used: cappedUsed,
         size: contextWindow,
       } as any,
     }).catch(() => {
       // Best effort — don't fail the turn if usage_update fails.
     });
    }
   }
     if ((event as any).type === "thinking" && (event as any).text) {
       // A subagent's own thinking lives in its sidechain — do not render it
       // as an agent_thought_chunk in the parent's chat.
       if (!event.isSidechain) {
         ctxEstimator.addText((event as any).text);
         connection.sessionUpdate({
           sessionId,
           update: {
             sessionUpdate: "agent_thought_chunk",
             content: { type: "text", text: (event as any).text },
           } as any,
         });
       }
     } else if (event.type === "text_delta" && event.text) {
       // A subagent's own assistant text lives in its sidechain — the parent
       // conversation never sees it (only the launch ack and the eventual
       // <task-notification> do). Emitting it here leaked the subagent's
       // reasoning into the main chat as agent_message_chunk. Drop the whole
       // branch for sidechain deltas: no UI emit, no context-estimator add
       // (subagent content never enters this conversation's prompt), and no
       // streamedTextThisMessage flag (that dedup state belongs to the
       // parent's own messages).
       if (!event.isSidechain) {
       // The CLI's local overflow rejection arrives as this one sentence.
       // Don't paint it as the turn's reply; the post-turn path compacts
       // and resumes. A longer message that merely mentions the phrase
       // still renders.
       if (isPromptTooLongMessage(event.text)) {
         turnErrorText = event.text;
         return;
       }
       // In --verbose mode Claude CLI emits BOTH streaming content_block_delta
       // text AND the final assistant message block's full text. To avoid
       // double-counting assistant content in the context estimate, we count
       // only the final-block text (fromAssistantBlock) and ignore the
       // streaming deltas.
       if (event.fromAssistantBlock) {
         ctxEstimator.addText(event.text);
       } else {
         // Mark that this message streamed its text via per-token deltas.
         streamedTextThisMessage = true;
       }
       // Emit the chunk to the UI — EXCEPT for the final-block text when the
       // same message was already streamed token-by-token. The final block's
       // full text would land ~1ms before the tool_use in the same content
       // array (claude-runner.ts emits them back-to-back), beating vscode-acp's
       // 80ms streaming render and leaving an empty bubble at every
       // text→tool transition. The per-token deltas already delivered this
       // text; re-emitting it also duplicates it in currentAssistantText.
       // When there were NO streaming deltas (text only in the final block,
       // e.g. non-verbose or a non-streaming model), emit it as the sole
       // source of the text. The final-block text consumes and clears the
       // flag so it applies per message.
       const dropAsDuplicate = event.fromAssistantBlock && streamedTextThisMessage;
       if (event.fromAssistantBlock) streamedTextThisMessage = false;
       if (!dropAsDuplicate) {
         // This turn delivered text to the UI — the result handler must not
         // re-surface result.text as a second summary bubble. Plan-mode tool
         // XML is stripped here; ExitPlanMode becomes an approval instead.
         deliverPlanModeText(planModeXml.push(event.text));
       }
       }
     } else if (event.type === "tool_use" && event.toolName) {
       // A real tool_use (not the leaked XML path) for the plan-mode tools.
       // Headless -p usually never emits these; when it does, ExitPlanMode
       // still has to go through the approval gate rather than a generic row.
       if (!event.isSidechain && event.toolName === "ExitPlanMode") {
         ctxEstimator.addToolCall(event.toolName, event.toolInput);
         const input = (event.toolInput ?? {}) as Record<string, unknown>;
         presentExitPlanMode(typeof input.plan === "string" ? input.plan : undefined);
         return;
       }
       if (!event.isSidechain && event.toolName === "EnterPlanMode") {
         logger.info(`Dropped EnterPlanMode tool_use for session ${sessionId}`);
         turnStreamedText = true;
         return;
       }
       ctxEstimator.addToolCall(event.toolName, event.toolInput);
       if (!event.isSidechain) turnHadToolCall = true;
       const toolCallId = nextToolCallId();
       logger.debug(`Tool call: ${event.toolName}`);
       // TaskCreate/TaskUpdate/TaskList maintain a todo list — mirror it
       // into an ACP `plan` update so the chat UI shows a plan bar with
       // the current task count (like codex-acp's update_plan). The plan
       // is a full snapshot, so the count reflects the live list size
       // rather than a running total of updates.
       handleTaskTool(sessionId, event.toolName, event.toolInput);
       // EnterPlanMode/ExitPlanMode are handled above when a tool_use does
       // arrive. Leaked chat-template XML for those tools is stripped in the
       // text_delta path (planModeXml).
       // Build a descriptive title + kind + (for edits) diff content +
       // locations, mirroring codex-acp, so the chat UI shows the action
       // verb and a click-to-open diff instead of a bare filename.
       const isSubagent =
         event.toolName === "Task" || event.toolName === "Agent";
       const update = buildToolCallUpdate(
         toolCallId,
         event.toolName,
         event.toolInput,
         store.getCwd(sessionId),
       );
       // Emit every tool as in_progress at its tool_use so the chat UI shows
       // a running phase (command text + spinner) while the tool executes.
       // The tool flips to "completed" when its tool_result lands — subagents
       // via the <task-notification> path below, normal tools via the
       // tool_result path in the user-event handler. buildToolCallUpdate's
       // status:"completed" default is overridden here and only resolved on
       // completion; the post-turn flush is the safety net for tools whose
       // result never arrived before end_turn.
       const emitted = { ...update, status: "in_progress" as const };
       if (isSubagent && event.toolUseId) {
         const subInput = (event.toolInput ?? {}) as Record<string, unknown>;
         const subDesc =
           typeof subInput.description === "string"
             ? subInput.description
             : typeof subInput.prompt === "string"
               ? subInput.prompt
               : typeof subInput.subagent_type === "string"
                 ? subInput.subagent_type
                 : "";
         let pending = sessionPendingAgents.get(sessionId);
         if (!pending) {
           pending = new Map();
           sessionPendingAgents.set(sessionId, pending);
         }
         pending.set(event.toolUseId, {
           acpCallId: toolCallId,
           description: subDesc,
         });
       } else if (event.toolUseId) {
         // Non-subagent tool: register so the tool_result user-event can flip
         // it to completed. Subagents are excluded (their completion comes
         // through <task-notification>, not the tool_result id match).
         let pendingTools = sessionPendingTools.get(sessionId);
         if (!pendingTools) {
           pendingTools = new Map();
           sessionPendingTools.set(sessionId, pendingTools);
         }
         pendingTools.set(event.toolUseId, toolCallId);
         // Track toolName in parallel so the permission_request handler can
         // correlate by name (the permission event lacks toolUseId).
         let pendingNames = sessionPendingToolNames.get(sessionId);
         if (!pendingNames) {
           pendingNames = new Map();
           sessionPendingToolNames.set(sessionId, pendingNames);
         }
         pendingNames.set(event.toolUseId, event.toolName);
         // A backgrounded Bash command resolves its launch-ack tool_result
         // within the same turn (so the pending-tool row flips completed and
         // disappears from sessionPendingTools). The CLI notifies the model
         // later, on its own turn, when the command finishes. Record it so
         // that idle `<task-notification>` can be relayed. Only Bash with
         // run_in_background:true — foreground Bash is not tracked.
         if (event.toolName === "Bash") {
           const bgInput = (event.toolInput ?? {}) as Record<string, unknown>;
           if (bgInput.run_in_background === true) {
             const cmd = typeof bgInput.command === "string" ? bgInput.command : "(bash)";
             let bg = sessionBackgroundBash.get(sessionId);
             if (!bg) {
               bg = new Map();
               sessionBackgroundBash.set(sessionId, bg);
             }
             bg.set(event.toolUseId, { acpCallId: toolCallId, command: cmd, startedAt: Date.now() });
             const pend = backgroundBashPendingForTurn.get(sessionId);
             if (pend) {
               pend.push(cmd);
             } else {
               backgroundBashPendingForTurn.set(sessionId, [cmd]);
             }
           }
         }
         // Server-side / network-blocked web tool watchdog. WebSearch
         // executes on Anthropic's API, so on a proxy route (non-anthropic
         // ANTHROPIC_BASE_URL) with a non-Claude model nobody executes it
         // and the tool hangs with no tool_result ever arriving. WebFetch is
         // fetched client-side by the CLI — normally fine through a proxy —
         // but on a host whose network blocks it the fetch stalls, so the
         // operator names it in CLAUDE_ACP_DISALLOWED_WEB_TOOLS and it gets
         // the same treatment. The CLI is told not to advertise them
         // (claude-runner buildExtraArgs), but the adapter must never depend
         // on that alone: flip the row to failed after a bounded wait so the
         // user sees a named cause instead of a frozen spinner. Cancel is
         // handled centrally at the prompt return (the cancelled flag +
         // "Turn ended with N tool(s) still pending" flush), so the timer
         // only needs to skip when the tool completes normally — hence the
         // per-session map plus a clear when the turn settles.
         if (
           watchedWebTools().has(event.toolName ?? "") &&
           isProxyBaseUrl(process.env.ANTHROPIC_BASE_URL) &&
           !/^claude/i.test(resolveSessionModel(store, sessionId, runModel))
         ) {
           const tuId = event.toolUseId;
           const timer = setTimeout(() => {
             webToolWatchdogs.get(sessionId)?.delete(timer);
             const pend = sessionPendingTools.get(sessionId);
             if (!pend?.has(tuId)) return; // completed / flushed already
             pend.delete(tuId);
             if (pend.size === 0) sessionPendingTools.delete(sessionId);
             logger.info(
               `Web tool ${event.toolName} (${tuId}) timed out after ${WEB_TOOL_TIMEOUT_MS}ms ` +
                 `on a proxy route — no server-side backend executed it.`,
             );
             connection
               .sessionUpdate({
                 sessionId,
                 update: {
                   sessionUpdate: "tool_call_update",
                   toolCallId,
                   status: "failed",
                   _meta: {
                     claudeCode: {
                       error:
                         "Web tools are executed by the Anthropic API and are not available on this proxy route.",
                     },
                   },
                 } as any,
               })
               .catch(() => {});
           }, WEB_TOOL_TIMEOUT_MS);
           let timers = webToolWatchdogs.get(sessionId);
           if (!timers) {
             timers = new Set();
             webToolWatchdogs.set(sessionId, timers);
           }
           timers.add(timer);
         }
       }
       connection.sessionUpdate({
         sessionId,
         update: emitted,
       });
     } else if (event.type === "tool_progress" && event.toolUseId) {
       // Claude CLI's periodic heartbeat while a tool runs. A long-running
       // tool (a Bash poll with sleep/ssh loops) emits nothing else for
       // minutes — no deltas, no tool_result — so without forwarding these
       // heartbeats the chat UI shows a frozen in_progress tool that looks
       // exactly like a hung session (the "session hangs, Stop fixes it"
       // symptom). Refresh the existing tool_call with the elapsed time so
       // the row visibly ticks. Sidechain (subagent) heartbeats are skipped
       // — subagent tools are tracked via sessionPendingAgents, and their
       // tool_use_ids are not in this session's pending-tools map.
       if (!event.toolSidechain) {
         const pendingTools = sessionPendingTools.get(sessionId);
         const acpCallId = pendingTools?.get(event.toolUseId);
         if (acpCallId) {
           connection
             .sessionUpdate({
               sessionId,
               update: {
                 sessionUpdate: "tool_call_update",
                 toolCallId: acpCallId,
                 status: "in_progress",
                 _meta: {
                   claudeCode: {
                     toolProgress: {
                       elapsedSeconds: event.toolElapsedSeconds,
                     },
                   },
                 },
               } as any,
             })
             .catch(() => {});
         }
       }
     } else if (event.type === "permission_request" && event.toolName) {
       ctxEstimator.addToolCall(event.toolName, event.toolInput);
       const toolCallId = nextToolCallId();
       const toolName = event.toolName;
       const toolInput = event.toolInput ?? {};
       logger.info(`Permission request: ${toolName}`);

        // Correlate the permission event back to the original in-progress
        // tool_use row by toolName (the permission event lacks toolUseId).
        // On approval, flip the original row to completed so it doesn't keep
        // spinning while the separate permission row is the one that resolves.
        const _matchNames = sessionPendingToolNames.get(sessionId);
        const _matchTools = sessionPendingTools.get(sessionId);
        let _matchedToolUseId: string | null = null;
        if (_matchNames && _matchTools) {
          for (const [tuId, name] of _matchNames) {
            if (name === toolName && _matchTools.has(tuId)) {
              _matchedToolUseId = tuId;
              break;
            }
          }
        }

        // Build the descriptive title + kind + diff content once, then reuse
        // across the pending → completed/failed lifecycle.
        const baseUpdate = buildToolCallUpdate(toolCallId, toolName, toolInput, store.getCwd(sessionId));

        // Send pending tool_call status
        connection.sessionUpdate({
          sessionId,
          update: { ...baseUpdate, status: "pending" },
        });

        // In Plan mode the tool_use event fires BEFORE the permission_request.
        // The in-progress tool row was emitted as a separate DOM row with a
        // different toolCallId (assigned at the tool_use site). When the
        // user approves, the CLI executes the tool and emits a tool_result —
        // but the in-progress row has been sitting in "in_progress" the whole
        // time, so the spinner keeps going until the tool_result lands.

        // Request permission from client (track promise for awaiting)
        const permPromise = connection
          .requestPermission({
            sessionId,
            toolCall: {
              toolCallId,
              title: baseUpdate.title,
              kind: baseUpdate.kind as any,
              status: "pending",
              rawInput: toolInput,
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "allow_always", kind: "allow_always", name: "Allow always" },
              { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
              { optionId: "reject_always", kind: "reject_always", name: "Reject always" },
            ],
          })
          .then((response) => {
            const outcome = response.outcome as any;
            const isSelected =
              outcome.outcome === "selected" || outcome.type === "selected";
            const optionId = outcome.optionId;
            const isApproved =
              isSelected &&
              (optionId === "allow_once" ||
                optionId === "allow_always");

            connection.sessionUpdate({
              sessionId,
              update: {
                ...baseUpdate,
                sessionUpdate: "tool_call_update",
                status: isApproved ? "completed" : "failed",
              },
            });

            // Flip the original in-progress tool_use row to completed and
            // clean up both pending maps so the tool_result handler doesn't
            // double-flip.
            if (isApproved && _matchedToolUseId && _matchTools && _matchNames) {
              const acpId = _matchTools.get(_matchedToolUseId);
              if (acpId) {
                connection.sessionUpdate({
                  sessionId,
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: acpId,
                    status: "completed",
                  },
                }).catch(() => {});
                _matchTools.delete(_matchedToolUseId);
                _matchNames.delete(_matchedToolUseId);
                if (_matchTools.size === 0) sessionPendingTools.delete(sessionId);
                if (_matchNames.size === 0) sessionPendingToolNames.delete(sessionId);
              }
            }
            // Also flip the original subagent in_progress row on approval.
            // Subagents are in sessionPendingAgents (not sessionPendingToolNames),
            // so the match above never fires for them.
            if (isApproved) {
              const pendingAgents = sessionPendingAgents.get(sessionId);
              if (pendingAgents) {
                const permDesc =
                  typeof (toolInput as Record<string, unknown>).description === "string"
                    ? (toolInput as Record<string, unknown>).description
                    : null;
                if (permDesc) {
                  for (const [tuId, info] of pendingAgents) {
                    if (info.description === permDesc) {
                      connection
                        .sessionUpdate({
                          sessionId,
                          update: {
                            sessionUpdate: "tool_call_update",
                            toolCallId: info.acpCallId,
                            status: "completed",
                          } as any,
                        })
                        .catch(() => {});
                      break;
                    }
                  }
                }
              }
            }
          })
          .catch((err) => {
            logger.error(
              `Permission request failed: ${err instanceof Error ? err.message : String(err)}`
            );
            connection.sessionUpdate({
              sessionId,
              update: {
                ...baseUpdate,
                sessionUpdate: "tool_call_update",
                status: "failed",
              },
            });
          });

        permissionPromises.push(permPromise);
      }
    };

/**
 * Deliver every queued steer message as a follow-up `--resume` prompt.
 *
 * Claude CLI cannot inject mid-turn, so steers are queued (handleSteer) and
 * delivered here. Called at THREE points so delivery order always matches
 * the order the user typed in:
 *  1. BEFORE the main turn — a steer that landed in the drain tail of the
 *     previous turn (after that drain took the queue but before the prompt
 *     lock cleared) must go out before the newer prompt, not after it.
 *  2. AFTER the main turn — the normal case.
 *  3. AFTER compaction — /compact and auto-compact each run extra LLM calls,
 *     and anything steered during them would otherwise sit in the queue
 *     until the next user prompt.
 *
 * The queue is drained IN PLACE (shift from the live array) instead of being
 * copied out and deleted. That way a steer arriving mid-drain is picked up by
 * the same pass, and an early exit leaves the undelivered remainder queued
 * rather than silently dropping it.
 */
const drainSteerQueue = async (): Promise<void> => {
  const queue = steerQueues.get(sessionId);
  if (!queue || queue.length === 0) return;
  // Re-entrancy guard: draining awaits LLM turns, so a nested call (e.g. the
  // post-compaction drain starting while the post-turn drain is still
  // awaiting) would interleave two consumers over one queue.
  if (steerDraining.has(sessionId)) return;
  steerDraining.add(sessionId);
  let deliveredAny = false;
  try {
    while (queue.length > 0) {
      const steerItem = queue.shift()!;
      const steerText = steerItem.text;
      const steerImages = steerItem.images;
      // Cancellation discards the rest — the user asked to stop.
      if (cancelledSessions.has(sessionId)) {
        queue.length = 0;
        break;
      }
      const claudeSid = store.getClaudeSessionId(sessionId);
      // No Claude session to resume into (e.g. straight after /clear). Put it
      // back so a later drain delivers it once a session exists again.
      if (!claudeSid) {
        queue.unshift(steerItem);
        break;
      }
      // Defer BEFORE announcing delivery: a steered message is a FOLLOW-UP
      // instruction that must wait for any subagent still marked in_progress
      // (result fired before its tool_result). This check used to sit below
      // the echo, so a deferred steer still emitted the delivered-echo below
      // below — the client's release signal then read "delivered" and cleared
      // its queue, while the steer was unshifted back and the drain broke.
      // Net effect: the bubble appeared but no turn started, and the steer
      // was lost until the user re-typed it. Checking here means we only
      // announce a steer we are actually going to run.
      const stillPending = sessionPendingAgents.get(sessionId);
      if (stillPending && stillPending.size > 0) {
        logger.info(
          `Steer drain deferred for session ${sessionId}: ${stillPending.size} subagent(s) still in_progress`,
        );
        // Put it back at the front so it drains once the subagent resolves.
        queue.unshift(steerItem);
        break;
      }
      deliveredAny = true;
      // Echo now that this message is actually going to the model, so the
      // client's release signal means delivered rather than received.
      await connection
        .sessionUpdate({
          sessionId,
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: steerText } } as any,
        })
        .catch(() => { /* non-fatal */ });
     // NOTE: the tool-call counter is deliberately NOT reset here. Restarting
     // it mid-turn on a steer drain made the steered work reuse the ids of the
     // tools that ran before it, so the client updated the wrong rows.
     permissionPromises.length = 0;
     logger.info(`Draining steer message for session ${sessionId}: ${steerText.length} chars`);

        // If the steered text is a slash command, dispatch it through the
        // SAME handler prompt() uses (dispatchSlashCommand) so the two entry
        // points behave identically. Previously this was a hand-rewritten
        // copy that silently dropped several cases (/goal with empty/over-
        // length arg, /goal pause|resume with no goal, and /ps|/status|
        // /skills fell through to raw text).
        const steerDispatch = await dispatchSlashCommand(sessionId, connection, runner, store, steerText);
        if (steerDispatch.handled) {
          logger.info(`Steer drain: handled slash command for session ${sessionId}`);
          if (steerDispatch.startTurn) {
            // /goal <objective> — start an LLM turn pursuing it, framed with
            // the same goal-start preamble as the main-turn path.
            const goalTurnPrompt = frameTurnPrompt(sessionId, steerDispatch.startTurn, steerDispatch.goalStart ? "goal-start" : "plain");
            try {
              ctxEstimator.addText(goalTurnPrompt);
              await runner.continueSessionStreaming(claudeSid, goalTurnPrompt, onEvent, sessionId, runModel, runEffort, store.getMcpServers(sessionId));
              await Promise.all(permissionPromises);
            } catch (goalErr) {
              logger.error(`Steer drain goal turn failed: ${goalErr instanceof Error ? goalErr.message : String(goalErr)}`);
            }
          }
          // /clear wipes the Claude session ID, so there is nothing to resume
          // into — stop this pass. Anything still queued stays queued (the
          // drain is non-destructive), and the `!claudeSid` guard puts it back
          // until a later drain runs against the fresh session.
          if (parseSlashCommand(steerText)?.name === "clear") break;
          continue;
        }

      try {
        // Steer-drain guard: a steered message is a FOLLOW-UP user
        // instruction delivered after the previous turn completed — Claude
        // CLI can't inject mid-turn, so we resume the session here. To stop
        // the model from misreading the prior turn's (possibly subagent-
        // produced) output as an interruption it must diagnose, frame the
        // steer as a fresh instruction. (The subagent-defer check runs above,
        // before the echo, so a deferred steer is never announced as delivered.)
        // Frame as a follow-up (goal context first, via the shared helper) so
        // the model treats this as a new user instruction rather than a
        // description of interrupted state.
        let steerPrompt = frameTurnPrompt(sessionId, steerText, "steer");
        ctxEstimator.addText(steerPrompt);
        // Image-bearing steers: the images are sent to the CLI in the
        // stream-json content below — account for them in the estimator so
        // the pre-next-turn guard doesn't under-count by 1500 tokens/image.
        ctxEstimator.addImages(steerImages);

        // Image-bearing steers: deliver via the stream-json content path
        // (mirrors the main turn's turnContent) so the model actually receives
        // the pictures. On a text-only serving model, degrade the images to a
        // temp-file note and fall back to the argv text path (same graceful
        // degradation the main prompt applies — the upstream would reject
        // image blocks a non-multimodal backend can't parse).
        // Images always go to the CLI. A text-only backend (Strata) does not
        // see the pixels: the proxy's vision-model describes them and splices
        // the text back into this same request.
        const outImages: import("./claude-runner.js").StdinContentBlock[] = steerImages;

        if (outImages.length > 0) {
          const steerContent: import("./claude-runner.js").StdinContentBlock[] = [
            { type: "text", text: steerPrompt },
            ...outImages,
          ];
          await runner.continueSessionStreamingWithContent(
            claudeSid,
            steerContent,
            onEvent,
            sessionId,
            runModel,
            runEffort,
            store.getMcpServers(sessionId)
          );
        } else {
          await runner.continueSessionStreaming(
            claudeSid,
            steerPrompt,
            onEvent,
            sessionId,
            runModel,
            runEffort,
            store.getMcpServers(sessionId)
          );
        }
            await Promise.all(permissionPromises);
          } catch (steerErr) {
            logger.error(`Steer drain failed for session ${sessionId}: ${steerErr instanceof Error ? steerErr.message : String(steerErr)}`);
          }
    }
  } finally {
    steerDraining.delete(sessionId);
  }
  if (deliveredAny) {
    store.touch(sessionId);
    await connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        updatedAt: store.getUpdatedAt(sessionId),
      } as any,
    }).catch(() => {});
  }
};

    try {
      // Deliver anything still queued from the PREVIOUS turn before starting
      // this one. A steer can land in the previous turn's drain tail — after
      // its drain emptied the queue but before the prompt lock cleared —
      // and handleSteer accepts it because a prompt is still in flight. Left
      // to the post-turn drain it would arrive AFTER this newer prompt, i.e.
      // out of the order the user typed.
      await drainSteerQueue();
      // Re-read the Claude session id: the drain above can dispatch slash
      // commands, and /clear wipes it. The id captured before the drain would
      // then resume a conversation the user just cleared.
      const claudeSessionIdAfterDrain = store.getClaudeSessionId(sessionId);
      let result;
      if (!skipMainTurn) {
      // ─── Pre-turn compaction guard ────────────────────────────────
      // The post-turn auto-compact check (below, after "Prompt completed")
      // runs against `sessionLastUsage` — the REAL prompt count from the
      // previous turn's last API call. By the time THIS turn forwards its
      // prompt to the CLI, that figure is stale: the new user prompt (added
      // to ctxEstimator at addText(effectivePrompt) above) has grown the
      // request by the new prompt's token contribution. The between-turn
      // check can't see that growth, so a turn that measured 174,239 (under
      // the 176,947 threshold) arrives at vLLM as 176,609 input + 20,000
      // maxOutput = 196,609 > 196,608 → HTTP 500 context overflow.
      //
      // This guard mirrors the Claude Code CLI's pre-send `isAtBlockingLimit`
      // check (query.ts): project the about-to-be-sent prompt size using the
      // estimator's pending-inclusive count, and if it would cross the
      // threshold, compact BEFORE forwarding. getEstimatedTokensWithPending
      // adds the new prompt's char-estimated tokens to the last real count,
      // closing the measurement gap so the 90% threshold actually means 90%.
      if (isAutoCompactEnabled() && claudeSessionIdAfterDrain) {
        const projectedInput = ctxEstimator.getEstimatedTokensWithPending();
        const preTurnThreshold = getAutoCompactThreshold(runModelResolved);
        if (projectedInput >= preTurnThreshold) {
          logger.info(
            `Pre-turn compact for session ${sessionId}: projected ${projectedInput} >= ${preTurnThreshold} ` +
              `(lastReal=${ctxEstimator.getEstimatedTokens()}, pendingChars added ${ctxEstimator.getPendingChars()} chars, ` +
              `effectiveWindow=${getEffectiveContextWindowSize(runModelResolved)}, contextWindow=${getContextWindowForModel(runModelResolved)})`,
          );
          await doCompact(
            sessionId,
            connection,
            runner,
            store,
            runModel,
            runEffort,
            false,
          );
          // doCompact reset the estimator (conversation replaced by a short
          // summary). Re-add this turn's prompt so the estimator reflects
          // the post-compact conversation + the new prompt before the turn.
          ctxEstimator.addText(effectivePrompt);
          // Re-add images too — the post-compact turnContent carries them
          // (see `turnContent` below), so the estimator must as well.
          ctxEstimator.addImages(promptImages);
          // Re-read the claude session id: doCompact starts a fresh session.
          // The variable captured below must point at the compacted session,
          // not the pre-compact one (which the summary replaced).
        }
      }
      // doCompact above may have replaced the claude session id; re-read so
      // the resume below targets the compacted conversation when compaction
      // ran, and the original when it didn't.
      //
      // Cancel re-check right before the spawn. The entry check (isCancelledForGen
      // above) runs once at executePrompt start, but the setup between that check
      // and the CLI spawn is full of blocking awaits (model-context-window load,
      // pre-turn compaction guard). A cancel landing in that window makes
      // runner.cancel a no-op — there is no process to SIGINT yet — and without
      // this re-check the spawn proceeds to a CLI that will never be cancelled,
      // so the prompt hangs until the client's fallback timer fires.
      if (isCancelledForGen(sessionId, promptGen)) {
        cancelledSessions.delete(sessionId);
        cancelledGen.delete(sessionId);
        logger.info(`Prompt (gen ${promptGen}) cancelled during setup for session ${sessionId} — not spawning the CLI`);
        return { stopReason: "cancelled" };
      }
      const claudeSessionIdForTurn = store.getClaudeSessionId(sessionId) ?? claudeSessionIdAfterDrain;
      // Build the stream-json stdin content for this turn. Always a text block
      // (effectivePrompt) plus any images. Routing the MAIN turn through the
      // stream-json stdin path (instead of the argv-prompt path) keeps the
      // CLI's stdin OPEN for the duration of the turn, which is what lets
      // handleSteer push a mid-turn steer into the in-flight turn (the Claude
      // CLI absorbs a second `user` line into the running turn). The argv
      // paths (startSessionStreaming / continueSessionStreaming) use
      // stdio ["ignore",...] and have no open stdin to steer into.
      const turnContent: import("./claude-runner.js").StdinContentBlock[] = [
        { type: "text", text: effectivePrompt },
        ...promptImages,
      ];
      if (claudeSessionIdForTurn) {
        try {
          result = await runner.continueSessionStreamingWithContent(
            claudeSessionIdForTurn,
            turnContent,
            onEvent,
            sessionId,
            runModel,
            runEffort,
            store.getMcpServers(sessionId)
          );
        } catch (resumeErr) {
          const resumeMsg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
          // A dead upstream must NOT cost the conversation. Starting fresh
          // here clears the persisted Claude session id, and nothing in the UI
          // can put it back — the user resumes, says "go on", and the agent
          // has no prior context while the transcript is still on disk.
          // Only a failure that actually implicates the session id may fall
          // back; anything transient is surfaced so a retry can resume.
          if (isTransientTurnFailure(resumeMsg, turnErrored)) {
            logger.warn(
              `Resume failed for ${claudeSessionIdForTurn} with a transient failure — ` +
                `keeping the session id so a retry can resume: ${resumeMsg}`,
            );
            throw resumeErr;
          }
          // Resume failed (expired session, etc.) — fall back to new session
          logger.warn(
            `Resume failed for ${claudeSessionIdAfterDrain}, starting fresh: ${resumeMsg}`
          );
          store.clearPersistedSession(cwd);
          const mcpServers = store.getMcpServers(sessionId);
          result = await runner.startSessionStreamingWithContent(
            cwd,
            turnContent,
            onEvent,
            sessionId,
            runModel,
            runEffort,
            mcpServers
          );
          store.setClaudeSessionId(sessionId, result.sessionId);
        }
      } else {
        const mcpServers = store.getMcpServers(sessionId);
        result = await runner.startSessionStreamingWithContent(
          cwd,
          turnContent,
          onEvent,
          sessionId,
          runModel,
          runEffort,
          mcpServers
        );
        // Only persist the Claude session id if the CLI actually emitted one.
        // On an early cancel (user hit "Send Now" before the CLI's init event
        // arrived) result.sessionId can be empty — storing "" would overwrite
        // nothing useful now, but guarding keeps the invariant that a stored
        // id is always a real one.
        if (result.sessionId) {
          store.setClaudeSessionId(sessionId, result.sessionId);
        }
      }
      }

      // Acknowledge a cancel IMMEDIATELY, before the permission-await and the
      // bounded subagent wait below. The user clicked Stop; those waits are
      // irrelevant once the turn is abandoned. Returning here promptly is what
      // keeps the host's 5s cancel-fallback from firing first: without it, a
      // turn with a settling subagent (wait up to pendingAgentWaitMs, default
      // 15s) or a slow permission resolve acknowledges cancel well past 5s, the
      // host force-aborts and posts its own promptEnd(cancelled), and the late
      // real resolution races a second promptEnd over the queue — the "stop
      // shows the queued message but the turn never ends" strand.
      if (isCancelledForGen(sessionId, promptGen)) {
        cancelledSessions.delete(sessionId);
        cancelledGen.delete(sessionId);
        if (inFlightGen.get(sessionId) === promptGen) inFlightGen.delete(sessionId);
        logger.info(`Prompt cancelled for session ${sessionId} (early, before post-turn waits)`);
        const _earlyCancelledGoal = sessionGoals.get(sessionId);
        const _earlyLu = lastUsage as any;
        if (_earlyCancelledGoal && !_earlyCancelledGoal.paused && _earlyLu) {
          const _earlyTurnTokens = (_earlyLu.input_tokens ?? 0) + (_earlyLu.output_tokens ?? 0);
          const _earlyTurnElapsed = Math.floor((Date.now() - _turnStartTime) / 1000);
          _earlyCancelledGoal.tokensUsed += _earlyTurnTokens;
          _earlyCancelledGoal.timeUsedSeconds += _earlyTurnElapsed;
          void publishGoalSnapshot(sessionId, connection).catch(() => {});
        }
        return { stopReason: "cancelled" };
      }

      // Wait for all pending permission requests to resolve
      await Promise.all(permissionPromises);

      // ── Post-turn subagent flush (honest, no force-complete) ───────────
      // Subagents whose <task-notification> arrived mid-turn were already
      // flipped to "completed" and removed from sessionPendingAgents by the
      // user-event handler above. Anything STILL pending here means the CLI
      // ended the turn (end_turn) before the subagent's result was injected
      // back — a premature end_turn. The proxy throttles the subagent model
      // (model-concurrency: 1), so a queued subagent's slot wait routinely
      // exceeds any short bounded wait; force-marking it "completed" was a
      // LIE (the UI showed green ✓ for work still running — anthropics/
      // claude-code#47936 says the SDK must not report completed for a
      // subagent that did not choose to stop). Instead: leave the subagent
      // in_progress (spinner stays live) and KEEP it in sessionPendingAgents
      // so the auto follow-up turn below — the native re-invocation — gets
      // the <task-notification> and the user-event matcher flips it to
      // completed honestly. No bounded wait: the main agent raises end_turn
      // itself and does not stall on subagents.
      const pendingAgents = sessionPendingAgents.get(sessionId);
      if (pendingAgents && pendingAgents.size > 0) {
        const pendingCount = pendingAgents.size;
        // Mid-turn auto-compact already SIGINT'd the process (and should have
        // cleared the map at arm time). If anything is still here, drop it —
        // a follow-up resume cannot receive <task-notification> from a dead
        // process, and leaving the ghosts would defer the steer drain forever.
        if (midTurnCompactArmed.has(sessionId)) {
          clearSessionPendingAgents(
            sessionId,
            "post-turn flush under mid-turn compact",
          );
          logger.info(
            `Turn ended with ${pendingCount} subagent(s) still pending for ` +
              `session ${sessionId} during mid-turn auto-compact — cleared ` +
              `(no auto follow-up; process is dying).`,
          );
        } else {
        logger.info(
          `Turn ended with ${pendingCount} subagent(s) still pending ` +
            `(no <task-notification> before end_turn) for session ${sessionId} ` +
            `— leaving in_progress (spinner live); the auto follow-up will ` +
            `incorporate their results when the <task-notification> lands.`,
        );

        // ── Auto follow-up for late subagent results ────────────────────
        // The turn ended before the subagent(s) reported back. The Claude
        // CLI only injects a finished subagent's <task-notification> into
        // the NEXT turn, so enqueue a synthetic steer that starts one — the
        // main agent then sees the pending results and can incorporate them,
        // instead of the results being silently lost until the user types
        // "go on". Bounded by AUTO_FOLLOW_UP_CAP so an auto-follow-up turn
        // that itself spawns subagents cannot cascade forever.
        const count = autoFollowUpCount.get(sessionId) ?? 0;
        if (count < AUTO_FOLLOW_UP_CAP) {
          autoFollowUpCount.set(sessionId, count + 1);
          const followUpText =
            `[Auto] ${pendingCount} background subagent(s) finished after the turn ended. ` +
            `Please incorporate their results (the <task-notification> blocks) and continue.`;

          // Deliver the synthetic follow-up as its OWN turn, NOT via
          // drainSteerQueue() on the shared queue. drainSteerQueue() drains
          // the ENTIRE steer queue — and a user steer typed mid-turn (e.g.
          // "deploy a2a" while the subagent was still pending) sits in that
          // same queue, accepted by handleSteer because a prompt was still in
          // flight. Consuming it here would fold the user's instruction into
          // the synthetic "[Auto] incorporate results" turn, so the model
          // answers the follow-up's framing first and the user's steer gets
          // deprioritized / batched rather than running as its own clean turn.
          //
          // Instead: deliver ONLY followUpText directly (resume the session,
          // the same as drainSteerQueue's non-slash path but scoped to one
          // message). Any user steers already in the queue are left in place;
          // the post-turn drain (below, at the end of executePrompt) delivers
          // them as their own turns.
          const claudeSidForFollowUp = store.getClaudeSessionId(sessionId);
          if (claudeSidForFollowUp) {
            const followUpSid = claudeSidForFollowUp;
            const followUpBody = followUpText;
            deferredAutoFollowUp = async (capturedEpoch: number) => {
              if ((followUpEpoch.get(sessionId) ?? 0) !== capturedEpoch) return;
              // Echo the synthetic turn as a user chunk so the client shows it.
              await connection
                .sessionUpdate({
                  sessionId,
                  update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: followUpBody } } as any,
                })
                .catch(() => { /* non-fatal */ });
              if ((followUpEpoch.get(sessionId) ?? 0) !== capturedEpoch) return;
              logger.info(
                `Auto follow-up ${count + 1}/${AUTO_FOLLOW_UP_CAP} delivering as its own turn ` +
                  `for session ${sessionId} (user steers left for the post-turn drain).`,
              );
              permissionPromises.length = 0;
              autoFollowUpPending.delete(sessionId);
              autoFollowUpActive.add(sessionId);
              // Open the client-owned follow-up turn before the first chunk so
              // thoughts are not idle-dropped and Stop appears immediately.
              await notifyClaudeFollowUpTurn(sessionId, connection, "start");
              try {
                ctxEstimator.addText(followUpBody);
                const streaming = runner.continueSessionStreaming(
                  followUpSid,
                  followUpBody,
                  onEvent,
                  sessionId,
                  runModel,
                  runEffort,
                  store.getMcpServers(sessionId),
                );
                // A Send Now prompt may have bumped the epoch in the gap
                // before this call yielded. Kill the turn it just started.
                if ((followUpEpoch.get(sessionId) ?? 0) !== capturedEpoch) {
                  runner.cancel(sessionId);
                  runner.discardLiveSession(sessionId);
                }
                await streaming;
                await Promise.all(permissionPromises);
              } catch (followUpErr) {
                logger.error(
                  `Auto follow-up turn failed for session ${sessionId}: ${followUpErr instanceof Error ? followUpErr.message : String(followUpErr)}`,
                );
              } finally {
                autoFollowUpActive.delete(sessionId);
                await notifyClaudeFollowUpTurn(sessionId, connection, "end");
              }
            };
            logger.info(
              `Auto follow-up ${count + 1}/${AUTO_FOLLOW_UP_CAP} scheduled after session/prompt returns ` +
                `for session ${sessionId} so a queued message can start.`,
            );
            // Arm one drain slot before promptEnd so Stop stays up across the
            // brief gap until the deferred turn's start signal arrives.
            void notifyClaudeFollowUpTurn(sessionId, connection, "arm", 1);
          } else {
            // No Claude session to resume into (e.g. straight after /clear).
            // Queue it so a later drain delivers it once a session exists.
            if (!steerQueues.has(sessionId)) steerQueues.set(sessionId, []);
            steerQueues.get(sessionId)!.push({ text: followUpText, images: [] });
            logger.info(
              `Auto follow-up ${count + 1}/${AUTO_FOLLOW_UP_CAP} queued (no active session yet) for session ${sessionId}.`,
            );
          }
        } else {
          logger.info(
            `Auto follow-up skipped for session ${sessionId}: reached cap ${AUTO_FOLLOW_UP_CAP}.`,
          );
        }
        } // else: not mid-turn compact
      }

      // ── Background Bash (interactive CLI semantic) ─────────────────────
      // The launch-ack ("Command running in background…") is all the model
      // saw. A live CLI does not get a follow-up at end_turn. When the
      // command finishes it enqueues `<task-notification>` and, if stdin is
      // still open and no prompt is in flight, starts that turn itself
      // (observed: enqueue then dequeue ~50ms later, then the model reply).
      // Injecting "not yet reported" here holds a turn open, so the real
      // notification is absorbed_mid_turn into the wrong prompt.
      //   (a) The completion already arrived after this turn's result — the
      //       CLI did not run a model turn for it. Inject the output.
      //   (b) Still running — leave the process idle and relay the CLI's
      //       own notification turn when it arrives.
      {
        const doneList = backgroundBashCompletedForTurn.get(sessionId) ?? [];
        const pendingList = backgroundBashPendingForTurn.get(sessionId) ?? [];
        backgroundBashCompletedForTurn.delete(sessionId);
        backgroundBashPendingForTurn.delete(sessionId);
        if (doneList.length > 0) {
          const cap = 2000;
          const body = doneList
            .map(
              (d) =>
                `- ${d.command} (completed via ${d.via}):\n${d.output.length > cap ? d.output.slice(0, cap) + " …[truncated]" : d.output}`,
            )
            .join("\n");
          const followUpText =
            `[Auto] The following background command(s) you started have finished. ` +
            `Here are their results — please incorporate them and continue. Do not assume they are still running:\n${body}`;
          const count = autoFollowUpCount.get(sessionId) ?? 0;
          if (count < AUTO_FOLLOW_UP_CAP) {
            autoFollowUpCount.set(sessionId, count + 1);
            const claudeSidForBg = store.getClaudeSessionId(sessionId);
            if (claudeSidForBg) {
              await connection
                .sessionUpdate({
                  sessionId,
                  update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: followUpText } } as any,
                })
                .catch(() => { /* non-fatal */ });
              logger.info(
                `Background Bash completion injection ${count + 1}/${AUTO_FOLLOW_UP_CAP} ` +
                  `delivering ${doneList.length} result(s) for session ${sessionId}.`,
              );
              permissionPromises.length = 0;
              try {
                ctxEstimator.addText(followUpText);
                await runner.continueSessionStreaming(
                  claudeSidForBg,
                  followUpText,
                  onEvent,
                  sessionId,
                  runModel,
                  runEffort,
                  store.getMcpServers(sessionId),
                );
                await Promise.all(permissionPromises);
              } catch (bgFollowUpErr) {
                logger.error(
                  `Background Bash completion turn failed for session ${sessionId}: ` +
                    `${bgFollowUpErr instanceof Error ? bgFollowUpErr.message : String(bgFollowUpErr)}`,
                );
              }
            } else {
              if (!steerQueues.has(sessionId)) steerQueues.set(sessionId, []);
              steerQueues.get(sessionId)!.push({ text: followUpText, images: [] });
              logger.info(
                `Background Bash completion ${count + 1}/${AUTO_FOLLOW_UP_CAP} queued ` +
                  `(no active session yet) for session ${sessionId}.`,
              );
            }
          } else {
            logger.info(
              `Background Bash completion injection skipped for session ${sessionId}: reached cap ${AUTO_FOLLOW_UP_CAP}.`,
            );
          }
        } else if (pendingList.length > 0) {
          logger.info(
            `Background command(s) still running for session ${sessionId} ` +
              `(${pendingList.length}); leaving the CLI idle until its task-notification.`,
          );
        }
        const armIdleBackgroundNotification = (): void => {
          if ((sessionBackgroundBash.get(sessionId)?.size ?? 0) === 0) return;
          if (runner.hasIdleNotificationWaiter(sessionId)) return;
          // Do NOT arm Stop at promptEnd — the command may run for minutes.
          // Open the client-owned turn on the first relayed event, and close
          // it when the CLI's result settles (mirrors drainSteerQueue).
          let relayStarted = false;
          let relayStartChain: Promise<void> = Promise.resolve();
          const relayOnEvent = (event: StreamEvent): void => {
            // Serialize start-signal before the first chunk so the webview
            // arms Stop / drainFollowUpCount before thoughts arrive (otherwise
            // they hit the idle thought-drop guard in the same tick).
            if (!relayStarted) {
              relayStarted = true;
              relayStartChain = notifyClaudeFollowUpTurn(
                sessionId,
                connection,
                "start",
              );
            }
            const prior = relayStartChain;
            relayStartChain = prior.then(() => {
              onEvent(event);
            });
            void relayStartChain;
          };
          runner.waitForIdleNotification(sessionId, relayOnEvent).then(
            (waited) => {
              if (waited.superseded) return;
              void notifyClaudeFollowUpTurn(sessionId, connection, "end").then(
                () => armIdleBackgroundNotification(),
              );
            },
            (waitErr) => {
              logger.error(
                `Idle task-notification wait failed for session ${sessionId}: ` +
                  `${waitErr instanceof Error ? waitErr.message : String(waitErr)}`,
              );
            },
          );
        };
        armIdleBackgroundNotification();
      }

      // Post-turn normal-tool flush. Tools whose tool_result never arrived
      // before end_turn (e.g. a tool_use emitted in the final assistant
      // message with no following user/tool_result) would otherwise hang in
      // in_progress forever. Mark them completed as a fallback.
      // The turn has settled — its web-tool watchdogs can no longer fire
      // meaningfully (the pending-tools map is about to be flushed), so
      // clear them to keep no timer alive past the turn.
      for (const t of webToolWatchdogs.get(sessionId) ?? []) clearTimeout(t);
      webToolWatchdogs.delete(sessionId);
      const pendingTools = sessionPendingTools.get(sessionId);
      if (pendingTools && pendingTools.size > 0) {
        logger.info(
          `Turn ended with ${pendingTools.size} tool(s) still pending ` +
            `(no tool_result before end_turn) for session ${sessionId} ` +
            `— marking completed as fallback.`,
        );
        for (const acpCallId of pendingTools.values()) {
          connection
            .sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: acpCallId,
                status: "completed",
              } as any,
            })
            .catch(() => {});
        }
        pendingTools.clear();
        sessionPendingTools.delete(sessionId);
      }

      // Check if this session was cancelled while running
      if (isCancelledForGen(sessionId, promptGen)) {
        releaseArmedMidTurnCompact(sessionId);
        cancelledSessions.delete(sessionId);
        cancelledGen.delete(sessionId);
        if (inFlightGen.get(sessionId) === promptGen) inFlightGen.delete(sessionId);
        logger.info(`Prompt cancelled for session ${sessionId}`);
        return { stopReason: "cancelled" };
      }

      // Send session_info_update with updatedAt
      store.touch(sessionId);
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "session_info_update",
          updatedAt: store.getUpdatedAt(sessionId),
        } as any,
      });

     logger.info(`Prompt completed for session ${sessionId}`);

      // Steer drain and the subagent auto follow-up are scheduled after
      // compaction and the empty-turn retry, which still need this CLI.
      // Starting them here raced those calls. See the chain above the goal
      // evaluator. Ghost sessionPendingAgents are cleared on mid-turn compact
      // / process drop so the deferred drain cannot stall forever.

      // ─── Auto-compact check ───────────────────────────────────────────
      // Uses the same threshold Claude Code CLI computes (context window,
      // output-token reserve, 13k buffer and CLAUDE_AUTOCOMPACT_PCT_OVERRIDE),
      // and honors the CLI's DISABLE_AUTO_COMPACT / DISABLE_COMPACT switches,
      // so enabling or tuning compaction in one place affects both layers.
      const lastUsageEntry = sessionLastUsage.get(sessionId);
      let didAutoCompact = false;
      if (lastUsageEntry && isAutoCompactEnabled()) {
        const threshold = getAutoCompactThreshold(runModelResolved);
        const used = lastUsageEntry.input_tokens + lastUsageEntry.output_tokens;
        if (used >= threshold) {
          logger.info(
            `Auto-compact triggered for session ${sessionId}: ${used} >= ${threshold} (effectiveWindow=${getEffectiveContextWindowSize(runModelResolved)}, contextWindow=${getContextWindowForModel(runModelResolved)})`,
          );
          // The compaction notice is emitted by doCompact as a dedicated
          // `_meta.contextCompaction` lifecycle, not as assistant text. An
          // agent_message_chunk here would be appended to the reply that just
          // streamed (vscode-acp only treats compaction text as standalone
          // when nothing is mid-stream), which is exactly the concatenated,
          // never-dismissed notice this replaces.
         // Emit "completed" IMMEDIATELY once the CLI backend finishes
         // compacting (skipCompleted=false), so the client clears the panel
         // and shows the "Context compacted" notice right away — not after
         // the continuation turn finishes. The continuation (re-sent original
         // prompt) then streams into the fresh panel as a new first line.
         // The client's pendingPostCompactChunks buffer absorbs any
         // continuation chunks that arrive inside the 400ms flush window, so
         // the immediate "completed" does not race the continuation.
         const compactResult = await doCompact(
           sessionId,
           connection,
           runner,
           store,
           runModel,
           runEffort,
           false, // no "No conversation to compact yet." text for auto-compact
           false, // skipCompleted=false — emit "completed" now, not after continuation
         ) as { compactionId: string; summary: string } | false;
         // doCompact already emitted "completed" + re-pushed the plan snapshot
         // (skipCompleted=false path). Drop the pre-compaction usage so the
         // ring doesn't show the stale count; the continuation's own
         // usage_update (below) repaints it with the fresh session's size.
         if (compactResult && typeof compactResult === 'object') {
           didAutoCompact = true;
           sessionLastUsage.delete(sessionId);
           const _postCompactEstimate = ctxEstimator.getEstimatedTokens();
           const _postCompactWindow = getContextWindowForModel(runModelResolved);
           await connection
             .sessionUpdate({
               sessionId,
               update: {
                 sessionUpdate: "usage_update",
                 used: Math.min(_postCompactEstimate, _postCompactWindow),
                 size: _postCompactWindow,
               } as any,
             })
             .catch(() => {});
         }
         // try/finally: the continuation below can throw (Claude CLI error,
         // aborted turn). "completed" was already emitted by doCompact, so a
         // throw here no longer leaves the lifecycle stuck at "start" — the
         // client already flushed. The finally block only re-pushes the plan
         // snapshot if the continuation succeeded (doCompact's re-push ran
         // before the continuation; a successful continuation may have
         // updated the board, so refresh it).
         try {
           // After compaction, re-send the original user prompt so the LLM
           // continues the task in the fresh (compacted) session. This matches
           // Codex behavior where compaction is transparent to the user — the
           // task continues automatically after context is compressed.
           logger.info(`Re-sending original prompt after auto-compact for session ${sessionId}`);
           const claudeSid = store.getClaudeSessionId(sessionId);
           if (claudeSid) {
             // Frame the continuation prompt so the model knows it is resuming
             // after a context compaction. Without this framing, the fresh
             // session (which only has the summary) can hallucinate tool
             // results as text ("ReadResult(file_path=...placeholder)...")
             // because it lost the conversation context and tries to simulate
             // prior tool calls it doesn't actually have results for. Preserve
             // accompanying images (if any) when re-sending the prompt.
             const continueFraming = `[Context was compacted to fit the model's context window. You are continuing the user's original request. Do not re-read files or re-execute tools that were already used — their results are summarized above. Continue working on the task.]\n\n${effectivePrompt}`;
             const continueContent = [
               { type: "text" as const, text: continueFraming },
               ...(promptImages.length > 0 ? promptImages : []),
             ];
             const continueResult = promptImages.length > 0
               ? await runner.continueSessionStreamingWithContent(
                   claudeSid,
                   continueContent,
                   onEvent,
                   sessionId,
                   runModel,
                   runEffort,
                   store.getMcpServers(sessionId),
                 )
               : await runner.continueSessionStreaming(
                   claudeSid,
                   continueFraming,
                   onEvent,
                   sessionId,
                   runModel,
                   runEffort,
                   store.getMcpServers(sessionId),
                 );
             store.setClaudeSessionId(sessionId, continueResult.sessionId);
             await Promise.all(permissionPromises);
             // Update usage after continuation. Include that call's output
             // so the ring does not fall back to the prompt-only figure.
             const contEstimate = ctxEstimator.getEstimatedTokens();
             const contOutput = ctxEstimator.hasRealTokens() ? lastRealOutputTokens : 0;
             const contContextWindow = getContextWindowForModel(runModelResolved);
             sessionLastUsage.set(sessionId, { input_tokens: contEstimate, output_tokens: contOutput });
             await connection.sessionUpdate({
               sessionId,
               update: {
                 sessionUpdate: "usage_update",
                 used: Math.min(contEstimate + contOutput, contContextWindow),
                 size: contContextWindow,
               } as any,
             }).catch(() => {});
           }
         } finally {
           // "completed" was already emitted by doCompact (skipCompleted=false),
           // so the client has already flushed the panel and shown the notice.
           // The continuation has now finished (successfully or not). Re-push
           // the plan snapshot: the continuation's TaskCreate/TaskUpdate calls
           // may have changed the board since doCompact's initial re-push, so
           // refresh it to the final state. (No "completed" re-emit here —
           // that would double-fire the lifecycle and re-wipe the panel.)
           if (compactResult && typeof compactResult === 'object') {
             const out: { snapshot?: any } = {};
             handleTaskTool(sessionId, "TaskList", {}, out);
             if (out.snapshot) {
               connection
                 .sessionUpdate({ sessionId, update: out.snapshot } as any)
                 .catch(() => {
                   // Best effort.
                 });
             }
           }
         }
       }
      }

      // The CLI's max-output continuation can overflow the window while
      // input+output is still under the 90% compact threshold. It then
      // returns success + isError and the text "Prompt is too long", and
      // the post-turn check above does not compact. Summarize under a
      // smaller output cap (the 32k cap is what the preflight rejected)
      // and resume the same prompt.
      if (
        !didAutoCompact &&
        turnErrored &&
        isPromptTooLongMessage(turnErrorText) &&
        isAutoCompactEnabled() &&
        !isCliLocalTurn
      ) {
        const used = peakPromptTokens + peakOutputTokens;
        const cap = summaryOutputCapForOverflow(used, runModelResolved);
        logger.info(
          `Prompt is too long for session ${sessionId} (used≈${used}); compacting with max output ${cap} and resuming`,
        );
        const compactResult = await doCompact(
          sessionId,
          connection,
          runner,
          store,
          runModel,
          runEffort,
          false,
          false,
          cap,
        );
        if (compactResult && typeof compactResult === "object") {
          turnErrored = false;
          turnErrorText = undefined;
          try {
            const claudeSid = store.getClaudeSessionId(sessionId);
            if (claudeSid) {
              const continueFraming =
                `[Context was compacted to fit the model's context window. You are continuing the user's original request. Do not re-read files or re-execute tools that were already used — their results are summarized above. Continue working on the task.]\n\n${effectivePrompt}`;
              const continueContent = [
                { type: "text" as const, text: continueFraming },
                ...(promptImages.length > 0 ? promptImages : []),
              ];
              const continueResult = promptImages.length > 0
                ? await runner.continueSessionStreamingWithContent(
                    claudeSid,
                    continueContent,
                    onEvent,
                    sessionId,
                    runModel,
                    runEffort,
                    store.getMcpServers(sessionId),
                  )
                : await runner.continueSessionStreaming(
                    claudeSid,
                    continueFraming,
                    onEvent,
                    sessionId,
                    runModel,
                    runEffort,
                    store.getMcpServers(sessionId),
                  );
              store.setClaudeSessionId(sessionId, continueResult.sessionId);
              await Promise.all(permissionPromises);
            }
          } catch (resumeErr) {
            turnErrored = true;
            turnErrorText = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
            logger.error(
              `Resume after prompt-too-long compact failed for session ${sessionId}: ${turnErrorText}`,
            );
          }
        }
      }

      // If Claude CLI reported an error result (e.g. error_max_turns — the
      // model hit the turn ceiling mid-task), surface it to the user as an
      // agent message instead of a silent end_turn. This is what makes a
      // genuinely premature stop distinguishable from a normal one; codex-acp
      // does the same by mapping upstream failures to a visible error.
      // A turn this adapter SIGINT'd itself for a mid-turn mode flip is not a
      // failure: the "error_during_execution" result is the interrupt, and the
      // re-prompted turn continues the same client prompt (held across the
      // flip — see modeFlipHolds). Surfacing "Turn ended with status: …" would
      // inject a bogus error line into a conversation that is still going.
      const interruptedByModeFlip =
        modeFlipHolds.get(sessionId)?.victimGen === promptGen;
      if (turnErrored && !interruptedByModeFlip) {
        const reason = turnStopReason ?? "error";
        const overflow = isPromptTooLongMessage(turnErrorText);
        await connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: overflow
                ? "Prompt is too long for the context window, and compaction could not recover the turn."
                : reason === "error_max_turns"
                  ? `Reached the maximum number of turns (${reason}) before finishing. The task may be incomplete — continue to resume.`
                  : `Turn ended with status: ${reason}.`,
            },
            messageId: nextCommandMessageId(),
            // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
            // Without this marker a client cannot tell command output from the
            // assistant's own text, so vscode-acp's compact mode folded it into the
            // running turn's collapsed block instead of showing it beside the command.
            _meta: { commandOutput: true },
          },
       }).catch(() => {});
     }

    // ── Degenerate empty-turn guard ────────────────────────────────────────
    // The Claude CLI can return a turn that produced nothing: stopReason
    // "end_turn", input_tokens=0, output_tokens=0, no text, no tool call.
    // This happens when the model answers a synthetic control frame (e.g. the
    // [Auto] N subagents finished injection) with the literal "No response
    // requested." — the CLI treats it as a successful turn, so turnErrored
    // stays false and the adapter forwards a silent end_turn. The user sees an
    // empty bubble and the button flips back, forcing a second "go on".
    //
    // Fingerprint: end_turn + no streamed text + no tool call this turn +
    // zero total tokens. On match, re-deliver the same turn once (bounded by
    // MAX_EMPTY_TURN_RETRIES, reset per prompt so a single user prompt cannot
    // cascade). If the retry is also empty, surface a visible notice instead
    // of a silent bubble.
    //
    // Guarded out: cancelled turns (stopReason "cancelled"), CLI-local slash
    // commands (isCliLocalTurn — the CLI services them without an LLM call),
    // and turns that already errored (handled above).
    {
      const isEmptyTurn =
        turnStopReason === "end_turn" &&
        !lastTurnStreamedText &&
        !lastTurnHadToolCall &&
        !isCliLocalTurn &&
        ((lastUsage as any)?.input_tokens ?? 0) + ((lastUsage as any)?.output_tokens ?? 0) === 0;
      if (isEmptyTurn) {
        const retries = emptyTurnRetries.get(sessionId) ?? 0;
        if (retries < MAX_EMPTY_TURN_RETRIES) {
          emptyTurnRetries.set(sessionId, retries + 1);
          logger.warn(
            `Degenerate empty turn (end_turn, 0 tokens, no text, no tool call) — ` +
              `retry ${retries + 1}/${MAX_EMPTY_TURN_RETRIES} for session ${sessionId}`,
          );
          const claudeSid = store.getClaudeSessionId(sessionId);
          const retryContent: import("./claude-runner.js").StdinContentBlock[] = [
            { type: "text", text: effectivePrompt },
            ...promptImages,
          ];
          let retrySucceeded = false;
          if (claudeSid) {
            try {
              await runner.continueSessionStreamingWithContent(
                claudeSid,
                retryContent,
                onEvent,
                sessionId,
                runModel,
                runEffort,
                store.getMcpServers(sessionId),
              );
              // After the retry, the result branch updated lastTurnStreamedText
              // and lastTurnHadToolCall. If the retry also produced an empty
              // turn, both will be false and lastUsage will be zero.
              retrySucceeded =
                turnStopReason !== "end_turn" ||
                lastTurnStreamedText ||
                lastTurnHadToolCall ||
                ((lastUsage as any)?.input_tokens ?? 0) + ((lastUsage as any)?.output_tokens ?? 0) > 0;
            } catch (retryErr) {
              logger.error(
                `Empty-turn retry failed for session ${sessionId}: ` +
                  `${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
              );
            }
          } else {
            logger.warn(
              `Empty-turn retry skipped: no Claude session id for ${sessionId}`,
            );
          }
          if (!retrySucceeded) {
            // Retry was also empty: surface a visible notice.
            await connection
              .sessionUpdate({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: {
                    type: "text",
                    text:
                      `The agent returned an empty response (no text, no tool calls). ` +
                      `Send a follow-up prompt to continue.`,
                  },
                  messageId: nextCommandMessageId(),
                  _meta: { commandOutput: true },
                } as any,
              })
              .catch(() => {});
            logger.info(
              `Empty-turn guard: retry also empty for session ${sessionId} — surfaced a visible notice.`,
            );
          }
        }
      }
    }

    // Account token usage and elapsed time toward the active goal.
    const _activeGoal = sessionGoals.get(sessionId);
    if (_activeGoal && !_activeGoal.paused) {
      const _lu = lastUsage as any;
      const _turnTokens = _lu
        ? (_lu.input_tokens ?? 0) + (_lu.output_tokens ?? 0)
        : 0;
      const _turnElapsed = Math.floor((Date.now() - _turnStartTime) / 1000);
      _activeGoal.tokensUsed += _turnTokens;
      _activeGoal.timeUsedSeconds += _turnElapsed;
      await publishGoalSnapshot(sessionId, connection);
    }

    const ackCancel = (): PromptResponse => {
      releaseArmedMidTurnCompact(sessionId);
      cancelledSessions.delete(sessionId);
      cancelledGen.delete(sessionId);
      if (inFlightGen.get(sessionId) === promptGen) inFlightGen.delete(sessionId);
      logger.info(`Prompt cancelled for session ${sessionId}`);
      return { stopReason: "cancelled" };
    };
    // A cancel that landed during compaction or the goal snapshot must not
    // be reported as end_turn. vscode-acp Send Now only re-sends when the
    // prompt ends with cancelled; end_turn leaves the drain arm holding
    // isProcessing and the queued message stays put.
    if (isCancelledForGen(sessionId, promptGen)) {
      return ackCancel();
    }

    // Auto follow-up, then steer drain. Neither is awaited: session/prompt
    // returns now so the client leaves Generating and can submit the queued
    // message. The next prompt preempts a follow-up that has not finished
    // (bumpFollowUpEpoch / runner.cancel) instead of waiting out the subagent.
    {
      const capturedEpoch = followUpEpoch.get(sessionId) ?? 0;
      const runFollowUp = deferredAutoFollowUp;
      if (runFollowUp) autoFollowUpPending.add(sessionId);
      const drainPromise = (async () => {
        try {
          if (runFollowUp && (followUpEpoch.get(sessionId) ?? 0) === capturedEpoch) {
            await runFollowUp(capturedEpoch);
          }
        } finally {
          autoFollowUpPending.delete(sessionId);
          autoFollowUpActive.delete(sessionId);
        }
        await drainSteerQueue();
      })().catch((e) => {
        logger.error(`Post-turn drain failed for session ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      });
      pendingDrainPromises.set(sessionId, drainPromise);
      // Conditional: the goal evaluator may have replaced this entry with its
      // own promise (chained on this drain); only clear if still ours.
      void drainPromise.finally(() => {
        if (pendingDrainPromises.get(sessionId) === drainPromise) pendingDrainPromises.delete(sessionId);
      });
    }

    // ─── Adapter-side goal evaluator loop ──────────────────────────────
    // Native /goal (CLI ≥2.1.139) runs its own evaluator, but the adapter
    // intercepts /goal before the CLI sees it, so that loop never fires in
    // ACP mode. Re-implement it here: after each turn, ask the Haiku-tier
    // model (routed through the proxy → Mac small model via
    // ANTHROPIC_DEFAULT_HAIKU_MODEL) whether the condition holds. If not,
    // re-seed ONE follow-up turn pursuing it; if met, clear the goal.
    // Scheduled as a background promise chained on pendingDrainPromises —
    // exactly like the post-turn steer drain — so executePrompt returns
    // end_turn immediately and the Stop button keeps switching to Send.
    // The follow-up recurses through executePrompt, so it re-arms this
    // evaluator at its own end (self-sustaining) and reuses the full turn
    // machinery (framing, steer drain, compaction). Bounded by
    // GOAL_EVAL_TURN_CAP so an impossible condition can't loop forever.
    // Skipped when the turn errored (nothing to judge) or the goal is
    // paused/complete. Opt-in via CLAUDE_ACP_GOAL_EVAL=1 so the default
    // adapter behavior is unchanged for setups that don't ask for it.
    if (process.env.CLAUDE_ACP_GOAL_EVAL === "1" && _activeGoal && !_activeGoal.paused && _activeGoal.status !== "complete" && !turnErrored) {
      const evalTurns = goalEvalTurns.get(sessionId) ?? 0;
      if (evalTurns >= GOAL_EVAL_TURN_CAP) {
        _activeGoal.status = "budgetLimited";
        await publishGoalSnapshot(sessionId, connection);
      } else {
        goalEvalTurns.set(sessionId, evalTurns + 1);
        const claudeSidForEval = store.getClaudeSessionId(sessionId);
        if (claudeSidForEval) {
          const priorEval = pendingDrainPromises.get(sessionId) ?? Promise.resolve();
          const evalPromise = priorEval.then(async () => {
            try {
              const question =
                `You are a strict goal evaluator. The user's goal condition is:\n` +
                `"""${_activeGoal.text}"""\n` +
                `Based ONLY on the conversation so far, decide whether that condition is fully satisfied. ` +
                `Reply exactly "MET" if it is satisfied, otherwise "NOT MET: <one short reason>". ` +
                `Do not take any action or call any tool.`;
              let verdict: { text: string } | null = null;
              try {
                verdict = await runner.evaluateGoalCondition(claudeSidForEval, question);
              } catch (evalErr) {
                // The Haiku-slot alias may not resolve on the session's
                // current endpoint (e.g. direct :8080 backends that don't
                // serve the Mac Ollama alias). Retry with the session's own
                // model — the one the working turns just used — so the loop
                // functions on every endpoint, not only the proxy.
                logger.info(
                  `Goal evaluator: Haiku slot failed (${evalErr instanceof Error ? evalErr.message : String(evalErr)}); retrying with session model`,
                );
                verdict = await runner.evaluateGoalCondition(claudeSidForEval, question, runModel);
              }
              const v = (verdict.text || "").trim().toLowerCase();
              const met = v.startsWith("met") || (/\bmet\b/.test(v) && !/not met/.test(v));
              if (met) {
                // Keep the goal with status=complete so the chip shows
                // "(done)" — deleting it hid the achievement state.
                _activeGoal.status = "complete";
                goalEvalTurns.delete(sessionId);
                await publishGoalSnapshot(sessionId, connection);
                logger.info(`Goal evaluator: condition MET for session ${sessionId} — goal marked complete`);
              } else {
                const reason = (verdict.text || "the condition is not yet satisfied").trim();
                const reseed = frameTurnPrompt(
                  sessionId,
                  `Continue working toward the goal. The evaluator judged the condition not yet met: ${reason}`,
                  "goal-start",
                );
                logger.info(`Goal evaluator: NOT MET for session ${sessionId} (turn ${evalTurns + 1}/${GOAL_EVAL_TURN_CAP}) — re-seeding follow-up`);
                // Same promptGen as this turn so a Stop/cancel during the
                // auto-continuation latches at this generation and halts the
                // loop (the before-start cancelled check sees it).
                await executePrompt(sessionId, reseed, runModel, runEffort, [], promptGen);
              }
            } catch (evalErr) {
              logger.error(`Goal evaluator failed for session ${sessionId}: ${evalErr instanceof Error ? evalErr.message : String(evalErr)}`);
            }
          });
          pendingDrainPromises.set(sessionId, evalPromise);
          // Conditional: the recursed executePrompt may already have chained
          // the next evaluator onto this entry; only clear if still ours.
          void evalPromise.finally(() => {
            if (pendingDrainPromises.get(sessionId) === evalPromise) pendingDrainPromises.delete(sessionId);
          });
        }
      }
    }
    if (isCancelledForGen(sessionId, promptGen)) {
      return ackCancel();
    }
    return { stopReason: "end_turn", usage: (lastUsage as any) ? { inputTokens: (lastUsage as any).input_tokens ?? 0, outputTokens: (lastUsage as any).output_tokens ?? 0, totalTokens: ((lastUsage as any).input_tokens ?? 0) + ((lastUsage as any).output_tokens ?? 0) } : undefined };
  } catch (err) {
    // The turn is unwinding (cancel or failure) — no watchdog may fire
    // against tools the post-turn flush is about to settle.
    for (const t of webToolWatchdogs.get(sessionId) ?? []) clearTimeout(t);
    webToolWatchdogs.delete(sessionId);
    // Check if cancelled
    if (isCancelledForGen(sessionId, promptGen)) {
      releaseArmedMidTurnCompact(sessionId);
      cancelledSessions.delete(sessionId);
      cancelledGen.delete(sessionId);
      if (inFlightGen.get(sessionId) === promptGen) inFlightGen.delete(sessionId);
      logger.info(`Prompt cancelled for session ${sessionId}`);
      // Account partial turn usage toward goal budget.
      const _cancelledGoal = sessionGoals.get(sessionId);
      const _clu = lastUsage as any;
      if (_cancelledGoal && !_cancelledGoal.paused && _clu) {
        const _turnTokens = (_clu.input_tokens ?? 0) + (_clu.output_tokens ?? 0);
        const _turnElapsed = Math.floor((Date.now() - _turnStartTime) / 1000);
        _cancelledGoal.tokensUsed += _turnTokens;
        _cancelledGoal.timeUsedSeconds += _turnElapsed;
        void publishGoalSnapshot(sessionId, connection).catch(() => {});
      }
      // A cancelled turn still leaves the conversation state in the store;
      // the KV-prefix save that used to live here was retired with slot-cache
      // (strata's conversation cache owns KV persistence now).
      return { stopReason: "cancelled" };
    }

      const message =
        err instanceof Error ? err.message : String(err);
      logger.error(`Prompt failed for session ${sessionId}: ${message}`);

      // Send error as agent message so client sees it
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Error: ${message}`,
          },
          messageId: nextCommandMessageId(),
          // Transient SNAPSHOT, not conversation — see nextCommandMessageId above.
          // Without this marker a client cannot tell command output from the
          // assistant's own text, so vscode-acp's compact mode folded it into the
          // running turn's collapsed block instead of showing it beside the command.
          _meta: { commandOutput: true },
        },
      });

      return { stopReason: "end_turn" };
    }
  };
  return {
    async initialize(
      _params: InitializeRequest
    ): Promise<InitializeResponse> {
      logger.info("Initialize request received");
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: {
          name: "claude-code-acp",
          title: "Claude Code",
          version: "0.1.0",
        },
        agentCapabilities: {
          loadSession: true,
         promptCapabilities: {
            // Image support is enabled: `image` ACP content blocks are
            // forwarded to the CLI via --input-format=stream-json (see
            // acpImageBlocksToStdinBlocks + the WithContent runner methods).
            image: true,
            audio: false,
            // Selections, @file, clipboard, and terminal output arrive as
            // `resource` blocks with inline text. prompt() folds that text
            // into the CLI prompt (promptBlocksToText). Without this flag the
            // client sends a path-only resource_link and the model never sees
            // the selected code.
            embeddedContext: true,
          },
          mcpCapabilities: {
            http: false,
            sse: false,
          },
          sessionCapabilities: {
            list: {},
            fork: {},
          },
        },
        authMethods: [],
      };
    },

    async newSession(
      params: NewSessionRequest
    ): Promise<NewSessionResponse> {
      logger.debug(`newSession params: ${JSON.stringify(params)}`);
      // Validate cwd
      let resolvedCwd: string;
      try {
        resolvedCwd = validateCwd(params.cwd);
      } catch (err) {
        throw RequestError.invalidParams(
          `Invalid cwd: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      const sessionId = generateSessionId();
      const mcpServers = normalizeMcpServers(params.mcpServers ?? []);
      store.create(sessionId, resolvedCwd, mcpServers);
      logger.info(
        `Session created: ${sessionId} (cwd: ${resolvedCwd}, mcpServers: ${mcpServers.length})`
      );

      // Send available_commands_update notification so vscode-acp picks up
      // the slash commands. vscode-acp's SessionManager ignores the
      // availableCommands field in the newSession response (hardcodes to []),
      // and only populates via the available_commands_update notification.
      connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: BUILTIN_COMMANDS,
        } as any,
      }).catch(() => {
        // Best effort — notification may arrive before session is registered,
        // vscode-acp buffers it via pendingAvailableCommands.
      });

      // Pin the health-filtered picker value so spawn BASE_URL matches the UI
      // (getDefaultEndpointId alone can disagree with the healthy subset).
      const configOptions = await buildConfigOptions(store, sessionId);
      const modelOpt = configOptions.find((o: { id?: string }) => o.id === "model");
      if (
        modelOpt?.currentValue &&
        getAcpEndpoints().length > 0 &&
        !store.getConfigOverrides(sessionId)["model"]
      ) {
        store.setConfigOverride(sessionId, "model", modelOpt.currentValue);
      }

      return {
        sessionId,
        modes: buildModeState(DEFAULT_MODE),
        configOptions,
        availableCommands: BUILTIN_COMMANDS,
      } as NewSessionResponse;
    },

    async loadSession(
     params: LoadSessionRequest
   ): Promise<LoadSessionResponse> {
     const { sessionId } = params;

     // The agent is respawned per client session (and on window reload), so a
     // session the client is resuming may not be in this process's map. The
     // store rehydrates from disk at construction; if it still isn't there
     // (nothing persisted yet, or persisted under a different key), recreate it
     // from the cwd the client supplied. Throwing resourceNotFound here is what
     // made a resumed session render completely empty.
     if (!store.has(sessionId)) {
       if (typeof params.cwd === "string" && params.cwd) {
         logger.info(
           `Load session ${sessionId} unknown to this process — rehydrating from cwd ${params.cwd}`
         );
         store.ensure(sessionId, params.cwd, normalizeMcpServers((params as any).mcpServers ?? []));
       } else {
         throw RequestError.resourceNotFound(
           `Session ${sessionId} not found`
         );
       }
     } else {
       // The session was rehydrated from the on-disk store with the mcpServers
       // captured at session/new. The client re-supplies the MCP servers it wants
       // this agent to run — which may carry a freshly-resolved server path (e.g.
       // a fixed jev-mcp path after a vscode-acp deploy). Without this, the stale
       // persisted set wins and the corrected path is silently dropped for resumed
       // sessions. The client is authoritative here; refresh the store + persist.
       const incoming = normalizeMcpServers((params as any).mcpServers ?? []);
       if (incoming.length > 0) {
         store.setMcpServers(sessionId, incoming);
       }
     }

     // Rehydrate the adapter-side goal from the persisted store. sessionGoals
     // is in-memory only, so after a Reload Window (adapter restart) a resumed
     // session's active goal would vanish — the chip would show a stale
     // snapshot but the evaluator loop would never re-arm. Restore it and
     // republish so the chip reflects the restored state. The evaluator turn
     // budget intentionally resets to 0 on resume (a fresh GOAL_EVAL_TURN_CAP).
     const persistedGoal = store.getGoal(sessionId);
     if (persistedGoal && !sessionGoals.has(sessionId)) {
       sessionGoals.set(sessionId, persistedGoal);
       goalEvalTurns.set(sessionId, 0);
       logger.info(`Load session ${sessionId}: restored goal "${persistedGoal.text}" (status ${persistedGoal.status ?? "active"})`);
       await publishGoalSnapshot(sessionId, connection, store);
     }

     // If the sessionId being loaded is itself a Claude CLI transcript UUID
     // (a session started from the `claude` CLI and surfaced via listSessions'
     // transcript scan), bind it as the Claude session id for this ACP
     // session. Without this, getClaudeSessionId returns undefined and the
     // replay fallback below picks the NEWEST transcript for the directory —
     // replaying the wrong conversation when the user picked a specific one.
     if (!store.getClaudeSessionId(sessionId) && typeof params.cwd === "string") {
       const { homedir } = await import("node:os");
       const { existsSync } = await import("node:fs");
       const transcriptPath = `${homedir()}/.claude/projects/${encodeClaudeProjectSlug(params.cwd)}/${sessionId}.jsonl`;
       if (existsSync(transcriptPath)) {
         store.setClaudeSessionId(sessionId, sessionId);
         logger.info(
           `Bound listed CLI transcript ${sessionId} as the Claude session for replay`
         );
       }
     }

     const currentMode = store.getMode(sessionId) ?? DEFAULT_MODE;
     logger.info(`Load session: ${sessionId}`);

     // A resumed session's prior subagents are gone (CLI process restarted).
     // Clear any stale pending-agent entries so the post-turn flush doesn't
     // fire a false auto-follow-up on the next turn.
     sessionPendingAgents.delete(sessionId);
     autoFollowUpCount.delete(sessionId);

      // Replay conversation history from Claude CLI's JSONL transcript.
      // The transcript lives at ~/.claude/projects/<encoded-cwd>/<claude-session-id>.jsonl
      let claudeSessionId = store.getClaudeSessionId(sessionId);
      const { homedir } = await import("node:os");
      const replayCwd = store.getCwd(sessionId)!;
      const projectDir = `${homedir()}/.claude/projects/${encodeClaudeProjectSlug(replayCwd)}`;
      if (!claudeSessionId) {
        if (claudeSessionId === "") {
          // /clear deliberately emptied the mapping (setClaudeSessionId(sessionId,
          // "")). The conversation was wiped, so a resume must replay NOTHING —
          // falling back to the newest transcript here re-renders exactly the
          // turns the user just cleared. Only a genuinely-unknown mapping
          // (undefined — sessions written before full-record persistence) may
          // fall back to the newest transcript for this directory.
          logger.info(
            `Load session ${sessionId}: conversation was cleared; skipping transcript replay`
          );
        } else {
          // Sessions created before full-record persistence have no mapping. Fall
          // back to the most recent transcript for this directory so the resumed
          // conversation still renders instead of coming up blank.
          try {
            const { readdirSync, statSync, existsSync } = await import("node:fs");
            if (existsSync(projectDir)) {
              const newest = readdirSync(projectDir)
                .filter((f) => f.endsWith(".jsonl"))
                .map((f) => ({ f, m: statSync(`${projectDir}/${f}`).mtimeMs }))
                .sort((a, b) => b.m - a.m)[0];
              if (newest) {
                claudeSessionId = newest.f.replace(/\.jsonl$/, "");
                logger.info(
                  `No Claude session mapped for ${sessionId}; replaying newest transcript ${claudeSessionId}`
                );
              }
            }
          } catch {
            // Fall through — nothing to replay.
          }
        }
      }
      if (claudeSessionId) {
        try {
          const cwd = replayCwd;
          const transcriptPath = `${projectDir}/${claudeSessionId}.jsonl`;
          const { readFileSync, existsSync } = await import("node:fs");
          if (existsSync(transcriptPath)) {
            const raw = readFileSync(transcriptPath, "utf-8");
            const lines = raw.split("\n").filter((l) => l.trim());
            logger.info(`Replaying ${lines.length} transcript lines from ${transcriptPath}`);
            // Buffer replayed updates and only emit the surviving set after the
            // walk. The Claude CLI writes a `summary` entry at each compaction
            // (the post-compact context that replaces the conversation); turns
            // BEFORE the last compaction are no longer part of the live context
            // and must NOT be re-rendered into the chat panel. Dropping them on
            // a `summary` marker mirrors codex-acp's streamThreadHistory
            // (`threadUpdates.length = 0` on a contextCompaction item). We also
            // reset sessionTodos so stale pre-compaction plan state doesn't
            // leak into the post-compaction plan snapshot.
            const replayedUpdates: any[] = [];
            let compactedAtLeastOnce = false;
            let replayMessageCounter = 0;
            // Rehydrate the live background-Bash tracker from the transcript
            // so a resumed session's /ps reflects pre-reload background
            // commands instead of always claiming none are running
            // (sessionBackgroundBash is per-agent-process and would be empty
            // after a respawn). A replayed `Bash` tool_use with
            // run_in_background:true registers its command; a later entry
            // whose <task-notification> references the SAME tool_use_id means
            // the CLI already reported its completion — drop the entry (the
            // live collectCompletedBackgroundBash uses the same id match;
            // the text fallback is skipped on replay because completion
            // events are NOT transcript entries and command-text matching
            // would be unreliable).
            let replayBg = sessionBackgroundBash.get(sessionId);
            const registerReplayBg = (tuId: string, cmd: string): void => {
              if (!replayBg) {
                replayBg = new Map();
                sessionBackgroundBash.set(sessionId, replayBg);
              }
              replayBg.set(tuId, { acpCallId: tuId, command: cmd, startedAt: Date.now() });
            };
            const clearReplayBg = (tuId: string): void => {
              const m = sessionBackgroundBash.get(sessionId);
              if (!m) return;
              m.delete(tuId);
              if (m.size === 0) sessionBackgroundBash.delete(sessionId);
            };
            for (const line of lines) {
              try {
                const entry = JSON.parse(line);
                // Subagent (sidechain) entries are a separate conversation —
                // replaying them would interleave subagent chatter into the
                // main history.
                if (entry.isSidechain) continue;
                // Compact-summary continuation: when the CLI's context overflows
                // mid-session it rewrites the conversation and records the new
                // leading turn as a `user`-type entry whose content is the
                // machine-generated "This session is being continued from a
                // previous conversation… Summary: …" banner (14-19 KB). It is
                // flagged isCompactSummary / isVisibleInTranscriptOnly — metadata
                // for the CLI, not a user prompt. The type==="user" branch below
                // would otherwise replay that wall of summary text as a user
                // message, and on resume it renders as a user bubble the user
                // never typed.
                //
                // It also marks the post-compaction boundary. The CLI does NOT
                // write a separate `type === "summary"` entry (that marker is
                // dead in every real transcript), so this is the ONLY signal
                // that the conversation was rewritten. Treat it the same as a
                // summary marker: drop everything replayed so far (pre-compact
                // turns are no longer live context — the CLI replaced them with
                // the summary) and reset derived plan state. Only turns after
                // the LAST isCompactSummary entry are replayed, so a resumed
                // session shows the post-compact conversation, not the full
                // pre-compact history.
                if (entry.isCompactSummary) {
                  replayedUpdates.length = 0;
                  sessionTodos.delete(sessionId);
                  compactedAtLeastOnce = true;
                  continue;
                }
                // Compaction marker: the CLI replaces the conversation with
                // this summary. Drop everything replayed so far (it is no
                // longer live context) and reset derived plan state.
                if (entry.type === "summary") {
                  replayedUpdates.length = 0;
                  sessionTodos.delete(sessionId);
                  compactedAtLeastOnce = true;
                  continue;
                }
                if (entry.type === "user") {
                  const msg = entry.message;
                  if (!msg) continue;
                  let content = msg.content;
                  if (typeof content === "string") {
                    content = stripReplayPromptFraming(content);
                    // Interrupt notices are machine artifacts, not user prompts.
                    // Emitting them as user_message_chunk forces the webview to
                    // finalizeCurrentAssistantTurn() before its own skip check,
                    // splitting the last assistant turn and pushing the notice
                    // after the summary. Skip them here so they never reach the
                    // replay buffer.
                    if (/^\[Request interrupted by user\]/i.test(content.trim())) {
                      continue;
                    }
                    // A replayed <task-notification> that references a
                    // background command's tool_use_id is the CLI's completion
                    // record for it — rehydration drops it from the tracker
                    // (same id match as the live path).
                    if (/<task-notification>/i.test(content)) {
                      for (const m of [...content.matchAll(/<tool-use-id>([^<\s]+)<\/tool-use-id>/g)]) {
                        clearReplayBg(m[1]);
                      }
                    }
                  }
                  if (typeof content === "string" && content.trim()) {
                    replayedUpdates.push({
                      sessionUpdate: "user_message_chunk",
                      content: { type: "text", text: content },
                    });
                  } else if (Array.isArray(content)) {
                    for (const block of content) {
                      if (block.type === "text" && block.text) {
                        const clean = stripReplayPromptFraming(block.text);
                        if (!clean.trim()) continue;
                        if (/^\[Request interrupted by user\]/i.test(clean.trim())) continue;
                        // A <task-notification> in a replayed user text block
                        // (the CLI's completion record for a background
                        // command) carries its tool_use_id — drop it.
                        if (/<task-notification>/i.test(clean)) {
                          for (const m of [...clean.matchAll(/<tool-use-id>([^<\s]+)<\/tool-use-id>/g)]) {
                            clearReplayBg(m[1]);
                          }
                        }
                        replayedUpdates.push({
                          sessionUpdate: "user_message_chunk",
                          content: { type: "text", text: clean },
                        });
                      } else if (block.type === "tool_result") {
                        // Same for notifications embedded in a tool_result's
                        // content (e.g. the CLI's pre-resume teardown record
                        // for a background command).
                        const trContent =
                          typeof block.content === "string"
                            ? block.content
                            : Array.isArray(block.content)
                              ? block.content
                                  .map((b: any) => (typeof b === "string" ? b : b?.text ?? ""))
                                  .join("")
                              : "";
                        if (trContent && /<task-notification>/i.test(trContent) && block.tool_use_id) {
                          clearReplayBg(block.tool_use_id);
                        }
                      }
                    }
                  }
                } else if (entry.type === "assistant") {
                  const msg = entry.message;
                  if (!msg) continue;
                  const content = msg.content;
                  // One messageId per replayed assistant message, shared across
                  // its text blocks — mirrors the live path's per-API-call id
                  // so the client groups a resumed message into one bubble.
                  const replayMessageId = `replay_msg_${++replayMessageCounter}`;
                  if (Array.isArray(content)) {
                    for (const block of content) {
                      if (block.type === "text" && block.text) {
                        replayedUpdates.push({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: block.text },
                          messageId: replayMessageId,
                        });
                      } else if (block.type === "tool_use") {
                        // Build the update with the SAME mapper the live path
                        // uses, so a resumed session shows "Read file 'x.ts'"
                        // and the right `kind`/diff content instead of a bare
                        // tool name like "Read".
                        replayedUpdates.push(
                          buildToolCallUpdate(
                            block.id ?? `replay-${Math.random().toString(36).slice(2, 8)}`,
                            block.name ?? "tool",
                            block.input ?? {},
                            store.getCwd(sessionId),
                          ) as any,
                        );
                        // Reconstruct plan state from replayed TaskCreate/Update
                        // tool_use blocks so a reloaded session shows its todo
                        // list (the live path calls handleTaskTool at L2663; the
                        // replay path previously did not, so sessionTodos stayed
                        // empty and no `plan` snapshot reached the client). The
                        // `out` receiver buffers the snapshot instead of emitting
                        // it inline, so it is truncated/ordered with the rest of
                        // the replayed updates (incl. at a compaction marker).
                        const planOut: { snapshot?: any } = {};
                        if (
                          handleTaskTool(
                            sessionId,
                            block.name ?? "",
                            block.input ?? {},
                            planOut,
                          ) &&
                          planOut.snapshot
                        ) {
                          replayedUpdates.push(planOut.snapshot);
                        }
                        // Rehydrate the background-Bash tracker: a replayed
                        // `Bash` tool_use with run_in_background:true is the
                        // same signal the live path uses. It is dropped again
                        // when a later replayed <task-notification> references
                        // its tool_use_id (completion already reported).
                        if (
                          block.name === "Bash" &&
                          block.id &&
                          (block.input ?? {})?.run_in_background === true
                        ) {
                          const cmd =
                            typeof (block.input as any).command === "string"
                              ? (block.input as any).command
                              : "(bash)";
                          registerReplayBg(block.id, cmd);
                        }
                      }
                    }
                  }
                }
              } catch {
                // Skip unparseable lines
              }
            }
            // Emit only the surviving (post-last-compaction) updates in order.
            for (const update of replayedUpdates) {
              await connection.sessionUpdate({ sessionId, update } as any);
            }
            // Mark this session as resume-rehydrated so /ps can tell a resumed
            // session's (possibly legitimately) empty background tracker
            // apart from a fresh session's.
            sessionResumedFromReplay.add(sessionId);
            logger.info(
              `Replay complete for session ${sessionId}` +
                (compactedAtLeastOnce
                  ? ` (truncated at compaction marker; ${replayedUpdates.length} post-compact update(s) emitted)`
                  : ` (${replayedUpdates.length} update(s) emitted)`),
            );
          } else {
            logger.warn(`Transcript not found: ${transcriptPath}`);
          }
        } catch (e) {
          logger.error(`Failed to replay transcript: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

     const configOptions = await buildConfigOptions(store, sessionId);
     const modelOpt = configOptions.find((o: { id?: string }) => o.id === "model");
     if (
       modelOpt?.currentValue &&
       getAcpEndpoints().length > 0 &&
       !store.getConfigOverrides(sessionId)["model"]
     ) {
       store.setConfigOverride(sessionId, "model", modelOpt.currentValue);
     }

     return {
       modes: buildModeState(currentMode),
       configOptions,
        availableCommands: BUILTIN_COMMANDS,
      } as LoadSessionResponse;
    },

    /**
     * Fork a session (ACP `session/fork` — experimental).
     *
     * The conversation history lives in the Claude CLI JSONL transcript at
     * ~/.claude/projects/<encoded-cwd>/<claude-session-id>.jsonl, not in the
     * SessionStore (the store only maps ACP session id → claude session id).
     * Forking therefore means: copy the source transcript to a fresh Claude
     * session UUID and register a new ACP session pointing at the copy. The
     * fork's first prompt resumes (`--resume <new-claude-id>`) from the copy,
     * so subsequent turns append to the branch and leave the original
     * conversation untouched — true branch semantics.
     */
    async unstable_forkSession(
      params: ForkSessionRequest
    ): Promise<ForkSessionResponse> {
      const { sessionId: sourceSessionId } = params;
      logger.info(`Fork request for session ${sourceSessionId}`);

      // Same rehydration leniency as loadSession: the agent is respawned per
      // client session, so the source may not be in this process's map yet.
      if (!store.has(sourceSessionId)) {
        if (typeof params.cwd === "string" && params.cwd) {
          logger.info(
            `Fork source ${sourceSessionId} unknown to this process — rehydrating from cwd ${params.cwd}`
          );
          store.ensure(sourceSessionId, params.cwd, normalizeMcpServers((params as any).mcpServers ?? []));
        } else {
          throw RequestError.resourceNotFound(
            `Session ${sourceSessionId} not found`
          );
        }
      }

      const sourceClaudeId = store.getClaudeSessionId(sourceSessionId);
      const sourceCwd = store.getCwd(sourceSessionId)!;

      // No Claude session mapped yet (the source has had no turns). There is
      // nothing to branch from, but we still produce a valid empty fork so the
      // client gets a new session id rather than an error — matching how a
      // fresh session/new behaves.
      const forkClaudeId = randomUUID();
      if (sourceClaudeId) {
        const { homedir } = await import("node:os");
        const projectDir = `${homedir()}/.claude/projects/${encodeClaudeProjectSlug(sourceCwd)}`;
        const sourcePath = `${projectDir}/${sourceClaudeId}.jsonl`;
        const forkPath = `${projectDir}/${forkClaudeId}.jsonl`;
        try {
          const { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
          if (existsSync(sourcePath)) {
            if (!existsSync(projectDir)) {
              mkdirSync(projectDir, { recursive: true });
            }
            // Copy and rewrite the internal session_id so the CLI accepts
            // --resume <forkClaudeId> (it cross-checks the file name against
            // the session_id field in each line). Without this, the forked
            // transcript still carries the source's UUID internally and the
            // CLI rejects the resume: "not a UUID and does not match any
            // session title" (32-hex forkClaudeId) or "session not found"
            // (dashed UUID mismatch).
            copyFileSync(sourcePath, forkPath);
            const raw = readFileSync(forkPath, "utf-8");
            const lines = raw.split("\n").filter((l) => l.trim());
            const rewritten = lines.map((line) => {
              try {
                const d = JSON.parse(line);
                if (d.session_id === sourceClaudeId) d.session_id = forkClaudeId;
                if (d.sessionId === sourceClaudeId) d.sessionId = forkClaudeId;
                return JSON.stringify(d);
              } catch {
                return line;
              }
            });
            writeFileSync(forkPath, rewritten.join("\n"));
            logger.info(
              `Forked transcript: ${sourceClaudeId}.jsonl → ${forkClaudeId}.jsonl (${sourceCwd})`
            );
          } else {
            // Source transcript not on disk (e.g. compaction wiped it, or it
            // lives on a different host). The fork starts empty; the mapping
            // below still lets the fork diverge from the source's future turns.
            logger.warn(
              `Fork source transcript not found at ${sourcePath}; fork starts empty`
            );
          }
        } catch (e) {
          logger.error(
            `Failed to copy transcript for fork: ${e instanceof Error ? e.message : String(e)}`
          );
        }
      }

      // Register a new ACP session bound to the fork's Claude session id. Use
      // the source's cwd unless the client explicitly overrode it.
      const forkCwd =
        typeof params.cwd === "string" && params.cwd ? params.cwd : sourceCwd;
      const forkAcpId = generateSessionId();
      store.create(forkAcpId, forkCwd, normalizeMcpServers((params as any).mcpServers ?? []));
      store.setClaudeSessionId(forkAcpId, forkClaudeId);

      logger.info(
        `Forked session ${sourceSessionId} → ${forkAcpId} (claude ${forkClaudeId})`
      );

      return {
        sessionId: forkAcpId,
        modes: buildModeState(store.getMode(sourceSessionId) ?? DEFAULT_MODE),
        configOptions: await buildConfigOptions(store, forkAcpId),
      } as ForkSessionResponse;
    },

    async listSessions(
      params: ListSessionsRequest
    ): Promise<ListSessionsResponse> {
      const cwd = params.cwd ?? undefined;
      const storeSessions = store.listAll(cwd);

      // Merge in CLI-spawned transcripts (sessions started from the `claude`
      // CLI, not through ACP). The Claude CLI has no app-server RPC, so these
      // are enumerated from ~/.claude/projects/<encoded-cwd>/*.jsonl — the
      // same transcripts loadSession already replays. Dedupe by Claude
      // session UUID: an ACP session that already maps to a Claude UUID
      // suppresses the raw-transcript copy so the conversation is listed once.
      const cliSessions = await listCliTranscriptSessions(cwd);
      const coveredClaudeIds = new Set(
        storeSessions
          .map((s) => s.claudeSessionId)
          .filter((id): id is string => Boolean(id))
      );
      const merged = [
        ...storeSessions,
        ...cliSessions.filter((s) => !coveredClaudeIds.has(s.sessionId)),
      ];
      // Sort by updatedAt descending (most recent first), matching the store's
      // ordering, so merged CLI sessions interleave by activity rather than
      // appearing only after every ACP session.
      merged.sort((a, b) => {
        const at = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const bt = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        return bt - at;
      });
      // Strip the internal claudeSessionId field before returning — it is not
      // part of the ACP wire type.
      const sessions = merged.map(({ claudeSessionId: _omit, ...rest }) => rest);
      return { sessions };
    },

    async setSessionMode(
      params: SetSessionModeRequest
    ): Promise<SetSessionModeResponse> {
      const { sessionId, modeId } = params;

      if (!store.has(sessionId)) {
        throw RequestError.resourceNotFound(
          `Session ${sessionId} not found`
        );
      }

      // Route through applyModeChange so the legacy set_mode path also syncs the
      // runner's --permission-mode and flips the collaboration picker in
      // lockstep — previously it only wrote store.mode + emitted
      // current_mode_update, leaving the runner on the previous turn's flags.
      await applyModeChange(sessionId, connection, store, runner, modeId);

      return {};
    },

    async setSessionConfigOption(
      params: SetSessionConfigOptionRequest
    ): Promise<SetSessionConfigOptionResponse> {
      const { sessionId, configId } = params as any;

      if (!store.has(sessionId)) {
        throw RequestError.resourceNotFound(
          `Session ${sessionId} not found`
        );
      }

      const value = (params as any).value;

      // The mode picker (configId "mode") and the collaboration picker
      // (configId "collaboration_mode") are the two halves of plan mode and must
      // flip in lockstep, AND both must harden the runner's spawn flag so the
      // next claude -p process picks up --permission-mode plan. Routing both
      // through applyModeChange keeps a single source of truth (store.mode) that
      // persists across restarts (setMode persists to disk; setConfigOverride
      // would write configOverrides["mode"], which nothing reads back, so the
      // picker would reset to the default after restart), syncs the runner
      // immediately, and emits both current_mode_update + config_option_update.
      if (configId === "mode") {
        await applyModeChange(sessionId, connection, store, runner, String(value));
      } else if (configId === COLLABORATION_MODE_CONFIG_ID) {
        // Collaboration mode is the prompt-level half of plan mode; map it to
        // the permission mode the runner enforces (plan → read-only, default →
        // the session's previous non-read-only mode so we don't silently downgrade
        // a full-access session to plain agent).
        const nextCollab = String(value);
        const targetMode =
          nextCollab === PLAN_COLLABORATION_MODE
            ? "read-only"
            : (store.getMode(sessionId) ?? DEFAULT_MODE) === "read-only"
              ? DEFAULT_MODE
              : (store.getMode(sessionId) ?? DEFAULT_MODE);
        // Capture the previous collaboration mode BEFORE applyModeChange overwrites
        // it, so the mid-turn announcement only fires on a genuine flip.
        const previousCollabMode = sessionCollaborationModes.get(sessionId);
        await applyModeChange(sessionId, connection, store, runner, targetMode);
        // The <collaboration_mode> block is built once, at the START of each
        // turn, from sessionCollaborationModes. A flip made DURING a turn is
        // therefore invisible to the running turn: the model keeps acting under
        // the OLD block already in the transcript, and a bare user-level
        // "you're in Default now" notice cannot override that strong prior.
        //
        // On a genuine flip while a turn is in flight, the DIRECTION decides the
        // carrier — the two spawns enforce differently:
        //
        // • default→plan INTERRUPTS (SIGINT + re-spawn): the running Default
        //   spawn carries --dangerously-skip-permissions, which overrides
        //   --permission-mode plan only at SPAWN time — a running turn keeps
        //   full edit access, so revoking it mid-turn requires a fresh spawn.
        //   The re-prompt carries buildMidTurnModeChangeNotice(true) under the
        //   fresh (now-Plan) block executePrompt prepends, so the model sees
        //   both the authoritative mode declaration AND an explicit "just
        //   switched, do not wait" nudge.
        // • plan→default QUEUES the notice on the steer queue: the running
        //   Plan spawn is ALREADY read-only, so nothing must be revoked — and
        //   SIGINT would truncate the plan summary the model is still
        //   streaming (the killed CLI never writes the partial assistant
        //   message to the resume transcript, so the re-prompt had no plan to
        //   continue from: premature end_turn + cut-off plan). drainSteerQueue
        //   chains a follow-up turn at end_turn with the new mode's flags, and
        //   the model implements with the FULL plan in its transcript.
        //
        // (codex-acp interrupts on plan ENTRY only — same asymmetry.)
        const inFlight =
          runner.isRunning(sessionId) || sessionPromptInFlight.has(sessionId);
        if (shouldAnnounceModeChange(previousCollabMode, nextCollab) && inFlight) {
          const newModeIsPlan = nextCollab === PLAN_COLLABORATION_MODE;
          if (newModeIsPlan) {
            // The re-prompt's notice describes the NEW mode (the one the turn
            // will run in), NOT the previous one.
            // Resolve the same model/effort overrides the running turn used, so
            // the re-prompt does not silently change model or effort.
            const repromptModel = store.getConfigOverrides(sessionId)["model"] as string | undefined;
            const repromptEffort = resolveEffort(store, sessionId);
            logger.info(
              `Session ${sessionId} mode flip ${previousCollabMode ?? "(none)"} → ${nextCollab} ` +
                `with a turn in flight — cancelling and re-prompting with the fresh ` +
                `Plan <collaboration_mode> block.`,
            );
            // SIGINT the running turn and re-prompt with the fresh block.
            //
            // Wait for the re-prompt to actually START the LLM turn (not just be
            // enqueued) before returning, so the client's config_option_update
            // reflects a turn that is genuinely running in the new mode.
            await interruptForPlanMode(sessionId, true, repromptModel, repromptEffort);
            logger.info(`Session ${sessionId} mode-change re-prompt completed`);
          } else if (!cancelledSessions.has(sessionId)) {
            // plan→default: queue the notice (see comment above). Mirror
            // handleSteer's cancel guard: a turn being cancelled discards the
            // queue anyway (drainSteerQueue), and the user pressing Stop means
            // they do not want the implementation turn.
            if (!steerQueues.has(sessionId)) {
              steerQueues.set(sessionId, []);
            }
            const queue = steerQueues.get(sessionId)!;
            // A second flip in the same turn replaces the earlier notice —
            // only the latest mode matters.
            for (let i = queue.length - 1; i >= 0; i -= 1) {
              if (queue[i].text.startsWith("<collaboration_mode>")) {
                queue.splice(i, 1);
              }
            }
            queue.push({ text: buildMidTurnModeChangeNotice(false), images: [] });
            logger.info(
              `Session ${sessionId} mode flip ${previousCollabMode ?? "(none)"} → ${nextCollab} ` +
                `with a turn in flight — queued the Default <collaboration_mode> ` +
                `notice as a steer; the read-only turn keeps streaming and the ` +
                `drain chains the implementation turn at end_turn.`,
            );
          }
        }
      } else {
        // Capture the previous model BEFORE the override is set, so a model
        // switch can re-emit a usage_update with the NEW window. Without this,
        // the webview's context ring keeps showing the old model's size
        // (e.g. 262144 for Qwen3.8-27B) until the next LLM turn fires a fresh
        // usage_update — the user switches to the 1M variant and the ring
        // still reads 262k. usage_update is only sent inside the result-event
        // handler (per turn), so a config change that doesn't start a turn
        // leaves the ring stale.
        const prevModel = store.getConfigOverrides(sessionId)[configId] as string | undefined;
        store.setConfigOverride(sessionId, configId, value);
        logger.info(`Session ${sessionId} config ${configId} set to ${value}`);
        if (configId === "model" && prevModel !== value) {
          reEmitUsageOnModelSwitch(
            sessionId,
            connection,
            store,
            prevModel,
            resolveBackendModel(String(value)),
          );
          applyEndpointEnvToRunner(runner, store, sessionId, String(value));
        }
      }

     // Send config_option_update notification
     const configOptions = await buildConfigOptions(store, sessionId);
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions,
        } as any,
      });

      return { configOptions } as SetSessionConfigOptionResponse;
    },

    async authenticate(
      _params: AuthenticateRequest
    ): Promise<AuthenticateResponse> {
      return {};
    },

    async prompt(params: PromptRequest): Promise<PromptResponse> {
      logger.debug(`prompt params keys: ${JSON.stringify(Object.keys(params))}`);
      const { sessionId, prompt } = params;
      // W3C trace context from the ACP client (vscode-acp sends it as
      // `_meta.traceparent`). It rides ANTHROPIC_CUSTOM_HEADERS into every
      // claude spawn of this turn, so the proxy's span nests under the client's
      // turn span instead of starting a trace of its own. Read here, applied
      // inside executePrompt: prompt() queues work that runs later, and the
      // span must cover the spawns, not the queueing.
      const turnPropagation = promptTurnPropagation(params);

      if (!store.has(sessionId)) {
        throw RequestError.resourceNotFound(
          `Session ${sessionId} not found`
        );
      }

      // Sync the runner's permission mode from the stored session mode BEFORE
      // any spawn in this prompt. A user-initiated picker switch
      // (setSessionMode / setSessionConfigOption) writes both store.mode and
      // the runner, but this sync is the backstop that guarantees the next
      // claude -p spawn gets the stored --permission-mode.
      runner.setSessionPermissionMode(store.getMode(sessionId) ?? DEFAULT_MODE);

      // Fold resource / resource_link into the CLI string. A slash command is
      // detected from the user's text blocks alone: context is prepended, and
      // a leading <ide_selection> would hide "/ps" from parseSlashCommand.
      const prose = promptProse(prompt);
      const merged = promptBlocksToText(prompt);
      let text = prose.trim().startsWith("/") ? prose : merged;

      if (!text.trim()) {
        throw RequestError.invalidParams("Empty prompt text");
      }

      // Extract image content blocks (base64 media) for the multimodal stdin
      // path. When present, the LLM turn below is sent via the Claude CLI's
      // `--input-format=stream-json` protocol so vision-capable models
      // actually receive the pictures. Text-only prompts keep using the
      // `-p <string>` path unchanged (zero behavior change).
      const promptImages = acpImageBlocksToStdinBlocks(prompt);
      const hasImages = promptImages.length > 0;
      if (hasImages) {
        logger.info(
          `Forwarding ${promptImages.length} image(s) to the CLI; a text-only backend is described by the proxy vision-model`,
        );
      }

      // Read-only slash commands (/ps, /status, /skills, /list-agents, and
      // the no-turn subcommands of /goal) are fully serviced by
      // dispatchSlashCommand without touching shared per-session state
      // (sessionTodos, sessionEstimators, the Claude session id, the onEvent
      // closure). They bypass the per-session prompt lock so the result
      // appears immediately — not after the in-flight turn finishes. This
      // branch runs BEFORE the prompt joins sessionPromptLocks, so a
      // handled command returns without ever touching the chain: no entry
      // is left dangling and a later /ps (or any prompt) does not wait on
      // one.
      //
      // CRITICAL: when the command is handled we must RETURN here, not fall
      // through to the serialized path. dispatchSlashCommand is NOT idempotent
      // (e.g. /goal clear|pause mutates sessionGoals and the read-only commands
      // emit a snapshot), and executePrompt re-dispatches the same command a second
      // time. Falling through would double-emit the snapshot (and double-mutate
      // goal state) — and the queued second dispatch is what made a mid-turn
      // command "drain and trigger another turn" after end_turn.
      //
      // When dispatchSlashCommand does NOT handle it (defensive: a /goal
      // subcommand that actually starts a turn, e.g. /goal <objective>), fall
      // through to the serialized path so that turn runs normally.
      const cmd = parseSlashCommand(text);
      if (cmd && isReadOnlyCommand(cmd.name, cmd.rest)) {
        const dispatchResult = await dispatchSlashCommand(sessionId, connection, runner, store, text);
        if (dispatchResult.handled) {
          return { stopReason: "end_turn" };
        }
      }

      // Compute the model/effort overrides here (closure scope) so the
      // plan->exit interrupt in setSessionConfigOption can re-prompt with the
      // same settings.
      const configOverrides = store.getConfigOverrides(sessionId);
      const modelOverride = configOverrides["model"] as string | undefined;
      const effectiveEffort = resolveEffort(store, sessionId);

      // Serialize against any in-flight prompt on this session. See
      // sessionPromptLocks above: the SDK runs concurrent prompt() handlers,
      // so without this a mid-turn /skills (or any second prompt) would race
      // with the active turn. We chain on the lock and run the whole prompt
      // body — slash dispatch, LLM turn, steer drain, auto-compact — once the
      // prior prompt finishes. The lock is keyed by session and always
      // replaced, so it never holds a stale promise across /clear (which
      // resolves quickly and clears per-session state under the lock too).
      // A queued Send Now arrives as this prompt while the previous turn's
      // subagent follow-up may still be on the CLI. Abort that follow-up
      // first. Waiting for it is the "Send Now did nothing until I retyped"
      // failure: the client already submitted the queued text, and this
      // handler was stuck behind the synthetic turn.
      const settleBackgroundTurn = (): Promise<unknown> => {
        if (autoFollowUpPending.has(sessionId) || autoFollowUpActive.has(sessionId)) {
          logger.info(`User prompt preempts auto follow-up for session ${sessionId}`);
          bumpFollowUpEpoch(sessionId);
          if (autoFollowUpActive.has(sessionId)) {
            runner.cancel(sessionId);
            runner.discardLiveSession(sessionId);
          }
        }
        return pendingDrainPromises.get(sessionId) ?? Promise.resolve();
      };
      const prev = (sessionPromptLocks.get(sessionId) ?? Promise.resolve()).then(
        () => settleBackgroundTurn(),
        () => settleBackgroundTurn()
      );
      // Assign this prompt a monotonically-increasing generation for the
      // session. A cancel() latches by generation (the one in flight at cancel
      // time), so a NEW prompt queued behind a cancelled one (a later
      // generation) is not hit by the stale latch in executePrompt's
      // before-start check. See `cancelledGen`.
      const myGen = (promptGenCounter.get(sessionId) ?? 0) + 1;
      promptGenCounter.set(sessionId, myGen);
      const next = prev.then(
        () => executePrompt(sessionId, text, modelOverride, effectiveEffort, promptImages, myGen, turnPropagation),
        () => executePrompt(sessionId, text, modelOverride, effectiveEffort, promptImages, myGen, turnPropagation)
      );
      // Clear the in-flight flag once executePrompt settles (success or failure).
      // If a newer prompt queued behind this one has already re-added the flag
      // by the time this fires, the delete is a harmless no-op on a re-added
      // entry — but ordering (this finally registered before the newer prompt's
      // executePrompt runs) means this clears first, then the newer
      // executePrompt re-adds, so the flag stays accurate. Same guard for
      // inFlightGen: only clear it if it still points at THIS prompt's
      // generation (a newer prompt will have overwritten it).
      next.finally(() => {
        // The turn is over; the next prompt sets its own. Leaving it would let
        // out-of-turn spawns (background summary, goal check) send a stale
        // traceparent, which is a wrong span, not merely a missing one.
        runner.setTurnPropagation(sessionId, undefined);
        sessionPromptInFlight.delete(sessionId);
        if (inFlightGen.get(sessionId) === myGen) {
          inFlightGen.delete(sessionId);
          // A cancel() that arrived AFTER this prompt's turn already ended
          // (end_turn) latches cancelledSessions/cancelledGen but this prompt
          // never cleared them (it took the normal path, not a cancel site).
          // Clear them now if no newer prompt is in flight, so a stale latch
          // doesn't linger and wrongly ignore a later steer or cancel a much
          // later prompt. The generation-scoped before-start check already
          // prevents the stale latch from cancelling a fresh queued prompt;
          // this just prevents the Set/Map entries from sticking around.
          if (!sessionPromptInFlight.has(sessionId)) {
            cancelledSessions.delete(sessionId);
            cancelledGen.delete(sessionId);
          }
        }
      });
      sessionPromptLocks.set(sessionId, next.catch(() => {}));
      // A mid-turn default→plan flip (interruptForPlanMode) SIGINTs this
      // prompt's turn and re-prompts internally. Without this hold, `next`
      // settles the moment the SIGINT lands — the client sees promptEnd and
      // the button flips to Send while the re-prompted turn streams on. When
      // a hold targets THIS generation, resolve with the re-prompt's result
      // instead, so the client-side turn spans the interrupt and Stop keeps
      // working (a session/cancel cancels the re-prompt, which resolves the
      // hold with stopReason "cancelled").
      return next.then((res) => {
        const hold = modeFlipHolds.get(sessionId);
        if (!hold || hold.victimGen !== myGen) return res;
        modeFlipHolds.delete(sessionId);
        logger.info(
          `Session ${sessionId} prompt (gen ${myGen}) held across a mid-turn mode flip — returning the re-prompted turn's result`,
        );
        return hold.result;
      });
    },

    async cancel(params: CancelNotification): Promise<void> {
      logger.info(`Cancel request for session ${params.sessionId}`);
      cancelledSessions.add(params.sessionId);
      // Record which prompt generation this cancel targets — the one currently
      // executing (inFlightGen). A fresh prompt queued behind the cancelled one
      // has a LATER generation, so executePrompt's before-start check (which
      // matches the cancel's target generation against the prompt's own) will
      // not cancel it.
      const targetGen = inFlightGen.get(params.sessionId);
      if (targetGen !== undefined) {
        cancelledGen.set(params.sessionId, targetGen);
      }
      // Discard steers that never reached the model.
      //
      // Claude CLI cannot inject mid-turn, so a steer waits in this queue until
      // the main turn ends (drainSteerQueue). A cancel exits executePrompt BEFORE
      // that drain, so the steer used to survive and was delivered at the end of
      // the NEXT turn — reported as: queue two messages, "Send Now" the second,
      // both bubbles appear, and the last thing the model works on is the first
      // message. drainSteerQueue already states the policy ("Cancellation
      // discards the rest — the user asked to stop"); it only ever applied when a
      // drain was already running.
      //
      // Nothing is lost: vscode-acp keeps the message in its own queue until the
      // agent echoes it, so an undelivered steer drains as an ordinary prompt in
      // its own turn, after the one the user asked for.
      const pendingSteers = steerQueues.get(params.sessionId);
      if (pendingSteers && pendingSteers.length > 0) {
        logger.info(
          `Cancel: discarding ${pendingSteers.length} undelivered steer(s) for session ${params.sessionId}`,
        );
        pendingSteers.length = 0;
      }
      // Cancel: discard undelivered steers (already handled above) so a
      // cancelled turn does not start a follow-up for them after settle.
      // Drop the live CLI too. A result line clears the SIGTERM timer and
      // leaves the process up; the next session/prompt (Send Now) then
      // writes into that interrupted process and the queued text never runs.
      bumpFollowUpEpoch(params.sessionId);
      runner.cancel(params.sessionId);
      runner.discardLiveSession(params.sessionId);
    },

    /**
     * Handle custom (non-standard) ACP notifications.
     * The SDK's AgentSideConnection dispatches unknown notification methods here.
     * Used for session/steer and session/stop.
     */
    async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
      if (method === "session/steer") {
        return handleSteer(params as { sessionId: string; text: string; images?: ReadonlyArray<{ type: string; data?: unknown; mimeType?: string | null }> });
      }
      if (method === "session/steer-remove") {
        return handleSteerRemove(params as { sessionId: string; text: string });
      }
      // `session/stop`: the host's "kill background processes" notification
      // (Codex/Codex-ACP handle it to terminate spawned long-running processes
      // WITHOUT interrupting the active turn). The Claude CLI has no separate
      // background-process pool — its subprocess IS the turn, and stopping the
      // turn is `session/cancel`'s job. Acknowledge as a no-op so the host's
      // Stop path (which sends session/stop + session/cancel) doesn't log a
      // spurious "Unknown notification method: session/stop" warning.
      if (method === "session/stop") {
        const sessionId = (params as { sessionId?: string })?.sessionId;
        logger.info(`session/stop for session ${sessionId ?? "(none)"} — no separate background processes to stop (Claude CLI subprocess is the turn); no-op`);
        return;
      }
      logger.warn(`Unknown notification method: ${method}`);
    },

    /**
     * Handle ACP extension *requests* (vs. notifications). Currently supports
     * `_codex/session/goal_control` — the goal chip's pause/clear buttons in
     * vscode-acp send this as a request (SessionManager.goalControl), not a
     * notification, so without an extMethod handler the SDK falls through to
     * method-not-found and the buttons are dead. Mirrors pi-acp's handler:
     * mutate the same sessionGoals entry the /goal slash command owns, then
     * republish the snapshot so the chip re-renders. Unknown methods are a
     * no-op (return {}) so probing clients don't break.
     */
    async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (method === "_codex/session/goal_control") {
        const sessionId = params.sessionId as string;
        const action = params.action as string;
        const goal = sessionGoals.get(sessionId);
        if (action === "pause" && goal) {
          goal.paused = true;
          goal.pausedAt = Date.now();
          await publishGoalSnapshot(sessionId, connection);
        } else if (action === "clear" && goal) {
          sessionGoals.delete(sessionId);
          await publishGoalSnapshot(sessionId, connection);
        }
        return {};
      }
      // Unknown extension method — no-op rather than throw, matching pi-acp.
      return {};
    },
  };
}
