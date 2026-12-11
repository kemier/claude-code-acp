import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Cross-process trace propagation, round-tripped against the real senders.
 *
 * The values travel agent -> headers -> proxy with no test seam in between, so
 * the contract is pinned from both ends:
 *   - the shape vscode-acp sends (`_meta`), and
 *   - the shape this adapter must produce (`ANTHROPIC_CUSTOM_HEADERS` lines).
 *
 * Reading the client's source is deliberate: the two repos have no shared
 * dependency to import, and a silent drift (renamed `_meta` key) would show up
 * only as "traces stopped lining up" weeks later.
 */
const CLIENT_OTEL = join(__dirname, "..", "..", "vscode-acp", "src", "utils", "OtelTrace.ts");

describe("turn propagation contract", () => {
  it("the traceparent this adapter parses is the one the client emits", () => {
    let source: string;
    try {
      source = readFileSync(CLIENT_OTEL, "utf8");
    } catch {
      // Sibling checkout absent (CI, packaged install): nothing to compare.
      return;
    }
    // vscode-acp builds `00-<traceId>-<spanId>-<flags>` with lowercase hex.
    expect(source).toContain("`00-${sc.traceId}-${sc.spanId}-${flags}`");
    // ...and names the keys this adapter reads out of `_meta`.
    expect(source).toContain("meta.traceparent");
    expect(source).toContain("meta.sessionId");
  });

  it("a v00 traceparent survives the env-var round trip as header lines", async () => {
    const { buildClientIdentityEnv } = await import("../src/claude-settings.js");
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const headers = buildClientIdentityEnv({ traceparent })["ANTHROPIC_CUSTOM_HEADERS"]!.split("\n");
    const parsed = headers
      .map((line) => line.split(/:\s*/, 2))
      .find(([name]) => name === "traceparent");
    expect(parsed?.[1]).toBe(traceparent);
    // Still a legal W3C header after the trip through a newline-joined env var.
    expect(parsed?.[1]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  });
});
