# Swarm comment: swarm requirements R1-R26 (design and plan)

- Date: 2026-12-29 (UTC). Reviewers: the roles `code-review` and `improver` of the Chimera swarm, read-only.
- Object: `docs/superpowers/specs/2026-12-29-swarm-requirements-design.md` (`28aca0e`) and `docs/superpowers/plans/2026-12-29-swarm-requirements.md` (`d106cbd10`), branch `main`, head `d106cbd10`, base `e2ad057`.
- Requirements of record: Gitea `chimera/chimera-swarm#1055` (R1-R26, H1-H4). Findings: `chimera/chimera-swarm#1084`-`#1090` (code-review), `#1091` and `#1092` (improver).
- Method: both documents and the catalogue were read in full; the checkout was read for every symbol, file and line the two documents name. Nothing was built, run or changed. D = design, P = plan.

## Verdict

**GO for implementing Milestones 1-5. GO for Milestones 6.1-6.4 only with the revised design and plan. NO-GO for Task 6.5, the production rollout to `.90`, as written.**

The design addresses all 26 requirements; none is missing. Its structure is sound: additive configuration, one effort preprocessor, split listeners, a metadata record without bodies. What blocks is small and precise:

1. `#1084` (high): the plan lets the agent build and roll out on `.90`. Who executes the rollout is the Owner's decision, and it is not taken.
2. `#1085`-`#1087` (medium): R8 is not met as designed (no effort in the metadata record); the DeepSeek model id of the declaration is unverified and differs from the live suite; the `coordinator` family has no key.
3. `#1088`-`#1091` (low): acceptance and plan defects, listed below.

Milestones 1-5 do not depend on the open Owner decision and can start now. Milestone 6 prepares the declaration and the deployment files and needs the revised documents first.

## Findings

| Issue | Severity | Place | What | Fix |
|---|---|---|---|---|
| #1084 | high | D:20, 611-651; P:375-384 | The agent builds and rolls out on `.90`. H4 is listed as fixed; #1055 has it open. | H4 moves to the open Owner decisions. Section 7 and Task 6.5 become a runbook for preparation only: declaration without secrets, list of the secret files (path, mode, owner), backup, rollback, verification commands. |
| #1085 | medium | D:428-455 | The effective effort is recorded only with the capture on; `request_metadata` has no effort column. R8 cannot be shown in production. | Columns `requested_effort` and `effective_effort`; one live assertion per level over `/api/logs/metadata`. |
| #1086 | medium | D:568-574; `tests/deepseek.test.ts:53,65,89,110,128` | The declaration uses `deepseek-flash`; the live suite pins `deepseek-v4-flash`. One wrong id makes four tiers unroutable. | Verify the native id with one request; use it everywhere. |
| #1087 | medium | D:577-583; P:378 | Twelve role keys, none for `coordinator`; the plan says "13 role key files". | Add `coordinator` (300000, high). Derive the count from the list. |
| #1088 | low | D:566 | The acceptance grep for R2 matches the declaration's own `blockedModels` literal. | A structured check that spares `blockedModels`; live check over `/v1/tiers`. |
| #1089 | low | D:525-530 | Log directory 0700 and files 0600 (R21) are neither designed nor planned. Today the directories are created without a mode (`src/logging/log-store.ts:354-355`, `writer.ts:488`). | Create with modes, chmod existing files, `doctor` check, tests with `stat`. |
| #1090 | low | D:603-609; P:371-373 | "Generated docs regenerated" (R26) has no step and no generator. | Define the step or record the deviation; update `docs/VIRTUAL_MODELS.md` and `AGENTS.md`. |
| #1091 | low | nine places in D and P | Doctor refusal for a blocked tier entry (R2); per-provider effort table (R4); a contradiction about admin without TLS; "no coverage allowlist for `main()`" is not reachable; six wrong or missing names; six open decision markers and no step lists after Milestone 1; example configuration and R1 test; the DeepSeek `thinking` variant; a committed key fixture. | One revision of both documents. |
| #1092 | medium | D:36-37, 629-631 | The swarm half is planned nowhere: per-role keys, trust and base URL for every role session, routing drift check, 502/504 classes, metrics scrape. After the rollout every role would call with the owner label. | Swarm-side design and plan, ready before the rollout. |

