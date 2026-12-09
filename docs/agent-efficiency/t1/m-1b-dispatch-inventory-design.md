# M-1b dispatch inventory and generation binding design (Issue #23)

Baseline `95d77e0136dbcdfdb9c080d1d578d1dc51c4c4db`. This is a design proposal for Claude's review. M-2 has not been assigned. TASK_BOUND/CLOSE remain locked.

## Existing authority and evidence

M-1a records row 167 as the common enrollment blocker, row 172 as criterion 5 deferred to M-2 after the inventory source decision, and row 179 as fixture accounting and Prepare/fence proof with the wider joins and route coverage pending. [M-1a rows 167–179](m-1a-fixture-evidence.md#L15-L20)

The reviewed lifecycle CLOSE checks the lifecycle and raises `23514 Lifecycle coverage authority unavailable`. Its comment identifies the exact risk: candidate tables cannot prove calls that bypassed observer creation. E3's cost-session check reads reservation/link/release state and converted accounting totals. Its eligibility result is a cost-session snapshot. [0024 close, lines 162–176][close] · [Fixture scan, lines 735–759][scan]

The existing writer locks the lease/task rows and rechecks project, task, active lease, epoch, expiry, revocation and `execution_target_request_id IS NULL`. Prepare stores lease ID as `execution_ref` and epoch text as `generation_ref` on its current path. Start rechecks the fence and unreleased, unexpired reservation, then appends `DISPATCH_STARTED` with the original attempt and PREPARED digest. Start replay returns `duplicate`. In the managed fixture the authority adapter returns the committed receipt before the single-use permit is issued, and transport runs inside `permit.send`. A durable start represents potential exposure even when no response survives. [0030 fence/Prepare/Start][fence] · [Managed fixture permit][permit] · [Commit and ACK fixture][ack]

## Blocker A — inventory candidates

| Source | What the check can establish | Limits and prerequisites | Decision owner |
| --- | --- | --- | --- |
| Durable `DISPATCH_STARTED` journal joined to prepared attempts and exact reservation IDs | Enumerate each authorized attempt independently of observer delivery. Anti-join starts against exact terminal, ledger, HMAC, usage and mapping evidence to reject a missing settlement or a started attempt with no observer. Check workflow evidence separately for the lifecycle. | A journal-only query cannot detect a start absent from that journal or a send outside its boundary. It can serve as the expected set for an approved boundary only after all eligible sends require the committed start, disallowed routes are denied before side effects, and the scope and cutoff are stable. Empty journal needs positive scope/coverage evidence. | Claude decides the fixture proof and M-2 guard dependency. Huynh decides production authority, egress and any trust changes. |
| Independent route-side expected-attempt roster cross-checked against the journal | A fixture can freeze typed expected IDs from a synthetic plan before any observer or journal read. With two expected attempts, omission of either matching start rejects even when every visible candidate appears complete. Exact set difference in both directions detects unexpected starts too. | A fixture roster proves the guard's set comparison for a controlled boundary. A production roster would require an authenticated route decision source, durable enumeration before handoff, and an explicit terminal disposition for decisions proven not sent. This source and writer are not established by the current code. A roster also cannot detect calls that bypass both authoritative boundaries. | Claude decides whether a fixture roster is accepted for the M-2 test. Huynh decides any production writer, registry, privileges or trust model. |
| Observer candidates, legacy CALL_ONLY observations, or ledger rows alone | Detect a missing join for a row already visible to the candidate source. Useful for reconciliation diagnostics. | Cannot enumerate a call that never created a candidate, or distinguish zero attempts from missing delivery. Task IDs and timestamps cannot substitute for the exact identity. Exclude this option as sole expected source. | Claude reviews the test boundary. Huynh owns any proposed change to the production trust boundary. |

**Proposal for review.** Use the existing durable journal as the observed start set and independently supplied fixture expectations as the M-2 test control. Validate the guard against a missing-start control without granting a production roster writer. Claude must decide whether the approved deployed boundary can use the journal as its authoritative expected source once route coverage is demonstrated or requires a distinct durable roster. The latter would be a separate Huynh decision. Until a source and its coverage are approved, absence of an inventory, including an unexplained empty set, remains a rejection condition.

## Blocker B — generation binding across routes

“Execution context” below identifies what the caller actually carries. It does not confer dispatch eligibility.

| Route and point of call | Existing execution binding | Proposed seam and owner |
| --- | --- | --- |
| Managed structured executor calls `this.client.complete`; fixture wraps this transport | Fixture creates server-owned attempt/reservation identity. Current Prepare binds lease and epoch and excludes execution-target requests. Its 4′ proof applies to that path. [Executor][managed] · [Permit][permit] | Fixture, Claude: reuse the managed adapter with fake transport to exercise stale epoch, revoked lease, commit ordering and exact late settlement. Production, Huynh: approve the actual caller, authenticated identity and credential boundary. |
| Generic daemon selects adapter and calls `prepareInvocation` then sandbox spawn | Supplies project, task, active lease ID and epoch. Generic preparation can itself call a provider through workspace coding. Checking only spawn misses that earlier send. [Daemon][daemon] · [Workspace preparation][workspace] | Fixture, Claude: stub prepare, transport and spawn separately and assert zero calls on denied contexts. Production, Huynh: authorize a common enrollment decision before preparation and enforce it again at HTTP egress and process launch. |
| External worker runner calls `prepareInvocation` then sandbox spawn | Receives an execution action and passes execution ID as context lease ID, with action epoch. This is a separate execution context from 0030's current lease-only fence. [External runner][worker] | Fixture, Claude: use synthetic action and sandbox counters to test missing/mismatched execution ID and epoch. Production, Huynh: approve the authenticated action-to-lease mapping, and deny until it can be verified. |
| Direct live review | Calls `client.complete` directly. The call site supplies model request data and carries no managed attempt receipt. [Live review][review] | Fixture, Claude: simulate a denied enrolled route without invoking its client. Production, Huynh: keep denied for enrollment unless an approved mediated path preserves independent-review semantics. |
| Claude Code / Codex CLI through generic adapter, and unclassified background routes | A process launch under task/lease context establishes no per-provider-attempt binding. Codex's existing production denial is explicit in the daemon. Unknown routes must remain unclassified and denied at the enrollment boundary. [Daemon guard][daemon] · [Contract §2][contract] | Fixture, Claude: assert zero preparation/launch/transport counters when enrollment is unsupported. Production, Huynh: decide process/credential/egress policy and route classification. A process lifetime supplies no attempt identity. |

The proposed common seam would derive enrollment and route classification from authenticated server state before preparation. It would pass a private capability bound to project, lifecycle, task, execution, lease ID, epoch, generation, route version and attempt, and require that capability before provider egress or process launch. Fixture stubs can demonstrate deny behavior and zero side effects for missing, stale and mismatched context without writing a production seam. Only production composition can supply deployment evidence that all relevant callers cross the seam. Takeover comparisons must preserve committed old starts and exact old-generation settlement, while denying new starts using stale authority.

## Proposed criterion 5 for M-2

For an isolated PG16 and PG17 fixture, obtain a scoped expected-attempt set from the **reviewed** source and a consistent cutoff for project, lifecycle and execution/generation. Seed two independently expected attempts. Through the proposed default-locked guard, observe the locked result regardless of data completeness. With a fixture-only authorized evaluation of the technical predicate, establish the following controls:

1. Both attempts have exactly one authorized start and matching settlement, invocation, protected-template verification, ledger, usage and mapping evidence. Terminal workflow evidence matches the scope. The completeness predicate recognizes the complete fixture snapshot.
2. Keep both expected IDs and hide just one matching start from the observed fixture set. Keep all remaining evidence valid. The predicate rejects. Repeat with a present start and missing terminal or accounting evidence to distinguish the two failures. Also test missing inventory, unproved empty inventory, an extra start, duplicate evidence, wrong project and wrong generation. Never infer an expected row from observer candidates.
3. After takeover, an already authorized old attempt can settle only with its original IDs and evidence. It cannot satisfy a new generation's expected attempt. A new stale start cannot fill the old or new expected set. Verify no provider call and no gate state or lifecycle-close side effects in these negative cases.

### Dependencies for the proposed 0038 guard

- Source choice determines how the guard validates inventory authority, completeness and cutoff. If Claude approves the journal-only deployed source, item 2 needs a separate fixture oracle to test a missing journal start, and the deployed guard must require approved route coverage. If Claude proposes a second production roster, the guard would need authenticated roster scope, an exact two-way join and a reviewed write/retention policy. Huynh owns the production trust decision.
- Exact generation binding determines which authority tuple the guard compares. Until the execution-bound adapter mapping is reviewed, the 0030 lease-only proof stays scoped to its recorded route. Never accept another generation's settlement as a replacement.
- Default lockdown and operator authority are separate from completeness. Neither a successful technical predicate nor migration review changes that authority. The production enrollment seam, registry and egress decisions stay assigned to their owners.

[close]: ../../../packages/database/migrations/0024_t1_lifecycle_semantics.sql#L162-L176
[scan]: ../../../packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L735-L759
[fence]: ../../../packages/database/migrations/0030_t1_dispatch_fencing.sql#L89-L190
[permit]: ../../../packages/adapter-sdk/src/managed-dispatch-fixture.ts#L100-L150
[ack]: ../../../packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L216-L230
[managed]: ../../../packages/adapter-sdk/src/model-providers.ts#L964
[daemon]: ../../../packages/wna/src/daemon.ts#L350-L390
[workspace]: ../../../packages/adapter-sdk/src/index.ts#L435-L449
[worker]: ../../../packages/wna/src/worker-endpoint-runner.ts#L102-L114
[review]: ../../../packages/adapter-sdk/src/model-providers.ts#L645
[contract]: dispatch-inflight-authority-contract.md#L18-L29
