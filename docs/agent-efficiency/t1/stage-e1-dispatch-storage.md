# T1-E1 dispatch storage foundation

The owner authorized starting E1 while revision 2 was in review. Migration 0028 adds immutable reservation identities, chargeable attempts and dispatch events. Existing scheduler and Cost Guard behavior continues through the current paths. [E1 start recorded on issue #23](https://github.com/shmtoan08/SoftwareFactory/issues/23#issuecomment-7101977971)

Reservations can exist independently of a prepared attempt. Project-scoped uniqueness reserves one ordinal per logical invocation and one reservation per attempt. Composite foreign keys enforce project and task consistency across the reserved cost session, lifecycle, lease and optional pipeline session. Attempt epoch, execution and generation references are stored for the authority functions to verify against live state.

Event rows accept PREPARED, then either DISPATCH_STARTED or CONFIRMED_NOT_SENT. A TERMINAL row requires the exact start event as its predecessor. Sequence uniqueness prevents a later no-send event from replacing a recorded start. Every table uses FORCE RLS with no policies, and existing service roles have no grants. The SQL tests use administrative fixtures within a rollback to exercise the constraints and verify write, read and mutation denial.

Migration 0029 adds a same-project ledger foreign key on TERMINAL and a unique index that prevents a finalized ledger from being attached to two attempts. The new index on the business ledger supports that foreign key. Settlement identity checks and HMAC evidence still belong to a later typed writer.

The expiry recovery function requires a project-bound recovery login and a READ COMMITTED transaction. It uses a nonblocking reservation lock. An expired orphan receives an immutable release record. An expired prepared attempt also receives CONFIRMED_NOT_SENT in the same transaction. A recorded start takes precedence over expiry. The migration installs a role group and function ACL, with login and project binding left to provisioning.

Migration 0030 adds project-bound prepare/start functions for the managed worker candidate. Both take the recovery reservation lock with seed 2929, then lock the task and active lease rows with NOWAIT. The managed candidate uses the lease UUID as the execution reference and the active lease epoch as the generation. Reservations without that recorded lease binding are ineligible. Prepare derives the binding digest and verifies task, lifecycle and cost session scope. Start checks release and expiry before appending one start event. A duplicate returns only a receipt. Transport in E2 must require acknowledged commit plus a single-use permit.

For row locking, the function owner receives UPDATE privilege on one identifier column per fenced table. A restrictive RLS policy rejects actual updates by that role. Project-bound service logins receive only function execution. The TypeScript runtime currently has no caller for these functions and the migration provisions no login or fixture reservation in production.

The two-session test covers contention with the task lock, recovery's reservation lock, and stale replay after epoch advancement. Administrative fixtures supply reserved amounts. Migration 0035 adds the cost-session admission gate. Accounting-link, hold conversion, and the verified settlement writer remain open in E1. Stage D governs enrollment and lifecycle closure.

## Cost Guard Reserve (E1 step 1a)

A dedicated, project-bound Cost Guard login calls `telemetry.reserve_dispatch_cost`
on a separate READ COMMITTED connection and commits the outcome before returning
to the outer unit of work. Use a standalone autocommit statement or explicitly
commit the private transaction. The result carries either the reservation and
attempt identifiers with a five-minute server expiry or the committed blocked
ledger identifier. An outer rollback has no effect on this commit. A rollback
of the Reserve transaction itself loses its writes. An ambiguous commit denies
transport. Invalid identity, inaccessible state, and technical errors abort
admission. Only an evaluated budget denial can produce a truthful
`BLOCKED_PREFLIGHT` row.

The cost-session row lock serializes admissions with other admissions and
existing session-accounting writes. Released reservations are excluded.
Expiry frees an unstarted hold only when Reserve acquires the same reservation
fence as start and confirms there is no durable start. Lock contention and an
expired started attempt preserve the hold. No ledger is inferred to be a
conversion receipt. Used totals may therefore conservatively count a finalized
charge alongside its open hold until 1b provides the accounting link.

### E2 entry conditions

- Claude decides the order of the two required gates when E2 connects composition.
- Integration tests prove an enrolled call goes through both gates and cover each gate rejecting independently.
- E2 explicitly decides how to handle auto-pause when Reserve is the rejecting gate.
- E2 proves the executor carries the exact server-issued reservation for its attempt.
- SQL and TypeScript both write `BLOCKED_PREFLIGHT`. Keep the 1a whole-row parity test as the regression guard against format drift.

## E1 accounting links and conversion (Issue #23)

Migration 0036 records an exact reservation-to-ledger accounting link. The link records whether finalize applied totals under its existing ACTIVE guard. Conversion retires the hold and adds the linked ledger's actuals only if that flag is false. It preserves the session status and does not write a terminal or settlement record. Recovery retries a pending linked conversion, skips a committed conversion, and leaves an unlinked hold in place. ACTIVE finalize temporarily over-counts while its hold remains open.

The conversion owner is NOLOGIN and uses only column-level UPDATE of the two session totals. Conversion takes the cost-session row lock shared with Reserve and finalize, at READ COMMITTED, even when the conversion has no delta. It checks the token and cost lower bounds independently against converted links including the current link. When no pending link remains, it checks the same two bounds against all linked ledgers. A deficit raises and rolls back. A pending link can conceal a deficit until conversion, and independent surplus can mask a deficit. A link that never converts never participates in the converted lower bound.

### Contract interpretation and capability

The link is an accounting record written by the non-login function owner under the interpretation of lines 56–58 below. The code-derived totals flag is not an actor, timestamp or digest under this interpretation. It is a necessary input for conversion, with the hash/snapshot and totals limits described below.

> Only a dedicated non-login function owner and a private authenticated dispatch service role may create records. `app_runtime`, workers, agents, browser clients, observer transport and worker bearer tokens receive no journal grants.
>
> Project binding derives from a service-principal registry and authenticated server context. Client-set RLS GUCs are insufficient; membership in `app_runtime` invalidates dispatch authority.
>
> All writer functions use fixed `search_path=pg_catalog`, fully qualified objects, bounded typed parameters, no dynamic SQL and no caller-supplied actor/timestamp/digest.

The conversion caller uses a separate `accounting` registry capability. Migration 0036 preserves `ingest`, `read`, `operator`, and `dispatch`, and provisions no registration. The owner conditions cover attempt identity, commit before send, Cost Guard reservations, unknown outcomes and terminal evidence, retries/streaming/fallback, two-layer route enforcement, database idempotency, retention by evidence type, fail-closed errors, and provider-free acceptance. The capability change preserves registry-derived project binding in §4. Production registration requires a separate decision. [Owner conditions](https://github.com/shmtoan08/SoftwareFactory/issues/23#issuecomment-7040509221) · [Capability decision](https://github.com/shmtoan08/SoftwareFactory/issues/23#issuecomment-7237260287)

### Arithmetic examples

For budget 10, reserve three holds of value 1 while ACTIVE. Finalize actuals 11, 2, 3, with flags true, false, false. Each cell lists totals / converted lower bound after the step. The arithmetic applies independently to tokens and cost.

| Order | First | Second | Last |
| --- | ---: | ---: | ---: |
| 1,2,3 | 11/11 | 13/13 | 16/16 |
| 1,3,2 | 11/11 | 14/14 | 16/16 |
| 2,1,3 | 13/2 | 13/13 | 16/16 |
| 2,3,1 | 13/2 | 16/5 | 16/16 |
| 3,1,2 | 14/3 | 14/14 | 16/16 |
| 3,2,1 | 14/3 | 16/5 | 16/16 |

Checking all links before the last conversion would have rejected every first step in this example. Further cases illustrate limits and concurrency:

| Case | Result |
| --- | --- |
| One ACTIVE ledger, actual 7 and flag true | Totals remain 7, hold retires |
| One EXHAUSTED ledger, actual 7 and flag false | Totals increase by 7, status stays EXHAUSTED |
| Wrong true, actuals (2,2), totals (11,1) or (1,11) | The deficient dimension raises |
| X already applied for 11, Y incorrectly marked true for 2 | Either order reaches the same final deficit, 11 < 13; the last attempted conversion raises |
| Concurrent final X/Y conversions | The session lock orders them. The second observes the first committed conversion and performs the completion check |
| Wrong false for an already-applied ledger of 2 | Adds 2 again; repeat conversion does not add more |
| Surplus of 2 from an unrelated ledger offsets a deficit of 2 | The aggregate check can pass; it does not prove per-attempt attribution |

### Transaction assumptions

| ID | Assumption or observed limit |
| --- | --- |
| A1 | Existing ACTIVE guard determines whether totals were applied. [PG finalize](../../../../packages/database/src/postgres-pool.ts) |
| A2 | TX_outer reuses the connection and queues individual SQL statements. The enrolled outer path places ledger and link in one CTE. Probe 99 through a prototype CTE yielded one ledger and its link on PG16.16/17.12. |
| A3 | The link checks the exact call_id using XID equality or invisibility in the pinned snapshot. This is limited by A15 and the explicit SQL caller trust boundary. |
| A4 | The attempt and ledger satisfy project, session, task, pipeline, provider and model consistency. Equal values can occur in multiple attempts, so this is a necessary check. |
| A5 | Session xmin is excluded from flag verification. A true flag is checked only against session totals and then accounting bounds. |
| A6 | The conversion reads exact ledger actuals and uses a separate database owner. [Migration](../../../../packages/database/migrations/0036_t1_dispatch_accounting.sql) |
| A7 | The finalize implementation generates the call_id. There is no input field for it. |
| A8 | READ COMMITTED snapshots can change between statements. Probes 70′/73 preserved the pinned value through a SECURITY DEFINER call, even after an intervening commit on PG16.16/17.12. |
| A9 | The autonomous path owns a different connection. Probe 101 observed distinct backend PIDs and preserved the autonomous ledger after caller rollback on PG16.16/17.12. |
| A10 | The ledger tuple XID is expanded into the relevant epoch before comparing against 64-bit transaction IDs. |
| A11 | The snapshot input is typed and held fixed by finalize. The function bounds its xmax against the current snapshot. The future-snapshot probe rejected the input on both PG versions. |
| A12 | Snapshot capture precedes the finalize writes on the corresponding transaction path. |
| A13 | XID equality handles an outer transaction with an assigned XID, but accepts ledgers it inserted on either side of snapshot capture. Probes 80 and 84 observed this on both versions. |
| A14 | Savepoint acceptance depends on the schedule. The atomic unit is the ledger/link pair. Rollback of its enclosing savepoint removes both. With a committed autonomous transaction, caller rollback preserves both. |
| A15 | With a ledger inserted by the same transaction before capture, the database cannot distinguish it from this finalize's ledger. The system call site supplies the new ID. |
| A16 | Totals are outside the ledger/link rollback unit. Probe 100 left totals 7 with zero ledgers and links. Probe 103 reproduced totals 7 with zero ledgers through the ordinary finalizer. The surplus does not self-heal in E1. |

“Với ledger do cùng giao dịch ghi trước điểm chụp, lớp DB không phân biệt được ledger của finalize này; phần chặn là kỷ luật định danh và điểm gọi trong code hệ thống.”

`app_runtime` can call the link function directly with a chosen call_id. A matching foreign ledger committed after snapshot capture can pass the snapshot and consistency checks. A wrongly selected earlier ledger in the same transaction can also pass. The application relies on disciplined call sites and generated call_id, plus reservation validity and uniqueness. Conversion and the completion check do not verify that attribution.

E2 must revisit these two trust limits with a real caller, avoid rolling back a savepoint inserted between finalize writes, and decide if totals and the ledger/link pair need one statement. Reserve already rejects non-ACTIVE sessions with SESSION_EXHAUSTED (0035). E2 must settle how that guard, conversion of previously admitted holds, and CLOSED interact. Conversion and the completion check are required before treating a session as stable.

An accounting link is visible to recovery only after the finalize transaction commits. The memory store retains staged entries for uniqueness and publishes them at commit. Its rollback clears the staged entry. PostgreSQL checks link existence under READ COMMITTED before taking the cost-session lock, then rechecks the link after acquiring that lock. Conversion observing an uncommitted finalize returns `unlinked` and may retry after commit. A rolled-back finalize remains unlinked.

In the integrated outer-finalize rollback matrix, PG16.16 and PG17.12 observed acceptance in nine cells and rejection for the pre-written savepoint with an intervening commit. All ten cells on each version met the rollback assertions. This records the observed schedule and is not an acceptance/rejection rule. The integrated 100′ case left 0 ledgers, 0 links and 1 unit of each session total before the enclosing transaction rolled back.

### Finalize and conversion ordering

Memory previously serialized conversions in a queue separate from the transaction-duration finalize queue. A conversion for a committed link could therefore complete during another finalize on the same session. Conversion now uses the same cost-session queue as finalize. As in PostgreSQL, a committed-presence and routing lookup selects the session. The conversion state, ledger actuals, totals, and completion check are read under that session's lock. An uncommitted link remains unavailable to recovery.

The owner transaction retains the lock until commit publication or rollback undo has completed. Reentrant calls reuse the owner's lock before acquiring the per-call lock. Conversion has no independent waiter timeout. The E2 caller must give the owning transaction a deadline and settle that transaction when the deadline expires.

In C2, a waiting conversion of the committed 11-unit link sees totals 17 after the ACTIVE writer commits another 6 units. That new link is pending and does not count toward converted totals. In C3, two waiting six-unit conversions see the writer's newly committed four-unit link as pending. Totals reach 12 after the two conversions, then 16 when the four-unit link converts and the completion check applies.

## Step 2 — verified settlement

Migration 0037 binds the dispatch terminal event to the existing exact ledger ID in the journal transaction. The writer requires the original start, a converted accounting link, an eligible finalized ledger, and a verification certificate for that same project, reservation, attempt, ledger and invocation key version. Replay resolves to the original ledger receipt. Keys and environment configuration remain in service memory. The service checks the existing v1 HMAC before recording a certificate. The certificate stores exact IDs, the invocation key version and a database timestamp.

The private verifier reader returns five fields from the ledger and the linked invocation. It joins legacy settlements by both project and ledger ID. The existing unique index covers that pair. The legacy FK checks the ledger call ID alone, so an unrelated project can have a row for that call ID. E2 must review this schema property before production composition.

The v1 HMAC can be identical across attempts using the same template and key context. Exact IDs, the converted link and the existing uniqueness constraints carry attempt attribution. The writer requires both the link and the separate verification certificate. A service login authorized to issue certificates can call that function directly. Verification before issuing a certificate is a trust condition on the dispatch service principal. An attempt-scoped HMAC would require a separate contract amendment.

The ledger trigger protects the fingerprint, exact ledger identity and recorded actuals against UPDATE. A superuser can bypass enforcement with session replication settings, and a table owner can disable or drop the trigger. This is a known trust limit like the 75′ and 84′ limits. E2 must revisit it with the operational trust model. Changes to that model require an owner decision.

## E2-1 fixture composition

The managed executor already awaits Cost Guard preflight before its provider call. The enabled fixture wraps the executor's Cost Guard recorder. Its preflight method delegates to the original recorder, then reserves, prepares and starts only when the original result allows execution. The fixture invokes the wrapper outside an enclosing business transaction. In that case the PostgreSQL preflight runs in its own RLS transaction and returns after its commit. [Managed executor](../../../packages/adapter-sdk/src/model-providers.ts#L910) · [PostgreSQL preflight](../../../packages/database/src/postgres-pool.ts#L5912)

The fixture runs each private authority write in a separate PostgreSQL transaction using the existing SQL functions. The start adapter returns its result after the command that includes COMMIT succeeds. The test pauses delivery of that result after the commit and reads the start from a different connection. The fake provider remains uncalled until acknowledgement reaches the wrapper. An acknowledgement loss or duplicate start issues no permit. The in-process permit checks its attempt ID and the reservation expiry before it consumes its only send. [Fixture](../../../packages/database/tests/telemetry-managed-dispatch-fixture.mjs)

Each call generates its reservation and attempt IDs inside the fixture wrapper. The guarded finalizer receives that identity through the wrapper's closure. A definitive fixture failure uses the existing provider failure ledger path and records reported partial usage when available. An unknown handoff outcome keeps its committed start and its hold, with no ledger representing unknown usage as zero. The wrapper defaults to the original executor instance. The enabled path uses a fake provider and omits observer hooks. Conversion, session closure, concurrent finalizers and production registration remain topics for the later E2 steps.

## E2-2 fixture lifecycle

The enabled lifecycle fixture converts after the enrolled finalizer acknowledges its commit. Each conversion attempt looks up the reservation again through the committed accounting link for the exact project, session and ledger. PostgreSQL reports a deadline as incomplete. The fixture tries again within the configured attempt limit, with a new caller-supplied transaction deadline each time. When those attempts are exhausted it returns the unresolved reservation list. E3 owns recovery after exhaustion. The test keeps the cost-session row locked on another connection and verifies that a failed conversion leaves the committed link and hold available for retry. [Fixture test](../../../packages/database/tests/telemetry-managed-dispatch-fixture.mjs)

Reserve rejects a non-ACTIVE session with SESSION_EXHAUSTED. Conversion of previously admitted holds remains available in EXHAUSTED. Session closure locks the cost-session row and checks both pending accounting links and the token and cost completion checks before writing CLOSED. A hold with unresolved transport evidence also keeps the session open. PostgreSQL host finalization uses the caller's deadline on the owning connection, including autonomous operations opened by the existing finalizer. The fixture verifies rollback and lock release when the owner reaches that deadline.

E2-3 covers concurrent finalizers and the savepoint schedules. E2-4 reviews the existing authority, foreign-key and privileged trigger trust limits using tests and documentation.

## E2-3 fixture ownership

The E2-3 regression queues a caller SAVEPOINT between the totals UPDATE and the ledger/link CTE. On the E2-2 baseline a rollback to that savepoint committed 5 tokens and 39 micro-USD with no ledger or link. The enabled fixture now claims ownership at the PostgreSQL connection's wire queue. Both simple and extended queries from other async tasks fail immediately during the claim. An enrolled finalize using an ordinary, unmarked host transaction fails before the write segment. The fixture host deadline remains responsible for ending the owned transaction and releasing its locks. A caller savepoint around the complete finalize remains valid. The autonomous finalizer uses its existing independent connection and transaction.

The concurrent test seeds and removes its disposable database with psql. Three overlapping fixture calls use in-process PostgreSQL connections for admission, prepare, start, finalize and conversion. Prepare and Start retry only PostgreSQL's explicit NOWAIT lock rejection within the original caller deadline. The provider barrier uses synthetic replies. Each result maps to its ledger and exact hold, and the test compares session totals, ledger sums, and project/task usage deltas.

A single SQL statement for totals and the ledger/link pair remains deferred and unprobed. If production composition requires sharing the connection during the write segment, probe that statement separately on both PostgreSQL versions and bring the results back to Claude before choosing the shape.

## E2-4 trust limits

The managed-dispatch fixture in the existing PG16 and PG17 CI jobs pins the following behavior in a disposable database. Its synthetic callers, identities and privileges provide no new evidence about production deployment or operations.

### 7. Direct SQL and ledger provenance

The function can accept a caller-chosen ledger under `app_runtime` when the reservation and attempt checks pass and the chosen ledger was committed after the captured snapshot (75′(b)). It can also accept a ledger the current transaction inserted before capturing the snapshot (case 84). The fixture invokes the function directly in both schedules, checks the exact call ID linked, and rolls back the link. The connection fence controls competing queries during enrolled finalize. The two cases concern SQL authority outside that call site. A fixture caller provides no evidence about which production code or operator can use `app_runtime`.

### 8. Settlement project scope

The settlement FK references only the ledger call ID. The composite uniqueness constraint is on `(project_id, ledger_call_id)`. The reader follows the converted accounting link to a settlement by both keys, then follows that settlement's invocation ID. With only the other project's settlement present, the reader returns the stable pending error. With both projects' settlements present, it returns only the requested project's evidence. A same-project duplicate fails uniqueness. The fixture inserts the other project's row administratively, so this shows what the current schema permits and what the reader filters. It supplies no evidence about how production ingestion would create or handle such rows.

### 9. Privileged ledger mutation

Migration 0037's trigger rejects changes to immutable evidence during ordinary updates, including by a table owner with the trigger enabled as covered by the E1 test. A privileged login that bypasses trigger execution can still change that evidence. The E2 fixture observes both refusal with the trigger active and a successful privileged change inside a transaction it rolls back. Its administrative login says nothing about who will hold production DDL privileges, how they can assume them, or how their use will be audited.

### 10. Accounting capability registration

The migrated source database has no accounting registration in the CI fixture. The disposable test clone adds exactly one accounting registration, for its fixture guard and project. The disabled lifecycle calls the legacy executor, and the enabled lifecycle omits the observer even when the source executor has one. The source-reference check pins the fixture's definitions and exports without a production composition call site. These checks establish repository and fixture behavior. They do not establish what roles or registrations are present in any deployed environment.

### Forward list

| Item | Decision owner | Reopen when |
| --- | --- | --- |
| 7 | Production composition gathers evidence. Huynh decides any trust-model change. | A production caller is proposed and its call sites, raw SQL access, and role membership can be reviewed. |
| 8 | Production composition reviews real ingestion. Huynh decides any cross-project trust-model change. | Production ingestion and reconciliation can show who writes settlements and how cross-project ledger references arise, or a proposed reader cannot retain the two-key binding. |
| 9 | Huynh decides the operational trust boundary. | Production DB ownership, elevation and audit plans identify who can alter or disable the trigger and what evidence is available for their actions. |
| 10 | Production composition proposes the registration. Huynh decides any change to the trust boundary. | Production accounting needs a named login and project scope, with deployment and revocation procedures available for review. |

E3 owns recovery of unresolved holds after E2-2 exhausts its retries. The E2-3 one-statement alternative remains unprobed and deferred. Reopen it only if production composition requires sharing the connection during the write segment, then probe it separately.

## E3-1 fixture reconciliation

The reconciler is opt-in and accepts only a project and cost session. It reads committed accounting links and hold/release state from the fixture database. Each conversion uses E2-2's exact ledger-link lookup and a fresh caller-supplied host transaction deadline. A deadline returns an `incomplete` attempt. After the retry limit, a still-pending link is reported as `unresolved`. Already converted links are reported as `converted` on repeat runs without another write.

An unreleased hold without a link is reported as `orphan_hold` with its reservation ID. It stays reserved, including after an unknown transport outcome or a crash before finalize commits. The reconciler neither creates a ledger nor releases this hold. That policy requires a separate decision.

A final database snapshot reports eligibility to close only when pending links and unreleased holds are absent and both token and cost totals cover the linked ledger actuals. Eligibility describes that snapshot. The reconciler never writes CLOSED, and TASK_BOUND and CLOSE remain locked. The existing conversion authority enforces the converted-ledger lower bound. The PostgreSQL fixture exercises both that bound and completion eligibility.

## E3-2 fixture lifecycle proof

The PostgreSQL 16 and 17 managed-dispatch fixture checks six schedules: success, an EXHAUSTED transition after admission, conversion deadline followed by recovery, a historical unreleased hold, retries with a held session lock, and injected failures before finalize and between its commit and conversion. In the lock case, the fixture observes a second finalizer waiting in PostgreSQL. Recovery reports its bounded retries before the lock is released, then both attempts reach a consistent final state.

Each case checks session totals against ledger actuals and project/task usage. The reconciler's scan checks the converted-ledger lower bound in both columns. Every reservation is accounted for with its persisted link and release state, an unresolved report, or an orphan hold report. The eligibility check leaves the session status intact. An expired or crashed hold without a link remains reserved.

The concurrent schedule interleaves reconciliation after the first of three overlapping lifecycles commits finalize, while the other two have started. At that point the reconciler converts one link and reports the two unlinked holds. The three lifecycles then finish with three ledgers, three converted links and three releases, totaling 15 tokens and 117 µUSD.

## E3-3 handoff to E4

Items 7–10 are carried forward for decision by their owners (*chuyển, không quyết*). Their existing pins run in both PostgreSQL CI jobs. They establish fixture behavior and preserve the current trust boundaries. [PostgreSQL CI](../../../.github/workflows/ci.yml#L2743)

| Open condition | Owner | Current status | Reopen or activate when |
| --- | --- | --- | --- |
| 7. Caller authentication and ledger provenance | Production composition gathers evidence. Huynh decides any trust-model change. | Fixture pins the direct-SQL limits in 75′(b) and case 84. Production caller access is unverified. [Fixture pin](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L659-L691) | A production caller is proposed with reviewable call sites, raw SQL access and role membership. |
| 8. Settlement FK and project scope | Production composition reviews real ingestion. Huynh decides any cross-project trust-model change. | The FK uses the ledger ID alone. The fixture pins the reader's project-plus-ledger join and same-project uniqueness. [Fixture pin](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L693-L717) | Production ingestion and reconciliation can identify who writes settlements and how cross-project references arise, or a proposed reader cannot preserve the two-key join. |
| 9. Trigger 0037 and privileged access | Huynh decides the operational trust boundary. | Ordinary mutation is blocked in the fixture. Superuser bypass and table-owner control remain trust limits. [Fixture pin](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L719-L731) | Production ownership, privilege elevation and audit plans show who can disable or bypass the trigger and how those actions are recorded. |
| 10. Production `accounting` capability | Production composition proposes registration. Huynh decides any trust-boundary change. | Only the disposable fixture registers a principal. Production registration is pending. [Fixture pin](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L636-L657) | A named production login and project scope are needed, with deployment and revocation procedures ready for review. |
| Exclusive ownership on the production pool | Production composition | The fixture wire-queue fence and host deadlines have been exercised. Equivalent behavior on the production pool remains unproven. [Fixture pin](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L519-L615) | A target pool and caller are proposed. Prove exclusion of direct queries and savepoints during finalize writes, deadline rollback and lock release on that pool. Include the 100′ totals-only rollback schedule in the evidence. |
| One statement for totals and ledger/link | Production composition supplies the probe. Claude decides the shape. | Deferred and unprobed in E2-3. | Only if production composition requires connection sharing during the write segment. Probe separately on both PostgreSQL versions before a decision. |
| Release of a hold with no accounting link | Claude decides the accounting policy. Huynh decides changes affecting the owner condition for UNKNOWN. | Outside E3. The reconciler reports `orphan_hold` and leaves the hold reserved. | Evidence on hold age, transport or finalize state, and accounting impact supports a separate release proposal. Escalate any change to the treatment of UNKNOWN to Huynh. |
| Open TASK_BOUND/CLOSE | Huynh | Both remain locked. E3 demonstrated snapshot eligibility only. | E3 and E4 have finished and a separate migration has been reviewed. |
| T2 pilot with real token samples | Huynh | Awaiting an approved real-provider environment. | Huynh approves the environment and the pilot can collect real token samples there. |
| Repeatable readiness report | E4 | Fixture results and open conditions are available. Production evidence and the repeatable report remain pending. | E4 can attach versioned CI evidence and record the available evidence or blocker for each open condition. |

### Raw readiness evidence for E4

E3-1 demonstrated bounded, idempotent recovery by durable accounting link and reporting of unreleased holds without a link. E3-2 demonstrated six lifecycle cases and three overlapping lifecycles with reconciler interleaving. The overlap ended at 15 tokens and 117 µUSD with three ledgers, converted links and releases. The fixture checks the converted-ledger lower bound and reports close eligibility without writing CLOSED. [Reconciler proof](#e3-1-fixture-reconciliation) · [Lifecycle proof](#e3-2-fixture-lifecycle-proof)

For a repeatable report, collect the tested commit, CI run, PostgreSQL versions and pass/fail/skip results from CI. Capture case totals, ledger and release counts, unresolved or orphan outcomes, deadline and lock outcomes, and eligibility from the fixture logs and its read-only assertions against the disposable database. Include separate evidence from the proposed production composition and operating plans for pool ownership, caller and registry access, settlement ingestion and privileged operations. Track missing evidence and deferred decisions by the owners above, and retain the fixture results as fixture evidence.

## N-1 cross-route enrollment model

The managed-dispatch PG fixture models the five routes in the [M-1b route inventory](m-1b-dispatch-inventory-design.md#blocker-b--generation-binding-across-routes). The opt-in gate matches an opaque receipt issued by the fixture authority against its current project, lifecycle, task, execution, lease, epoch, generation, route version and attempt. Route-supplied fields cannot issue a receipt. The fixture permits only the managed stub, denies unclassified and unregistered routes, and checks aggregate journal-start, hold, accounting-link and ledger counts after denials. The generic adapter stub puts preparation behind the gate because real preparation can itself send a request.

This is fixture-model evidence. It does not establish that the real routes are blocked. Production composition owns deployment and the proof that authenticated enrollment covers actual preparation, egress and spawn sites. Prepare/fence 0030 retains its existing scope. TASK_BOUND and CLOSE remain locked.
