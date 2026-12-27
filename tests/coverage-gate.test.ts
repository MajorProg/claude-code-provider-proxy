/**
 * Coverage-gate self-check tests (hermetic, pure): the gate's lcov parsing and
 * allowlist-staleness logic. The gate itself is a script (not under src/), so
 * it is excluded from the 100% coverage metric, but its self-check is real
 * logic that prevents stale line masks from hiding regressions.
 */
import { describe, expect, test } from "bun:test";
import {
  type AllowEntry,
  compact,
  evaluateAllowlist,
  expandLines,
  parseLcov,
} from "../scripts/coverage-gate.ts";

function lcov(
  files: Record<string, { covered: number[]; uncovered: number[]; fnf: number; fnh: number }>,
): string {
  const lines: string[] = [];
  for (const [file, spec] of Object.entries(files)) {
    lines.push(`SF:${file}`);
    for (const ln of spec.covered) lines.push(`DA:${ln},1`);
    for (const ln of spec.uncovered) lines.push(`DA:${ln},0`);
    lines.push(`LF:${spec.covered.length + spec.uncovered.length}`);
    lines.push(`LH:${spec.covered.length}`);
    lines.push(`FNF:${spec.fnf}`);
    lines.push(`FNH:${spec.fnh}`);
    lines.push("end_of_record");
  }
  return `${lines.join("\n")}\n`;
}

describe("parseLcov", () => {
  test("collects covered/uncovered lines and function counts per file", () => {
    const records = parseLcov(
      lcov({ "src/a.ts": { covered: [1, 2, 4], uncovered: [3], fnf: 5, fnh: 4 } }),
    );
    const rec = records.get("src/a.ts");
    expect(rec).toBeDefined();
    expect(rec?.coveredLines).toEqual([1, 2, 4]);
    expect(rec?.uncoveredLines).toEqual([3]);
    expect(rec?.fnf).toBe(5);
    expect(rec?.fnh).toBe(4);
    expect(rec?.lh).toBe(3);
    expect(rec?.lf).toBe(4);
  });
});

describe("expandLines / compact", () => {
  test("expands compact specs including ranges", () => {
    expect([...expandLines("1,3-5,9")]).toEqual([1, 3, 4, 5, 9]);
    expect([...expandLines("")]).toEqual([]);
  });

  test("compacts sorted lists into ranges", () => {
    expect(compact([1, 2, 3, 5, 9, 10])).toBe("1-3,5,9-10");
    expect(compact([])).toBe("-");
  });
});

describe("evaluateAllowlist (stale-mask self-check)", () => {
  const records = parseLcov(
    lcov({
      "src/a.ts": { covered: [1, 3], uncovered: [2, 4, 5], fnf: 10, fnh: 8 },
    }),
  );

  test("an entry whose lines are all still uncovered with matching funcs is valid", () => {
    const entries: AllowEntry[] = [{ file: "src/a.ts", lines: "2,4-5", funcs: 2, reason: "x" }];
    expect(evaluateAllowlist(entries, records)).toEqual([]);
  });

  test("flags an allowlisted line that is now covered", () => {
    const entries: AllowEntry[] = [{ file: "src/a.ts", lines: "2,3", reason: "x" }];
    const stale = evaluateAllowlist(entries, records);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.coveredLines).toEqual([3]);
    expect(stale[0]?.nonexecutableLines).toEqual([]);
  });

  test("flags an allowlisted line absent from the report (line drift)", () => {
    const entries: AllowEntry[] = [{ file: "src/a.ts", lines: "2,99", reason: "x" }];
    const stale = evaluateAllowlist(entries, records);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.nonexecutableLines).toEqual([99]);
  });

  test("flags a funcs allowance that exceeds the actual uncovered function count", () => {
    const entries: AllowEntry[] = [{ file: "src/a.ts", lines: "2", funcs: 3, reason: "x" }];
    const stale = evaluateAllowlist(entries, records);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.excessFuncs).toBe(1);
  });

  test("flags an entry for a file absent from the lcov report", () => {
    const entries: AllowEntry[] = [{ file: "src/gone.ts", lines: "1", reason: "x" }];
    const stale = evaluateAllowlist(entries, records);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.fileMissing).toBe(true);
  });

  test("flags an entry that permits neither lines nor functions", () => {
    const entries: AllowEntry[] = [{ file: "src/a.ts", reason: "x" }];
    const stale = evaluateAllowlist(entries, records);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.coveredLines).toEqual([]);
    expect(stale[0]?.nonexecutableLines).toEqual([]);
    expect(stale[0]?.excessFuncs).toBe(0);
  });
});
