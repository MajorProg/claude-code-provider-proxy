#!/usr/bin/env bun
/**
 * Coverage gate — the invariant that keeps the suite at 100% LINE and FUNCTION
 * coverage for every module under `src/`, so the number can never regress
 * silently. Run it with `bun run test:coverage`.
 *
 * What it does:
 *   1. Runs the FULL `bun test` suite with an lcov report written to a fresh
 *      TEMP directory (never `./coverage` inside the repo).
 *   2. Parses the lcov (`SF:` file, `LF`/`LH` lines, `FNF`/`FNH` functions).
 *   3. Asserts 100% lines and 100% functions for every `.ts` file under `src/`.
 *   4. Asserts THE COMPLETENESS INVARIANT: every `.ts` file under `src/` on disk
 *      must APPEAR in the lcov report. Bun instruments only files that were
 *      LOADED, so a namespace no test imports is simply ABSENT from the report —
 *      which is exactly how `src/logging/writer-worker.ts` once sat unmeasured
 *      while the report still looked complete. A file missing from the report
 *      is a FAILURE, not a pass.
 *   5. Asserts the ALLOWLIST has not gone stale (`evaluateAllowlist`): every
 *      allowlisted line must still be reported COVERED=0, and a `funcs`
 *      allowance must not exceed the file's actual uncovered function count.
 *      Without this check a mask for a line that has since gained coverage —
 *      or a line that drifted to an unrelated statement — would silently hide
 *      a future regression. Stale entries FAIL the gate.
 *   6. Prints a per-file table of anything below 100% or missing, and exits
 *      non-zero (via `process.exitCode`, so buffered output still flushes).
 *
 * The ALLOWLIST below is the only way a line may be excluded, and it is a
 * line-scoped, reason-bearing exception list — never a lowered threshold. A
 * line-scoped entry (rather than a whole-file one) means a NEW uncovered line
 * anywhere in the file still fails the gate; the exemption is exact.
 *
 * Passing `--all` prints the full per-file table (not just failures).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(ROOT, "src");

/** A line-scoped exemption. `lines` is a compact spec: "108,111,114" or
 *  "1655-1751,1758-1761"; omitted means NO line is exempt. `funcs` permits that
 *  many uncovered FUNCTION bodies for the file — needed only where a whole
 *  function owns no executable line of its own (an empty callback, an entrypoint
 *  body), so a line-scoped entry cannot name it (lcov reports function COUNTS,
 *  not which line each lives on). */
export interface AllowEntry {
  readonly file: string;
  readonly lines?: string;
  readonly funcs?: number;
  readonly reason: string;
}

/**
 * The ONLY permitted coverage exceptions. Each entry names exact line numbers
 * (never a threshold) and the verified reason it is genuinely not measurable.
 * Delete an entry the moment its lines become reachable.
 */
