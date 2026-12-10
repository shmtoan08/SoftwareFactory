# M-2 gated lifecycle CLOSE (Issue #23)

Migration 0038 adds a separate `telemetry.close_lifecycle_gated(close_dispatch_scope, text)` entry point. It uses the existing project-bound operator check. Gate absence or a disabled row rejects. The migration creates no gate rows and assigns no login or role membership. The dedicated gate administration role has no login. Deploying or authorizing its use is a separate operations decision. Existing `close_lifecycle`, `close_lifecycle_c2_legacy` and `register_call` retain their earlier definitions.

The named input carries project, lifecycle, execution, generation, cutoff and the independent expected attempt IDs. The predicate captures the array as a local value before reading the journal, and checks expected and observed starts in both directions. No inventory or an unexplained empty inventory rejects. The current technical boundary is one explicit 0030 lease/generation in the managed route. The predicate conservatively rejects a lifecycle with starts in another generation. The fixture uses a disposable, typed roster and supplies no production roster table or writer.

The E1 check reads the journal start, exact terminal dispatch event, ledger settlement and invocation, exact HMAC verification certificate, finalized ledger actuals and converted accounting link. It rejects open holds, including orphan holds, and checks accounted totals. Cutoff bounds apply to the scoped start set and required evidence. Observations are outside the predicate. The only lifecycle event reads occur during the append step.

The gated entry point locks the gate against concurrent changes and uses the same lifecycle advisory key as the existing lifecycle writer. It locks the task and lease against takeover and takes non-waiting SHARE locks on the reservation, dispatch event, link and release tables before the predicate. These table locks are deliberately conservative and may cause an unrelated busy writer to make a close attempt fail with a lock error. The close runs in READ COMMITTED and rejects contention before the append. A passing predicate allows exactly one new CLOSE chain event using the previous sequence and digest, with server-generated event ID, actor, time and digest. The gated fixture uses this actual write path, then restores the lock and rolls back all fixture data.

## Remaining limits and decisions

- journal + roster không phát hiện call bypass cả hai boundary
- TASK_BOUND chưa biểu diễn/ghi được; mở cổng CLOSE không kéo theo TASK_BOUND
- predicate đạt không đồng nghĩa đủ điều kiện hợp đồng §7
- Blocker còn mở (Huynh): mapping — T1 theo thiết kế chưa-xác-minh (migration 0020), không có nguồn để guard kiểm
- Blocker còn mở (Huynh): terminal workflow độc lập với settlement — không tồn tại trước close, `lifecycle_events` không dùng được vì vòng tròn.
- Deny xuyên route vẫn là blocker mở (Huynh, bàn giao M-3).

The PG16/PG17 CI checks roll back a first application of 0038, verify that no gate table remains, apply and reapply it, compare the legacy function definitions by catalog checksum, and run the rollback-only gated CLOSE fixture. The fixture temporarily hides individual durable records to verify the diagnostic for each missing piece. It tests an independent roster, old-generation settlement and stale start rejection, and repeats completeness with an unverified observation present and absent. The fixture neither imports nor invokes a provider. Only the rollback-only fixture simulates an enabled gate.