Further points that the revision settles in the same pass: the `startListeners` signature (D:284 against P:154-157); the `effortMap` type (D:179 against P:181-182); the table "Owner decisions (fixed)" mixes design decisions with Owner decisions; the third tier candidate `eurouter.openai.global.kimi-k3.1-pro` (D:568-574) goes beyond the mapping of R2 and needs a dated decision and a legal-basis decision of compliance (H2); `isProviderContextTooLong` (P:256) does not exist (`isContextTooLong`, `src/failover.ts:534`).

## Coverage of the catalogue

| R | Subject | Design lines | Status |
|---|---|---|---|
| R1 | Stable virtual tiers | 532-545 | covered; the pinning test is not named (#1091) |
| R2 | No Meta/Ember lane, blocklist | 152-165, 566, 568-574 | #1088, #1091 |
| R3 | Routing readable | 532-545 | covered |
| R4 | Capability model per provider type | 167-237 | #1091 (effort table) |
| R5 | Default effort per provider | 167-237, 312-326 | covered |
| R6 | Default effort per key | 123-150 | covered |
| R7 | `minimal` in the ladder | 167-237 | covered |
| R8 | Tests and live check | 167-237, 408-530 | #1085, #1086 |
| R9 | Context guard | 328-370 | covered; live values are set at the rollout |
| R10 | Estimated next to reported tokens | 408-530 | covered |
| R11 | Limit per key | 123-150, 328-370, 577-583 | #1087 |
| R12 | Exact count where offered | 328-370 | covered |
| R13 | Stale comment | P:104-111 | covered |
| R14 | Error mapping pinned | 372-406 | covered |
| R15 | Timeouts distinguishable | 372-406 | covered; swarm side is #1092 |
| R16 | `Retry-After` to the client | 372-406 | covered |
| R17 | Metadata record | 408-455 | #1085 |
| R18 | Caller identity | 408-530, 577-583 | covered on the proxy; #1092 on the swarm side |
| R19 | JSON log, metric labels | 408-530 | covered; scrape is #1092 |
| R20 | Time to first byte | 408-530 | covered |
| R21 | Capture off, log modes | 525-530 | #1089 |
| R22 | Served model in the response | 372-406 | covered |
| R23 | Management separated | 239-299 | covered; one contradiction in the text (#1091) |
| R24 | Credentials as file paths | 72-121 | covered |
| R25 | TLS on the listener | 239-299, 619-624 | covered; certificate issuer is open (comment on #1084) |
| R26 | Declaration, doctor, deploy note, done definition, version | 547-609 | #1084, #1090, #1091 |

## Constraints that bind the implementation

- No swarm role compiles, builds or rolls out ccpp. The swarm reads and prepares; the rollout is the Owner's (Owner, 2026-12-29).
- ccpp runs on `.90` and only there (Owner, 2026-12-29).
- Tests and live probes use DeepSeek flash only; every other model needs the personal approval of the Owner.
- No secrets in events, documents, logs or commits; credentials are file paths.
- A production rollout needs the explicit approval of the Owner in every case.

## Open Owner decision (H4)

Who executes the rollout on `.90`?

1. The Owner personally, with a prepared runbook and package. Recommended: all sessions run through ccpp, so the Owner stays able to intervene at once.
2. The ccpp agent, after a fully green gate and the explicit go of the Owner, with the Owner present.
3. A swarm role. Ruled out by the constraint above.

## Conditions for a later go on the rollout

1. #1084-#1091 closed by a revised design and plan, confirmed by a second review round: `code-review`, plus `security-review` (secrets, listeners, TLS), `ai-review` (routing, effort, telemetry) and `reliability` (rollout, rollback, health check).
2. Definition of done green on the final head, and an independent review of the implementation delta `e2ad057..<head>`.
3. The swarm side ready (#1092).
4. The decision of the Owner on H4 and the approval of the rollout.

## Risks (known, not defects of the design)

- `sonnet-like` and `haiku-like` have DeepSeek as their only candidate (R2). An outage of DeepSeek stops every worker and every small-model request; `/metrics` and the `Retry-After` behaviour are the early warning.
- Server-side web search has no provider after the exclusion of Meta (D:663-668).
- Captures written before R21 on `.90` (D:672-674): retention and deletion are decided by the role `compliance` (`chimera/chimera-swarm#799`).

## Not checked

- ccpp was not built, run or tested. The live behaviour of DeepSeek (`reasoning_effort`, `count_tokens`, `thinking`) and the native model ids were not probed.
- The live configuration on `.90` was not read.
- H1 and H3 are listed in the design as decided; the ring holds no statement of the Owner to that effect.

Consolidated by role `improver`. The independent verdict of code-review is ring event 13937 (`findings`).
