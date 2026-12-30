/**
 * config.example.jsonc documentation guards (Task 1.4 / R13):
 * the shipped example must still parse/load with no env vars, must document
 * the ONE shared token estimate (`estimateInputTokensFromBytes`:
 * `ceil(bytes / 2) × 1.1` — never the stale `/ 4` prose), and must document
 * the optional `blockedModels` canonical-id blocklist.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";

const exampleConfig = readFileSync("config.example.jsonc", "utf8");

describe("config.example.jsonc (Task 1.4)", () => {
  test("parses and loads with no env vars (missing info degrades, never crashes)", async () => {
    const cfg = await loadConfig("config.example.jsonc", {});
    expect(cfg.primaryRegion).toBe("us");
    expect(cfg.inboundAuth.ephemeralKey).toBe(true);
  });

  test("activates the admin block when ADMIN_KEY_FILE is set; degrades without it", async () => {
    const cfg = await loadConfig("config.example.jsonc", {
      PROXY_INBOUND_KEY_FILE: "secrets/proxy_inbound_key",
      ADMIN_KEY_FILE: "secrets/admin_key",
    });
    expect(cfg.admin).toEqual({
      port: 8788,
      keys: [{ label: "admin", secret: { kind: "file", path: "secrets/admin_key" } }],
    });
    expect(cfg.loadWarnings).toBeUndefined();

    const degraded = await loadConfig("config.example.jsonc", {});
    expect(degraded.admin).toBeUndefined();
    expect(degraded.loadWarnings).toContain("admin_keys_unusable:ADMIN_KEY_FILE");
  });

  test("shipped example keeps every logging capture module off (R21)", async () => {
    const cfg = await loadConfig("config.example.jsonc", {});
    expect(cfg.logging.capture).toEqual({
      systemPrompts: false,
      chatTurns: false,
      upstreamErrors: false,
    });
    expect(exampleConfig).toContain(
      '"capture": { "systemPrompts": false, "chatTurns": false, "upstreamErrors": false }',
    );
  });

  test("documents the shared /2 estimate and carries no stale / 4 estimate comment", () => {
    expect(exampleConfig).toContain("ceil(inbound JSON bytes / 2)");
    expect(exampleConfig).not.toContain("/ 4");
  });

  test("documents the optional blockedModels canonical-id blocklist", () => {
    expect(exampleConfig).toContain('"blockedModels"');
    expect(exampleConfig).toContain("canonical");
  });

  test("documents the dual HTTP/HTTPS inference listener mode (server.tlsPort)", () => {
    expect(exampleConfig).toContain("tlsPort");
    expect(exampleConfig).toContain("8789");
  });

  test("docs/deploy-notes.md scaffold exists with a Milestone 1 entry", () => {
    expect(existsSync("docs/deploy-notes.md")).toBe(true);
    const notes = readFileSync("docs/deploy-notes.md", "utf8");
    expect(notes).toContain("Milestone 1");
  });

  test("AGENTS.md documents the M1 config surface and deploy notes record a Docs line", () => {
    const agents = readFileSync("AGENTS.md", "utf8");
    expect(agents).toContain("${NAME_FILE}");
    expect(agents).toContain("${NAME_FILE:-");
    expect(agents).toContain("credentialFile");
    expect(agents).toContain("keyFile");
    expect(agents).toContain("inboundAuth.keys");
    expect(agents).toContain("defaultEffort");
    expect(agents).toContain("blockedModels");
    const notes = readFileSync("docs/deploy-notes.md", "utf8");
    expect(notes).toMatch(/Milestone 1[\s\S]*- \*\*Docs:\*\*/);
    expect(notes).toContain("Tasks 6.1/6.4");
  });
});