const ALLOWLIST: readonly AllowEntry[] = [
  {
    file: "src/http/zip.ts",
    lines: "109",
    reason:
      "The ZIP v2.0 single-entry > 4GiB guard, kept as defense-in-depth before a corrupt " +
      "header could reach an archive. It rejects an entry that would overflow the uint32 " +
      "size fields with a message that NAMES the offending entry — kept because it is " +
      "reachable and reports more usefully than the generic cap below, but exercising it " +
      "needs a multi-GiB in-memory buffer, which no hermetic test should allocate. (The " +
      "former `offset > 4GiB` guard was DELETED as provably unreachable: while " +
      "ZIP_TOTAL_BYTES_LIMIT stays below ZIP_MAX_UINT32 the total cap already bounds the " +
      "local-header offset, so a separate 4GiB offset check can never fire. The 512MiB " +
      "total-bytes cap is now exercised directly by the ZIP tests.)",
  },
  {
    file: "src/cli/claude.ts",
    lines: "245,316",
    reason:
      "Two best-effort chmodSync(0o600) calls — one on the settings backup (backupClaudeSettings) " +
      "and one on the freshly written temp settings file (writeClaudeSettings). POSIX chmod on " +
      "a file the process just created cannot fail in a hermetic test, and the catch exists " +
      "only for non-POSIX filesystems where permissions are unsupported. The writes themselves " +
      "are covered; each swallowed error arm is an OS-portability guard, not testable behaviour.",
  },
  {
    file: "src/cli/env.ts",
    lines: "184",
    reason:
      "Best-effort chmodSync(0o600) on the freshly written .env temp file — POSIX chmod on an " +
      "owned temp file cannot fail hermetically; the catch exists only for non-POSIX " +
      "filesystems where permissions are unsupported.",
  },
  {
    file: "src/cli/index.ts",
    lines: "2101",
    reason:
      "The single `main().then(setExitCode).catch(cliErrorExit)` call inside the " +
      "`import.meta.main` boot guard. import.meta.main is false under bun:test (the module " +
      "is imported, not run as the entrypoint), and a spawned child process does not " +
      "contribute to Bun's in-process line coverage — so the call site itself is the one " +
      "thing no test can execute. BOTH handlers it names are hoisted out into separately " +
      "tested exports instead of inline arrows (cliErrorExit and setExitCode), which is why " +
      "this entry is one line and permits no uncovered function. Everything else in this " +
      "file is exercised in-process: resolveBindIp's no-LAN-interface branch and " +
      "cmdDoctor's matching 'none derivable' arm are covered via the injected " +
      "networkInterfaces() seam, and cmdPing is driven through the real main() dispatch " +
      "with an AbortController plus the pollStatus/sleep seams — including the watcher " +
      "signal threaded into the in-flight poll and the resolved exit code returned from " +
      "main().",
  },
  {
    file: "src/server.ts",
    lines:
      "1445,1491,1576,2129-2131,3056,3060-3062,3064,3066-3072,3074-3080,3083-3096,3099," +
      "3108-3123,3125-3126,3129-3140,3145-3151,3153-3163,3165-3170,3177,3179-3182",
    funcs: 3,
    reason:
      "Line-scoped defensive/child-only guards only: line 1445 rethrows a non-ZipLimitError from " +
      "buildZip (buildZip's only typed failure is ZipLimitError — pass-through for a programming " +
      "error); line 1491 is the dev-sentinel branch's missing-AWS-credentials throw, unreachable " +
      "because resolveBedrockMode only enables the dev sentinel when AWS_ACCESS_KEY_ID + " +
      "AWS_SECRET_ACCESS_KEY are present; line 1576 is the count_tokens exec defense-in-depth " +
      "guard after the plan was already filtered to countTokensPath-capable targets; lines " +
      "2129-2131 are the session-export cumulative byte cap (EXPORT_MAX_TOTAL_BYTES = 512 MiB), " +
      "impractical to allocate in a hermetic test. Lines 3056-3182 are main(), the nested " +
      "reloadRuntime callback, and the import.meta.main boot-guard .catch arrow — the process " +
      "entrypoint is reachable only as a child process (exercised behaviourally in " +
      "tests/server-coverage.test.ts and tests/listener-tls.test.ts), which carries no in-process " +
      "line coverage. The permitted uncovered functions are precisely those child-only functions " +
      "inside this range; every other line of server.ts is exercised in-process and gated by the " +
      "self-check that fails on allowlisted lines that become covered.",
  },
  {
    file: "src/logging/upstream-errors.ts",
    funcs: 2,
    reason:
      "Two empty rejection-handler arrows — `.catch(() => {})` on a best-effort `rm` of the " +
      "temp file in `#writeOne` and of a pruned day directory in `pruneOldDays`. Their bodies " +
      "run only when a FORCE-flag rm of a path the code just tried to clean up itself fails — " +
      "a double-fault on a filesystem operation that already tolerated the primary failure, " +
      "which no hermetic input can reach (same class as the index-db finalize and cli chmod " +
      "guards). Both rm CALLS are exercised (the write-failure and retention tests run them), " +
      "so every line of the file is covered; only the two empty callbacks cannot be entered.",
  },
  {
    file: "src/paths/converse.ts",
    lines: "112,115",
    reason:
      'The type-block mapper\'s `default` arm: assertNever(block, "AnthropicBlock.type"). ' +
      "It is unreachable BY CONSTRUCTION — the switch is exhaustive over AnthropicBlock, so " +
      "a new union variant turns this into a compile error rather than a runtime path.",
  },
  {
    file: "src/paths/mantle.ts",
    lines: "468,472",
    reason:
      'The content-block mapper\'s `default` arm: assertNever(block, "AnthropicBlock.type"). ' +
      "Unreachable BY CONSTRUCTION — validateInboundBlock rejects unknown types with a 400 " +
      "first, and the switch is exhaustive over AnthropicBlock, so a new union variant is a " +
      "compile error rather than a runtime path.",
  },
  {
    file: "src/logging/index-db.ts",
    lines: "1712-1713",
    reason:
      "Statement.finalize() failure guard in IndexDb.close(): clean cached statements on a " +
      "live handle finalize without throwing, and close() is idempotent (#closed), so the " +
      "catch needs a corrupted native sqlite handle rather than any public-API input. It " +
      "keeps logging best-effort rather than crashing the process. (The former ROLLBACK " +
      "double-failure guard is now covered by the replay tests, so its entry was removed.)",
  },
  {
    file: "src/model/catalog.ts",
    lines: "979,983-985",
    reason:
      "CatalogManager.refresh()'s catch block: discoverCatalog is documented and tested to " +
      "NEVER throw — every bedrock region and external provider failure is caught inside " +
      "discovery and degraded to a SourceStatus. The catch is a defensive guard that keeps " +
      "the last good catalog if that contract is ever broken; it cannot be reached through " +
      "the public API without violating the contract. Bun now reports all functions covered " +
      "(including SourceBackoff, whose implicit constructor the old entry could not see), so " +
      "no function allowance is needed.",
  },
];

