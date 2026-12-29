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

  test("documents the shared /2 estimate and carries no stale / 4 estimate comment", () => {
    expect(exampleConfig).toContain("ceil(inbound JSON bytes / 2)");
    expect(exampleConfig).not.toContain("/ 4");
  });

  test("documents the optional blockedModels canonical-id blocklist", () => {
    expect(exampleConfig).toContain('"blockedModels"');
    expect(exampleConfig).toContain("canonical");
  });

  test("docs/deploy-notes.md scaffold exists with a Milestone 1 entry", () => {
    expect(existsSync("docs/deploy-notes.md")).toBe(true);
    const notes = readFileSync("docs/deploy-notes.md", "utf8");
    expect(notes).toContain("Milestone 1");
  });
});
