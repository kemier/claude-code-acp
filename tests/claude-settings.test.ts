// Tests for reading Claude Code CLI's own settings.
//
// Claude Code applies the `env` block of its settings files to its own process,
// and that block wins over inherited environment variables. The ACP process is
// the parent that spawns `claude`, so it never inherits those values — it has to
// read them. Without this, the ACP layer would compute its auto-compact
// threshold from different configuration than the CLI, and whichever fired
// first would win while the other silently never ran.
//
// Only the project layers are exercised directly here: the user layer lives at
// ~/.claude/settings.json, which these tests must not touch. Assertions use
// keys unique to this file so a real user settings file cannot affect them.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAcpEndpoints,
  getAvailableModelsFromSettings,
  getClaudeEnv,
  getDefaultEffortFromSettings,
  getDefaultEndpointId,
  getDefaultModelFromSettings,
  buildEndpointSpawnEnv,
  buildClientIdentityEnv,
  findAcpEndpoint,
  loadClaudeSettingsEnv,
  clearClaudeSettingsCache,
  resolveBackendModel,
  resolveModelAlias,
  MODEL_ENV_KEYS,
  AVAILABLE_MODELS_ENV_KEY,
} from "../src/claude-settings.js";

/** Key names unique to this test, so real settings files can't collide. */
const KEY = "ACP_TEST_ONLY_SETTING";
const KEY2 = "ACP_TEST_ONLY_SECOND";

let projectDir: string;
let userSettingsDir: string;
let savedProjectDir: string | undefined;
let savedSettingsDir: string | undefined;

function writeProjectSettings(file: string, settings: unknown): void {
  const dir = join(projectDir, ".claude");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), JSON.stringify(settings));
  clearClaudeSettingsCache(); // settings are cached after first read
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "acp-settings-test-"));
  // Isolate the user-layer settings file from the developer's real
  // ~/.claude/settings.json. CLAUDE_SETTINGS_DIR redirects settingsPaths() to
  // this empty throwaway dir so a real user file (which may set
  // ANTHROPIC_MODEL etc.) cannot leak into the assertions below.
  userSettingsDir = mkdtempSync(join(tmpdir(), "acp-settings-user-"));
  savedProjectDir = process.env.CLAUDE_PROJECT_DIR;
  savedSettingsDir = process.env.CLAUDE_SETTINGS_DIR;
  process.env.CLAUDE_PROJECT_DIR = projectDir;
  process.env.CLAUDE_SETTINGS_DIR = userSettingsDir;
  delete process.env[KEY];
  delete process.env[KEY2];
  clearClaudeSettingsCache();
});

afterEach(() => {
  if (savedProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = savedProjectDir;
  if (savedSettingsDir === undefined) delete process.env.CLAUDE_SETTINGS_DIR;
  else process.env.CLAUDE_SETTINGS_DIR = savedSettingsDir;
  delete process.env[KEY];
  delete process.env[KEY2];
  clearClaudeSettingsCache();
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(userSettingsDir, { recursive: true, force: true });
});

describe("reading the settings env block", () => {
  it("reads a value from project settings", () => {
    writeProjectSettings("settings.json", { env: { [KEY]: "196608" } });
    expect(getClaudeEnv(KEY)).toBe("196608");
  });

  it("lets settings override the inherited environment", () => {
    // This is the CLI's behaviour: exporting a variable in the shell does not
    // beat settings.json, so predicting what the CLI will do means preferring
    // the settings value.
    process.env[KEY] = "from-shell";
    writeProjectSettings("settings.json", { env: { [KEY]: "from-settings" } });
    expect(getClaudeEnv(KEY)).toBe("from-settings");
  });

  it("falls back to the environment when settings do not define the key", () => {
    process.env[KEY] = "from-shell";
    writeProjectSettings("settings.json", { env: { [KEY2]: "other" } });
    expect(getClaudeEnv(KEY)).toBe("from-shell");
  });

  it("returns undefined when neither source defines the key", () => {
    writeProjectSettings("settings.json", { env: {} });
    expect(getClaudeEnv(KEY)).toBeUndefined();
  });

  it("gives settings.local.json precedence over settings.json", () => {
    writeProjectSettings("settings.json", { env: { [KEY]: "shared" } });
    writeProjectSettings("settings.local.json", { env: { [KEY]: "local" } });
    expect(getClaudeEnv(KEY)).toBe("local");
  });
});

describe("tolerating bad input", () => {
  it("ignores a malformed settings file rather than throwing", () => {
    const dir = join(projectDir, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), "{ this is not json");
    clearClaudeSettingsCache();
    expect(() => loadClaudeSettingsEnv()).not.toThrow();
    process.env[KEY] = "fallback";
    expect(getClaudeEnv(KEY)).toBe("fallback");
  });

  it("ignores a missing env block", () => {
    writeProjectSettings("settings.json", { hooks: {} });
    expect(() => loadClaudeSettingsEnv()).not.toThrow();
    expect(getClaudeEnv(KEY)).toBeUndefined();
  });

  it("skips non-string values instead of coercing them", () => {
    // Claude Code only supports strings here; coercing would make the ACP layer
    // honor a setting the CLI itself would reject.
    writeProjectSettings("settings.json", {
      env: { [KEY]: 196608, [KEY2]: "196608" },
    });
    expect(getClaudeEnv(KEY)).toBeUndefined();
    expect(getClaudeEnv(KEY2)).toBe("196608");
  });

  it("survives a missing project directory", () => {
    process.env.CLAUDE_PROJECT_DIR = join(projectDir, "does-not-exist");
    clearClaudeSettingsCache();
    expect(() => loadClaudeSettingsEnv()).not.toThrow();
  });
});