/** Expand a compact line spec ("108,111,114" / "1655-1751,1758-1761") to a set. */
export function expandLines(spec: string): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const t = part.trim();
    if (t === "") continue;
    const dash = t.indexOf("-");
    if (dash === -1) {
      out.add(Number(t));
    } else {
      const start = Number(t.slice(0, dash));
      const end = Number(t.slice(dash + 1));
      for (let n = start; n <= end; n++) out.add(n);
    }
  }
  return out;
}

/** Every `.ts` file under `dir`, as repo-relative POSIX paths. */
function listSrcTs(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      listSrcTs(full, acc);
    } else if (entry.name.endsWith(".ts")) {
      acc.push(relative(ROOT, full).split(sep).join("/"));
    }
  }
  return acc;
}

export interface LcovRecord {
  lf: number;
  lh: number;
  fnf: number;
  fnh: number;
  uncoveredLines: number[];
  coveredLines: number[];
}

/** Parse a bun lcov report into per-file records. */
export function parseLcov(text: string): Map<string, LcovRecord> {
  const records = new Map<string, LcovRecord>();
  let file: string | null = null;
  let lf = 0;
  let lh = 0;
  let fnf = 0;
  let fnh = 0;
  let uncovered: number[] = [];
  let covered: number[] = [];

  const flush = (): void => {
    if (file !== null) {
      records.set(file, { lf, lh, fnf, fnh, uncoveredLines: uncovered, coveredLines: covered });
    }
    file = null;
    lf = 0;
    lh = 0;
    fnf = 0;
    fnh = 0;
    uncovered = [];
    covered = [];
  };

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      flush();
      file = line.slice(3);
    } else if (line.startsWith("DA:")) {
      const comma = line.indexOf(",", 3);
      const ln = Number(line.slice(3, comma));
      const hits = Number(line.slice(comma + 1));
      if (hits === 0) uncovered.push(ln);
      else covered.push(ln);
    } else if (line.startsWith("LF:")) lf = Number(line.slice(3));
    else if (line.startsWith("LH:")) lh = Number(line.slice(3));
    else if (line.startsWith("FNF:")) fnf = Number(line.slice(4));
    else if (line.startsWith("FNH:")) fnh = Number(line.slice(4));
    else if (line === "end_of_record") flush();
  }
  flush();
  return records;
}

/** A stale allowlist entry: the mask no longer matches the report. */
export interface StaleAllowEntry {
  readonly file: string;
  /** Allowlisted lines the report now reports as COVERED (>0 hits). */
  readonly coveredLines: number[];
  /** Allowlisted lines absent from the report entirely (line drift/nonexecutable). */
  readonly nonexecutableLines: number[];
  /** `funcs` allowance that exceeds the file's actual uncovered function count. */
  readonly excessFuncs: number;
  /** True when the allowlisted file did not appear in the lcov report at all. */
  readonly fileMissing: boolean;
}

/**
 * Check the allowlist against the report so a mask can never go stale: every
 * allowlisted line must still be uncovered in the report, and any `funcs`
 * allowance must not exceed the actual uncovered function count. Exported so
 * the gate's own logic is unit-tested.
 */
