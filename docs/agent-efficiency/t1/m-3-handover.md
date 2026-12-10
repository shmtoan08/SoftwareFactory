# M-3 handover to Huynh (Issue #23)

Guard kỹ thuật sẵn sàng và đang khóa. Các điều kiện ở bảng dưới còn thiếu bằng chứng theo từng dòng. Quyết định mở thuộc Huynh.

The reviewed chain consists of M-0 (`869fed0`), M-1a (`95d77e0`), M-1b (`7ef8447`) and M-2 (`4943a77a7c6e601337e49e1d965fafc5b335d697`). The gated CLOSE results are fixture evidence. [M-0 inventory](m-0-task-bound-close-inventory.md#condition-inventory) · [M-1a evidence](m-1a-fixture-evidence.md) · [M-1b design](m-1b-dispatch-inventory-design.md) · [M-2](m-2-gated-lifecycle-close.md) · [M-2 CI 5/5](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48436003533)

## Decision handover

| Condition | Status | Evidence | Blocker or limit | Decision owner |
| --- | --- | --- | --- | --- |
| mapping — T1 theo thiết kế chưa-xác-minh (migration 0020: `telemetry.observations` chỉ chứa bằng chứng chưa xác minh, `missing_reason='mapping-unverified'`), không có nguồn để guard kiểm | Open E1 blocker | [0020, L41–65](../../../packages/database/migrations/0020_t1_unverified_observations.sql#L41-L65) | An authoritative mapping source remains to be decided. | Huynh |
| terminal workflow độc lập với settlement — không tồn tại trước close, `lifecycle_events` không dùng được vì vòng tròn. | Open E1 blocker | [Contract §7, L105–107](dispatch-inflight-authority-contract.md#L105-L107) · [M-2 limits](m-2-gated-lifecycle-close.md#remaining-limits-and-decisions) | An independent pre-close terminal workflow source bound to the same scope remains to be decided. | Huynh |
| Gate absence and locked state (5a, 7–8, 12) | Verified in fixture. Default remains locked. | [0038, L29–49][gate] · [Absent/default-locked cases][locked] | Deployment activation and gate authorization remain separate decisions. | Huynh |
| Complete E1 evidence (5b′) | Verified in fixture | Two attempts each have a journal start, settlement and TERMINAL, invocation, HMAC certificate, finalized ledger with usage, and CONVERTED accounting link. [0038 predicate][predicate] · [Positive fixture][positive] | Mapping and independent terminal workflow remain open above. | Huynh for any later activation |
| Missing evidence, mismatched scope and incomplete accounting (5c′, 5d, 9′) | Verified in fixture | Distinct rejection reasons for missing start, TERMINAL, settlement, invocation, HMAC certificate, ledger, link or conversion. The fixture also exercises extra starts, absent, empty or duplicate inventory, invalid cutoff, project/generation mismatch, open holds and totals shortfall. [Scope negatives][scope] · [Evidence negatives][negative] | Journal coverage outside the authorized fixture boundary remains unproved. | Huynh for any later activation |
| Independent frozen roster and observer independence (5e, 5h, 5i, 5j) | Verified in fixture | The named input freezes expected IDs before journal reads. Changing the fixture plan afterward leaves the frozen value intact. Adding a `mapping-unverified` observation leaves the outcome intact. The predicate does not read observers or lifecycle events. [Predicate][predicate] · [Roster and observer tests][positive] | journal + roster không phát hiện call bypass cả hai boundary | Huynh for deployed coverage |
| Takeover and negative side effects (5f, 5g) | Verified in fixture | Stale Start rejects and late settlement keeps its original ledger and generation. Negative cases leave gate and lifecycle state intact. The SQL fixture uses no provider. [Takeover and mutation checks][takeover] | Scope remains one managed 0030 lease/generation. Deny across routes is open. | Huynh for broader binding |
| Gated CLOSE write (13′) | Verified in rollback-only fixture | With a simulated open gate, the new function appends a CLOSE event with exact predecessor, outcome and operator actor. Re-lock denies another call. Legacy CLOSE still rejects in both states. [Actual gated write test][close-test] | The simulated write was confined to a disposable transaction. | Huynh for activation |
| Cross-route deny, Blocker B | Open | [Prepare/fence 4′](m-1a-fixture-evidence.md#L10) · [Route and seam inventory](m-1b-dispatch-inventory-design.md#blocker-b--generation-binding-across-routes) | Only the 0030 Prepare/fence path was proved. A common authenticated enrollment check before preparation, then egress or spawn, is still missing deployment evidence. | Huynh |
| Actual TASK_BOUND writes | Locked | [0017 CALL_ONLY constraint](../../../packages/database/migrations/0017_t1_telemetry_authority_foundation.sql#L27-L34) · [0019 writer](../../../packages/database/migrations/0019_t1_lifecycle_storage.sql#L88-L106) | TASK_BOUND chưa biểu diễn/ghi được; mở cổng CLOSE không kéo theo TASK_BOUND | Huynh, separate future decision |
| Deployed inventory boundary | Open | [M-1b source candidates](m-1b-dispatch-inventory-design.md#blocker-a--inventory-candidates) | Decide journal-only coverage or a separately authorized durable production roster. The fixture roster is a test input. | Huynh, with production composition evidence |
| 7. Caller authentication and provenance | Open | [E4 disposition, L179][composition] | Missing real caller inventory, SQL access and role evidence for 75′(b) and 84. | Huynh decides. Production composition gathers evidence. |
| 8. Settlement FK and project scope | Open | [E4 disposition, L180][composition] | Fixture reader uses both keys. Real ingestion and cross-project authority are still unverified. | Huynh decides. Production composition reviews ingestion. |
| 9. Trigger 0037 and privileged operations | Open | [E4 disposition, L181][composition] | Missing production ownership, elevation and audit evidence for bypass or disabling of the trigger. | Huynh |
| 10. Production capability `accounting` | Open | [E4 disposition, L182][composition] | Missing approved login, project scope, grant and revocation procedures. | Huynh decides. Production composition proposes registration. |
| Production pool ownership | Open | [E4 pool disposition, L183][composition] | Need equivalent query/savepoint exclusion, deadline, rollback and lock-release evidence on the real pool, including schedule 100′. | Production composition supplies evidence. Huynh decides activation. |
| Lock contention and HMAC provenance | Fixture limitations recorded | [0038 gated writer][writer] · [0037 verification service test](../../../packages/database/tests/telemetry-dispatch-settlement-service.mjs) | NOWAIT/SHARE can make CLOSE return `55P03` during unrelated concurrent writes. A retry needs a fresh transaction and renewed predicate checks. The M-2 HMAC certificate is synthetic. HMAC verification trust rests on the separate 0037 service suite. | Huynh for operational acceptance |

predicate đạt không đồng nghĩa đủ điều kiện hợp đồng §7

## Gate state change procedure for a future approved operation

The three-argument `telemetry.close_lifecycle` from 0025 still delegates to the 0024 guard and rejects with `23514 Lifecycle coverage authority unavailable`. Its behavior is independent of gate state. The separate `telemetry.close_lifecycle_gated(close_dispatch_scope, text)` checks operator authority, then the gate and completeness, then appends a CLOSE event. The function is SECURITY DEFINER with NOLOGIN owner `telemetry_owner` and fixed `search_path=pg_catalog`. Its execute role is `telemetry_operator` with the existing project-bound operator authorization. [0025 wrapper](../../../packages/database/migrations/0025_t1_lifecycle_review_fixes.sql#L55-L64) · [0024 guard](../../../packages/database/migrations/0024_t1_lifecycle_semantics.sql#L162-L176) · [0038 writer][writer]

1. Huynh records the approved project, lifecycle, execution reference and generation reference, the authorized operations principal and the rollback decision. Gate authority is separate from permission to call CLOSE.
2. The approved operations principal uses the NOLOGIN group role `telemetry_close_gate_admin`. The gate table has FORCE RLS. That role has INSERT and column-level UPDATE on `enabled` for gate changes. Application roles, including `app_runtime`, have no gate-write privileges. The migration assigns no members and seeds no rows.
3. In the future authorized transaction, verify the full four-column key against the approval. Change only the selected scope, creating the single gate row if necessary. Read the exact scoped row before commit and verify the key and new state. After commit, repeat the read in a fresh transaction, also checking the set of enabled rows for any unintended scope. To re-lock, the same principal sets the selected row to disabled and repeats the verification.
4. An absent or false row keeps the scope locked. Treat a lock error as a failed attempt and retry only in a new transaction under the approved operating procedure. A CLOSE operator must still supply the named input and satisfy the predicate.

M-3 performed no gate state change. The following check is read-only and can be replayed against a disposable database migrated at the handover commit.

```sql
BEGIN READ ONLY;
SELECT count(*) AS gate_rows, count(*) FILTER (WHERE enabled) AS enabled_rows
FROM telemetry.lifecycle_close_gates;
SELECT pg_get_constraintdef(oid) AS binding_constraint
FROM pg_constraint
WHERE conrelid = 'telemetry.invocations'::regclass
  AND conname = 'invocations_binding_state_check';
ROLLBACK;
```

The PG16 and PG17 disposable migration checks returned zero gate rows and zero enabled rows, with the CHECK still restricted to `CALL_ONLY`. No production database was queried. The M-3 diff contains documentation only. Migration 0038 contains no gate-row seed or enable operation.

[gate]: ../../../packages/database/migrations/0038_t1_gated_lifecycle_close.sql#L29-L49
[predicate]: ../../../packages/database/migrations/0038_t1_gated_lifecycle_close.sql#L116-L242
[writer]: ../../../packages/database/migrations/0038_t1_gated_lifecycle_close.sql#L244-L287
[positive]: ../../../packages/database/tests/telemetry-gated-close.sql#L109-L134
[locked]: ../../../packages/database/tests/telemetry-gated-close.sql#L136-L161
[scope]: ../../../packages/database/tests/telemetry-gated-close.sql#L163-L188
[negative]: ../../../packages/database/tests/telemetry-gated-close.sql#L190-L233
[takeover]: ../../../packages/database/tests/telemetry-gated-close.sql#L235-L291
[close-test]: ../../../packages/database/tests/telemetry-gated-close.sql#L293-L313
[composition]: e4-1-versioned-evidence.md#L179-L183