describe("caching", () => {
  it("caches after the first read", () => {
    writeProjectSettings("settings.json", { env: { [KEY]: "first" } });
    expect(getClaudeEnv(KEY)).toBe("first");
    // Change the file without clearing the cache — the old value must persist,
    // so repeated lookups don't hit the filesystem on every token calculation.
    const dir = join(projectDir, ".claude");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ env: { [KEY]: "second" } }));
    expect(getClaudeEnv(KEY)).toBe("first");
  });

  it("picks up changes after the cache is cleared", () => {
    writeProjectSettings("settings.json", { env: { [KEY]: "first" } });
    expect(getClaudeEnv(KEY)).toBe("first");
    writeProjectSettings("settings.json", { env: { [KEY]: "second" } });
    expect(getClaudeEnv(KEY)).toBe("second");
  });
});

describe("model picker from settings", () => {
  // getAvailableModelsFromSettings / getDefaultModelFromSettings resolve model
  // ids via getClaudeEnv, which falls back to process.env when the settings env
  // block is silent. The developer's real environment commonly sets
  // ANTHROPIC_SMALL_FAST_MODEL (and other ANTHROPIC_DEFAULT_*_MODEL keys), so
  // scrubbing only ANTHROPIC_MODEL / CLAUDE_ACP_MODEL is not enough — those
  // sibling keys would leak in and pollute the picker. Save and clear every
  // model-naming env key for the duration of this suite.
  const savedEnv: Record<string, string | undefined> = {};
  const allModelKeys = [...MODEL_ENV_KEYS, AVAILABLE_MODELS_ENV_KEY];

  afterEach(() => {
    for (const k of allModelKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clearClaudeSettingsCache();
  });

  beforeEach(() => {
    for (const k of allModelKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    clearClaudeSettingsCache();
  });

  it("lists unique models from ANTHROPIC_*_MODEL keys", () => {
    writeProjectSettings("settings.json", {
      env: {
        ANTHROPIC_MODEL: "LongCat-2.0",
        ANTHROPIC_SMALL_FAST_MODEL: "LongCat-2.0",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "LongCat-2.0",
      },
    });
    expect(getAvailableModelsFromSettings().map((m) => m.id)).toEqual(["LongCat-2.0"]);
    expect(getDefaultModelFromSettings()).toBe("LongCat-2.0");
  });

  it("resolves top-level model alias via ANTHROPIC_DEFAULT_*_MODEL", () => {
    writeProjectSettings("settings.json", {
      model: "opus",
      env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "LongCat-2.0" },
    });
    expect(resolveModelAlias("opus")).toBe("LongCat-2.0");
    expect(getDefaultModelFromSettings()).toBe("LongCat-2.0");
    expect(getAvailableModelsFromSettings().map((m) => m.id)).toEqual(["LongCat-2.0"]);
  });

  it("honors CLAUDE_ACP_AVAILABLE_MODELS when set", () => {
    writeProjectSettings("settings.json", {
      env: {
        ANTHROPIC_MODEL: "glm-5.2",
        CLAUDE_ACP_AVAILABLE_MODELS: "glm-5.2, Qwen3-Coder, deepseek-v4-pro",
      },
    });
    expect(getAvailableModelsFromSettings().map((m) => m.id)).toEqual([
      "glm-5.2",
      "Qwen3-Coder",
      "deepseek-v4-pro",
    ]);
  });

  it("reads effortLevel from settings", () => {
    writeProjectSettings("settings.json", {
      effortLevel: "high",
      env: { ANTHROPIC_MODEL: "LongCat-2.0" },
    });
    expect(getDefaultEffortFromSettings()).toBe("high");
  });

  it("throws when no model is configured", () => {
    writeProjectSettings("settings.json", { env: {} });
    expect(() => getDefaultModelFromSettings()).toThrow(/No model configured/);
    expect(() => getAvailableModelsFromSettings()).toThrow(/No models configured/);
  });

  it("parses acpEndpoints and resolves picker values to backend models", () => {
    const savedBase = process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_BASE_URL;
    try {
      writeProjectSettings("settings.json", {
        env: { ANTHROPIC_AUTH_TOKEN: "tok" },
        acpEndpoints: [
          {
            id: "strata-windows",
            name: "qwen (Windows)",
            model: "qwen3.8-flash-next-coder-iq1_m",
            baseUrl: "http://192.168.124.20:8080/",
          },
          {
            id: "strata-ubuntu",
            name: "qwen (Ubuntu)",
            model: "qwen3.8-flash-next-coder-iq1_m",
            baseUrl: "http://192.168.124.14:8080",
          },
        ],
      });
      const eps = getAcpEndpoints();
      expect(eps.map((e) => e.id)).toEqual(["strata-windows", "strata-ubuntu"]);
      expect(eps[0].baseUrl).toBe("http://192.168.124.20:8080");
      expect(findAcpEndpoint("strata-ubuntu")?.name).toBe("qwen (Ubuntu)");
      expect(resolveBackendModel("strata-windows")).toBe("qwen3.8-flash-next-coder-iq1_m");
      expect(resolveBackendModel("plain-model")).toBe("plain-model");
      expect(getDefaultModelFromSettings()).toBe("qwen3.8-flash-next-coder-iq1_m");
      expect(getDefaultEndpointId()).toBe("strata-windows");
      expect(buildEndpointSpawnEnv("strata-ubuntu")).toEqual({
        ANTHROPIC_BASE_URL: "http://192.168.124.14:8080",
        ANTHROPIC_MODEL: "qwen3.8-flash-next-coder-iq1_m",
      });
      expect(buildEndpointSpawnEnv("not-an-endpoint")).toBeNull();
    } finally {
      if (savedBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = savedBase;
    }
  });

  it("prefers acpEndpoint matching leftover ANTHROPIC_BASE_URL as default", () => {
    writeProjectSettings("settings.json", {
      env: { ANTHROPIC_BASE_URL: "http://192.168.124.14:8080" },
      acpEndpoints: [
        {
          id: "strata-windows",
          name: "Win",
          model: "m",
          baseUrl: "http://192.168.124.20:8080",
        },
        {
          id: "strata-ubuntu",
          name: "Ubu",
          model: "m",
          baseUrl: "http://192.168.124.14:8080",
        },
      ],
    });
    expect(getDefaultEndpointId()).toBe("strata-ubuntu");
  });

  it("reads settings.json that starts with a UTF-8 BOM", () => {
    const dir = join(projectDir, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      "\uFEFF" + JSON.stringify({ env: { [KEY]: "from-bom" } }),
    );
    clearClaudeSettingsCache();
    expect(getClaudeEnv(KEY)).toBe("from-bom");
  });
});


describe("buildClientIdentityEnv", () => {
  // Isolate from the developer's real ~/.config/langfuse/env and shell keys.
  const SAVED: Record<string, string | undefined> = {};
  const KEYS = [
    "LANGFUSE_PUBLIC_KEY",
    "LANGFUSE_SECRET_KEY",
    "LANGFUSE_HOST",
    "CLAUDE_ACP_CLIENT_ID",
    "CLAUDE_ACP_LANGFUSE_ENV_FILE",
  ];
  beforeEach(() => {
    for (const k of KEYS) {
      SAVED[k] = process.env[k];
      delete process.env[k];
    }
    // Point the env-file loader at a path that cannot exist: every test in
    // this block then runs with file-based credentials disabled unless it
    // explicitly writes one.
    process.env.CLAUDE_ACP_LANGFUSE_ENV_FILE = join(projectDir, "no-such-env");
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (SAVED[k] === undefined) delete process.env[k];
      else process.env[k] = SAVED[k];
    }
  });

  it("always emits the attribution header, newline-separated", () => {
    const env = buildClientIdentityEnv();
    const headers = env.ANTHROPIC_CUSTOM_HEADERS;
    expect(headers).toBeDefined();
    const lines = headers!.split("\n");
    expect(lines[0]).toBe("X-Client-Name: claude-code-acp");
    expect(lines[1]).toMatch(/^X-Client-Id: [0-9a-f]{8}$/);
    // No Langfuse credentials → no telemetry keys at all.
    expect(Object.keys(env).some((k) => k.startsWith("OTEL_"))).toBe(false);
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined();
  });

  it("honours a safe CLAUDE_ACP_CLIENT_ID and rejects unsafe ones", () => {
    process.env.CLAUDE_ACP_CLIENT_ID = "test0001";
    expect(buildClientIdentityEnv().ANTHROPIC_CUSTOM_HEADERS).toContain(
      "X-Client-Id: test0001",
    );
    process.env.CLAUDE_ACP_CLIENT_ID = "bad/id";
    expect(buildClientIdentityEnv().ANTHROPIC_CUSTOM_HEADERS).toMatch(
      /^X-Client-Name: claude-code-acp\nX-Client-Id: [0-9a-f]{8}$/,
    );
  });

  it("emits Langfuse telemetry env when both keys resolve", () => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-test";
    process.env.LANGFUSE_HOST = "http://127.0.0.1:3000";
    const env = buildClientIdentityEnv();
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");
    expect(env.OTEL_METRICS_EXPORTER).toBe("otlp");
    // Langfuse v4 (events_only) has no OTLP logs route — logs stay off.
    expect(env.OTEL_LOGS_EXPORTER).toBe("none");
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
      "http://127.0.0.1:3000/api/public/otel",
    );
    const token = Buffer.from("pk-lf-test:sk-lf-test").toString("base64");
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toContain(`Authorization=Basic ${token}`);
    // Attribution still present alongside telemetry.
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toContain("X-Client-Name: claude-code-acp");
  });

  it("reads credentials from the env file when the shell has none", () => {
    const file = join(projectDir, "langfuse-env");
    writeFileSync(
      file,
      "LANGFUSE_PUBLIC_KEY=pk-lf-file\nLANGFUSE_SECRET_KEY=sk-lf-file\nLANGFUSE_HOST=https://lf.example.com\n",
    );
    process.env.CLAUDE_ACP_LANGFUSE_ENV_FILE = file;
    const env = buildClientIdentityEnv();
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
      "https://lf.example.com/api/public/otel",
    );
  });

  // The adapter's child is the real `claude` CLI, a closed binary: we cannot
  // teach it to forward TRACEPARENT, but we do own ANTHROPIC_CUSTOM_HEADERS,
  // which it sends verbatim. This is the only path the editor's trace context
  // has into the proxy request.
  it("appends per-turn trace context to the custom headers", () => {
    const env = buildClientIdentityEnv({
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      "x-session-id": "sess-1",
    });
    const lines = env.ANTHROPIC_CUSTOM_HEADERS!.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toBe(
      "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );
    expect(lines[3]).toBe("x-session-id: sess-1");
  });

  it("drops a header value that would split into a second header", () => {
    // The CLI splits on newlines only, so a newline in a value silently
    // injects a header — a header-injection shape, not just a format bug.
    const env = buildClientIdentityEnv({
      traceparent: "00-aa-00-01\nx-evil: 1",
      "x-session-id": "",
    });
    expect(env.ANTHROPIC_CUSTOM_HEADERS).not.toContain("x-evil");
    expect(env.ANTHROPIC_CUSTOM_HEADERS).not.toContain("x-session-id");
    expect(env.ANTHROPIC_CUSTOM_HEADERS!.split("\n")).toHaveLength(2);
  });

  it("stays silent when only one key is set", () => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-half";
    const env = buildClientIdentityEnv();
    expect(Object.keys(env).some((k) => k.startsWith("OTEL_"))).toBe(false);
  });
});