export function evaluateAllowlist(
  entries: readonly AllowEntry[],
  records: Map<string, LcovRecord>,
): StaleAllowEntry[] {
  const stale: StaleAllowEntry[] = [];
  for (const entry of entries) {
    const rec = records.get(entry.file);
    if (rec === undefined) {
      stale.push({
        file: entry.file,
        coveredLines: [],
        nonexecutableLines: [],
        excessFuncs: 0,
        fileMissing: true,
      });
      continue;
    }
    const uncovered = new Set(rec.uncoveredLines);
    const coveredSet = new Set(rec.coveredLines);
    const coveredLines: number[] = [];
    const nonexecutableLines: number[] = [];
    const allowLines = entry.lines === undefined ? [] : [...expandLines(entry.lines)];
    for (const ln of allowLines) {
      if (uncovered.has(ln)) continue;
      if (coveredSet.has(ln)) coveredLines.push(ln);
      else nonexecutableLines.push(ln);
    }
    const actualUncovered = Math.max(0, rec.fnf - rec.fnh);
    const allowedFuncs = entry.funcs ?? 0;
    const excessFuncs = Math.max(0, allowedFuncs - actualUncovered);
    if (
      coveredLines.length > 0 ||
      nonexecutableLines.length > 0 ||
      excessFuncs > 0 ||
      (allowLines.length === 0 && allowedFuncs === 0)
    ) {
      stale.push({
        file: entry.file,
        coveredLines: coveredLines.sort((a, b) => a - b),
        nonexecutableLines: nonexecutableLines.sort((a, b) => a - b),
        excessFuncs,
        fileMissing: false,
      });
    }
  }
  return stale;
}

interface Failure {
  file: string;
  kind: "missing" | "lines" | "funcs" | "stale";
  badLines: number[];
  lf: number;
  lh: number;
  fnf: number;
  fnh: number;
  /** Human-readable detail for a `stale` allowlist failure. */
  detail?: string;
}

async function main(): Promise<void> {
  const showAll = process.argv.includes("--all");
  const allow = new Map(
    ALLOWLIST.map((e) => [
      e.file,
      {
        spec: e.lines ?? null,
        allowed: e.lines === undefined ? new Set<number>() : expandLines(e.lines),
        funcs: e.funcs ?? 0,
        reason: e.reason,
      },
    ]),
  );

  const covDir = mkdtempSync(join(tmpdir(), "ccpp-cov-gate-"));
  const srcFiles = listSrcTs(SRC_DIR).sort();
  const failures: Failure[] = [];
  const rows: string[] = [];
  let suiteExit = 0;
  let records = new Map<string, LcovRecord>();

  try {
    // Deterministic child env: drop any inherited coverage config so the child
    // can only use the --coverage-dir we pass, and can never write ./coverage.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("BUN_COVERAGE")) env[k] = v;
    }

    const proc = Bun.spawn(
      ["bun", "test", "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${covDir}`],
      { cwd: ROOT, env, stdio: ["inherit", "inherit", "inherit"] },
    );
    suiteExit = await proc.exited;

    let lcov = "";
    try {
      lcov = readFileSync(join(covDir, "lcov.info"), "utf8");
    } catch {
      console.error(`\ncoverage gate: no lcov report was produced in ${covDir}`);
      process.exitCode = 1;
      return;
    }
    records = parseLcov(lcov);

    // ---- completeness invariant -------------------------------------------
    for (const f of srcFiles) {
      if (!records.has(f)) {
        failures.push({ file: f, kind: "missing", badLines: [], lf: 0, lh: 0, fnf: 0, fnh: 0 });
      }
    }

    // ---- line + function coverage -----------------------------------------
    for (const f of srcFiles) {
      const r = records.get(f);
      if (r === undefined) continue;
      const a = allow.get(f);
      // The allowlist exempts exact line numbers; every OTHER uncovered line —
      // including a line that only became uncovered after this entry was written
      // — fails. That is what makes the exemption precise rather than a threshold.
      const allowedLines = a?.allowed ?? new Set<number>();
      const badLines = r.uncoveredLines.filter((l) => !allowedLines.has(l));
      const funcsShort = r.fnf - r.fnh;
      const funcsAllowed = a?.funcs ?? 0;

      const lineOk = badLines.length === 0;
      const funcOk = funcsShort <= funcsAllowed;

      const pctLines = r.lf === 0 ? 100 : (r.lh / r.lf) * 100;
      const pctFuncs = r.fnf === 0 ? 100 : (r.fnh / r.fnf) * 100;

      if (!lineOk || !funcOk || showAll) {
        rows.push(
          formatRow(f, pctFuncs, pctLines, badLines.length > 0 ? badLines : r.uncoveredLines),
        );
      }
      if (!lineOk) {
        failures.push({
          file: f,
          kind: "lines",
          badLines,
          lf: r.lf,
          lh: r.lh,
          fnf: r.fnf,
          fnh: r.fnh,
        });
      }
      if (!funcOk) {
        failures.push({
          file: f,
          kind: "funcs",
          badLines: [],
          lf: r.lf,
          lh: r.lh,
          fnf: r.fnf,
          fnh: r.fnh,
        });
      }
    }

    // ---- allowlist staleness self-check ------------------------------------
    for (const s of evaluateAllowlist(ALLOWLIST, records)) {
      const parts: string[] = [];
      if (s.fileMissing) {
        parts.push("file is absent from the lcov report");
      } else {
        if (s.coveredLines.length > 0) {
          parts.push(
            `allowlisted line(s) now COVERED: ${compact(s.coveredLines)} (remove from allowlist)`,
          );
        }
        if (s.nonexecutableLines.length > 0) {
          parts.push(
            `allowlisted line(s) not executable in the report (line drift?): ${compact(s.nonexecutableLines)}`,
          );
        }
        if (s.excessFuncs > 0) {
          parts.push(
            `funcs allowance exceeds actual uncovered functions by ${s.excessFuncs} (reduce/remove funcs)`,
          );
        }
        if (
          s.coveredLines.length === 0 &&
          s.nonexecutableLines.length === 0 &&
          s.excessFuncs === 0
        ) {
          parts.push("allowlist entry permits nothing (remove the entry)");
        }
      }
      failures.push({
        file: s.file,
        kind: "stale",
        badLines: [],
        lf: 0,
        lh: 0,
        fnf: 0,
        fnh: 0,
        detail: parts.join("; "),
      });
    }

    // ---- report ------------------------------------------------------------
    console.log("\n── coverage gate ───────────────────────────────────────────────");
    if (rows.length > 0) {
      console.log("File | % Funcs | % Lines | Uncovered Line #s");
      for (const row of rows) console.log(row);
    } else {
      console.log("every src/ file is at 100% lines and functions.");
    }

    if (suiteExit !== 0) {
      console.error(`\ncoverage gate: the test suite itself FAILED (bun test exit ${suiteExit}).`);
    }

    if (failures.length > 0) {
      console.error(`\ncoverage gate: ${failures.length} failure(s):`);
      for (const f of failures) {
        if (f.kind === "missing") {
          console.error(
            `  MISSING  ${f.file} — not present in the lcov report; no test loads it (the completeness invariant). Add a test that imports and exercises it.`,
          );
        } else if (f.kind === "lines") {
          console.error(
            `  LINES    ${f.file} — ${f.lh}/${f.lf} lines; uncovered & not allowlisted: ${compact(f.badLines)}`,
          );
          const a = allow.get(f.file);
          if (a !== undefined) {
            // Show the current spec so the operator can grow the exact allowlist.
            console.error(`           current allowlist spec: "${a.spec ?? "(none)"}"`);
          }
        } else if (f.kind === "funcs") {
          console.error(
            `  FUNCS    ${f.file} — ${f.fnh}/${f.fnf} functions; ${f.fnf - f.fnh} uncovered (allowlist permits ${allow.get(f.file)?.funcs ?? 0}).`,
          );
        } else {
          console.error(
            `  STALE    ${f.file} — stale allowlist entry: ${f.detail ?? "no longer matches the report"}`,
          );
        }
      }
    }

    if (failures.length > 0 || suiteExit !== 0) {
      console.error("\ncoverage gate: FAILED");
      process.exitCode = 1;
    } else {
      console.log(`\ncoverage gate: OK (${srcFiles.length} src files, all 100%/100%)`);
    }
  } finally {
    rmSync(covDir, { recursive: true, force: true });
  }
}

/** A fixed-width summary row for the gate table. */
export function formatRow(
  file: string,
  pctFuncs: number,
  pctLines: number,
  uncovered: number[],
): string {
  const f = `${pctFuncs === 100 ? "100" : pctFuncs.toFixed(1)}%`;
  const l = `${pctLines === 100 ? "100" : pctLines.toFixed(1)}%`;
  const lines = uncovered.length === 0 ? "-" : compact(uncovered);
  return `${file} | ${f} | ${l} | ${lines}`;
}

/** Collapse a sorted line list to a compact "1-5,9,20-22" spec. */
export function compact(lines: number[]): string {
  if (lines.length === 0) return "-";
  const sorted = [...lines].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0] as number;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const n = sorted[i] as number;
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = n;
    prev = n;
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(",");
}

if (import.meta.main) await main();
