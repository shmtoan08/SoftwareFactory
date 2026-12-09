# E4-1 versioned evidence (Issue #23)

These observations apply only to tested commit `6c34ded7b921eec9a3aff0771562575d527a61a5` (*chỉ đúng cho hash này*). The evidence is from CI and disposable fixture databases. Production evidence and readiness conclusions remain for later stages. [Tested commit](https://github.com/shmtoan08/SoftwareFactory/commit/6c34ded7b921eec9a3aff0771562575d527a61a5) · [E3-3 handoff](stage-e1-dispatch-storage.md#e3-3-handoff-to-e4)

## CI record

Main push run **48196652387** concluded successfully after two attempts. The PostgreSQL service startup logs in attempt 1 report PG **16.16** and **17.12**. The accounting visibility test in each job also prints the same version from `SHOW server_version`. [Attempt 1](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/attempts/1) · [Attempt 2](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/attempts/2)

| Check | Attempt 1 | Rerun and final check |
| --- | --- | --- |
| Build, Typecheck, RLS Verification & Test Suite (PG 16-alpine) | Pass. PG 16.16, 533 pass / 0 fail / 6 skip of 539. [Job 147938091011](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/job/147938091011) | Carried forward, pass. |
| Build, Typecheck, RLS Verification & Test Suite (PG 17-alpine) | Pass. PG 17.12, 533 pass / 0 fail / 6 skip of 539. [Job 147938090963](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/job/147938090963) | Carried forward, pass. |
| M6C-3 real gVisor verifier | Pass. [Job 147938090978](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/job/147938090978) | Carried forward, pass. |
| Native Codex sandbox (provider-free) | Pass. [Job 147938090605](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/job/147938090605) | Carried forward, pass. |
| M6C-3 strict Linux external worker | Fail once, at step 6, “Verify real worker filesystem, parent-death, deadline and cleanup”. [Job 147938091075](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/job/147938091075) | Rerun alone on the same commit and passed. [Job 147940915699](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387/job/147940915699) |

No check was skipped. The nine preceding first-parent commits on main all passed the strict Linux external worker check. The failure cause is undetermined. Detailed failure logs were unavailable through the CLI during the E3-3 handoff (`Forbidden`). The record establishes the failed step and the successful retry.

From the repository root, with GitHub CLI access, run:

```sh
repo=shmtoan08/SoftwareFactory
sha=6c34ded7b921eec9a3aff0771562575d527a61a5
run=48196652387
test "$(gh api "repos/$repo/actions/runs/$run" --jq .head_sha)" = "$sha"
for attempt in 1 2; do
  gh api "repos/$repo/actions/runs/$run/attempts/$attempt/jobs" \
    --jq '.jobs[] | [.name,.id,.run_attempt,.conclusion,([.steps[]|select(.conclusion=="failure")|.number]|join(","))] | @tsv'
done
for parent in $(git rev-list --first-parent --skip=1 --max-count=9 "$sha"); do
  gh api "repos/$repo/commits/$parent/check-runs" \
    --jq '.check_runs[]|select(.name=="M6C-3 strict Linux external worker")|[.head_sha,.conclusion,.id]|@tsv'
done
for job in 147938091011 147938090963; do
  gh run view "$run" --repo "$repo" --attempt 1 --job "$job" --log |
    grep -E 'starting PostgreSQL|Digest: sha256:|# (tests|pass|fail|skipped) [0-9]+$|E2-4 item|E3-[12]'
done
```

If CLI log download redirects return `Forbidden`, fetch the decoded job logs using the GitHub connector's workflow job logs operation and the same two attempt-1 job IDs. The service startup lines and final TAP summary are available through that operation.

## Fixture observations

Both PostgreSQL jobs printed the same case totals and eligibility. Outcome order can differ. Ledger/link/release counts below are the results asserted by the fixture before printing the case markers. Here “link” includes a link pending conversion, and an open hold has no release row.

| Case (session suffix) | Tokens / µUSD | Ledgers / links / releases | Open holds and eligibility | Pinned assertion |
| --- | ---: | ---: | --- | --- |
| 9(a), ordinary success (323) | 5 / 39 | 1 / 1 / 1 | 0, eligible | [Success](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L884-L887) |
| 9(b), exhausted after admission (324) | 5 / 39 | 1 / 1 / 1 | 0, eligible, session stays EXHAUSTED | [Exhausted](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L889-L903) |
| 9(c), deadline then recovery (322) | 5 / 39 throughout | 1 / 1 / 0 → 1 / 1 / 1 | 1 unresolved after two reconcile attempts, ineligible → 0, eligible after release | [Deadline and recovery](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L795-L838) |
| 9(d), historical expired hold (325) | 0 / 0 | 0 / 0 / 0 | 1 reported orphan across two scans, ineligible | [Aged hold](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L905-L914) |
| 9(e), lock saturation (326) | 5 / 39 → 10 / 78 | 1 / 1 / 0 → 2 / 2 / 2 | A second finalizer waits in PostgreSQL. After two reconciliation attempts, 1 unresolved and 1 reported orphan, ineligible. After lock release, 0 open, eligible. | [Lock probe and bounded recovery](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L953-L992) |
| 9(f), crashes around finalize (327) | 5 / 39 throughout | 1 / 1 / 0 → 1 / 1 / 1 | Committed link converts. One missing-link hold stays open and is reported, ineligible. | [Crash probes](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L994-L1014) |
| 10, interleaved (328) | 5 / 39 | 1 / 1 / 1 | 2 reported orphans at the snapshot, ineligible | [Interleaving](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L1043-L1050) |
| 10, final (328) | 15 / 117 | 3 / 3 / 3 | 0, eligible, session stays ACTIVE | [Final overlap](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L1056-L1062) |

The `state` query counts linked ledgers, converted timestamps and release timestamps for each reservation. Thus `1|0|0` indicates an existing pending link. The case assertion also counts all session ledgers and all reservations and matches the complete list of reservation IDs to the reconciler outcomes. The totals assertion reads session counters and SQL ledger sums, then compares the project/task usage deltas. The recovery scan independently compares each session counter with converted-ledger actuals and checks completion. Eligibility is a snapshot result. [Per-reservation query](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L293-L300) · [Totals assertion](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L505-L517) · [Recovery scan](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L735-L760) · [Case assertion](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L854-L879)

## Repeat the fixture

Use Bash, Node.js 22, npm, Git, Docker on Linux amd64, and the PostgreSQL client tools `psql`, `createdb` and `dropdb` on PATH. Use an empty throwaway container with its port bound to loopback. Use synthetic data only. The fixture clones the empty migrated source database, writes its test scenario in the clone, then drops its clone and fixture roles. The evidence assertions are read-only queries in that disposable setup. The historical E2 close test writes only inside the clone. E3 checks eligibility and leaves session status intact. No real provider credentials are needed.

1. Check out the exact commit and install dependencies from its lockfile.

   ```sh
   sha=6c34ded7b921eec9a3aff0771562575d527a61a5
   git worktree add --detach ../sf-e4-1 "$sha"
   cd ../sf-e4-1
   test "$(git rev-parse HEAD)" = "$sha"
   npm ci
   ```

2. Run the following block once for each image. The digests are taken from the service pull in the attempt-1 logs above. This prepares a fresh schema through migration 0037. Migration 0002 is the RLS verification matrix. CI applies it separately after 0010. Its DO blocks run assertions without creating schema objects, so this fixture replay omits it. [CI schema setup](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/.github/workflows/ci.yml#L79-L81)

   ```bash
   # PG16.16. For PG17.12 set the second value instead.
   image=postgres@sha256:a0aa83bb6b608d6d3471e79745b6be0fd25f09d1ae6a2ad87bb4b0074816ffbf
   # image=postgres@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0
   (
     set -euo pipefail
     unset PGSERVICE PGSERVICEFILE PGOPTIONS
     export PGPASSWORD="$(node -p 'require("node:crypto").randomBytes(20).toString("hex")')"
     container=$(docker run --rm -d -p 127.0.0.1::5432 \
       -e POSTGRES_PASSWORD="$PGPASSWORD" "$image")
     trap 'docker stop "$container" >/dev/null' EXIT
     export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=postgres PGSSLMODE=disable
     export PGPORT="$(docker port "$container" 5432/tcp | cut -d: -f2)"
     for ((attempt=0; attempt<40; attempt++)); do
       if psql -XAtqc "SELECT 1" >/dev/null 2>&1; then break; fi
       sleep 1
     done
     psql -XAt -v ON_ERROR_STOP=1 -c 'SHOW server_version'
     for migration in "$PWD"/packages/database/migrations/*.sql; do
       case "$migration" in */0002_*) continue ;; esac
       psql -Xq -v ON_ERROR_STOP=1 -f "$migration"
     done
     node packages/database/tests/telemetry-managed-dispatch-fixture.mjs
   ) 2>&1 | tee "fixture-${image##*:}.log"
   test "${PIPESTATUS[0]}" -eq 0
   ```

3. Check the fixture exit status and read the case markers with `grep -E 'E2-4 item|E3-[12]' fixture-*.log`. Use the assertions linked above for the counts behind the markers. For the full suite, use the recorded PostgreSQL CI jobs' `Execute Full Test Suite` results. For a fresh full run on the same SHA, rerun the workflow and record the new attempt and observed service versions separately because the workflow uses floating major-version tags.

4. To audit the read/write boundary and unchanged fixture sources, run the diff from a checkout of the E4-1 evidence commit and grep the pinned fixture. The grep also shows scenario setup, simulated failures and cleanup writes. Those execute in the fixture clone. Schema installation executes against the disposable source container.

   ```sh
   git diff --name-status 6c34ded7b921eec9a3aff0771562575d527a61a5 HEAD
   git grep -nE 'createdb|dropdb|INSERT|UPDATE|DELETE|SELECT|pg_blocking_pids' \
     6c34ded7b921eec9a3aff0771562575d527a61a5 -- packages/database/tests/telemetry-managed-dispatch-fixture.mjs
   ```

## Evidence coverage for the ten handoff conditions

| Condition | Evidence at the tested SHA |
| --- | --- |
| Caller authentication and ledger provenance | Item 7 fixture marker and assertions pin the two direct-SQL limits. Production caller scope remains pending. |
| Settlement FK and project scope | Item 8 pins the cross-project row and project-qualified reader. Real ingestion evidence remains pending. |
| Trigger 0037 and privileged access | Item 9 pins ordinary mutation rejection and privileged bypass. The operational trust decision remains with Huynh. |
| Production `accounting` registration | Item 10 checks clone-only registration, opt-in composition and disabled hooks. Production registration remains pending. |
| Exclusive ownership on the production pool | The E2-3 fixture pins the savepoint/raw SQL fence and reset rollback. Evidence on the production pool remains pending. |
| One statement for totals and ledger/link | E2-3 records the deferment and the condition for a separate probe. |
| Release of a hold with no link | Cases 9(d) and 9(f) pin orphan reporting with zero release for the unlinked hold. The accounting decision remains separate. |
| Open TASK_BOUND/CLOSE | E3 observes eligibility and unchanged session status. Gate changes remain behind E4 and separate migration review. |
| T2 pilot with real token samples | The handoff records the approved-environment dependency. The fixture provides synthetic inputs only. |
| Repeatable readiness report | This record supplies versioned fixture and CI inputs. Production evidence and assessment remain pending. |

[Handoff status and owners](stage-e1-dispatch-storage.md#e3-3-handoff-to-e4) · [Fixture pins and ownership](https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L519-L731) · [Deferred one-statement probe](stage-e1-dispatch-storage.md#e2-3-fixture-ownership)

## E4-2 readiness report

Bằng chứng fixture của E1–E3 đầy đủ theo tiêu chí đã chốt. Nhận định này áp dụng cho SHA và [CI run 48196652387](https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387) đã ghim ở trên. Các điều kiện còn thiếu bằng chứng production gồm caller thật, ingestion settlement, vận hành đặc quyền, đăng ký `accounting`, quyền sở hữu kết nối trên pool thật, phương án một statement nếu cần chia sẻ kết nối, chính sách release hold không link, TASK_BOUND/CLOSE và T2.

| Điều kiện | Chủ sở hữu | Trạng thái | Bằng chứng hoặc blocker | Mở lại khi |
| --- | --- | --- | --- | --- |
| 7. Caller-auth và nguồn gốc ledger | Production composition thu bằng chứng. Huynh quyết thay đổi mô hình tin cậy. | chưa có bằng chứng production | Bằng chứng fixture ghim 75′(b) và ca 84. Blocker là thiếu caller thật, điểm gọi, quyền SQL trực tiếp và role membership. [Test mục 7][pin7] | Có caller production được đề xuất và có thể rà các quyền và điểm gọi đó. |
| 8. FK settlement và phạm vi project | Production composition rà ingestion. Huynh quyết thay đổi mô hình tin cậy xuyên project. | chưa có bằng chứng production | Bằng chứng fixture ghim lookup bằng project và ledger dù FK chỉ tham chiếu ledger. Blocker là thiếu bằng chứng về writer và reconciliation thật. [Test mục 8][pin8] | Xác định được writer và nguồn tham chiếu xuyên project trong ingestion thật, hoặc reader đề xuất không giữ được hai khóa. |
| 9. Trigger 0037 và quyền đặc biệt | Huynh quyết ranh giới tin cậy vận hành. | chưa có bằng chứng production | Bằng chứng fixture ghim từ chối sửa khi trigger hoạt động và giới hạn bypass của quyền đặc biệt. Blocker là thiếu kế hoạch ownership, nâng quyền và audit. [Test mục 9][pin9] | Có kế hoạch nêu ai có thể tắt hoặc vượt trigger và thao tác đó được audit ra sao. |
| 10. Đăng ký production capability `accounting` | Production composition đề xuất đăng ký. Huynh quyết thay đổi ranh giới tin cậy. | chưa có bằng chứng production | Bằng chứng fixture chỉ thấy đăng ký trong clone và kiểm chứng đường mặc định tắt. Blocker là thiếu login, project scope và quy trình cấp, thu hồi quyền. [Test mục 10][pin10] | Có nhu cầu đăng ký cho login và project cụ thể, kèm quy trình triển khai và thu hồi để review. |
| Độc quyền kết nối trên pool thật | Production composition | chưa có bằng chứng production | Bằng chứng fixture kiểm tra chặn SQL trực tiếp và savepoint trong đoạn ghi, cùng rollback khi reset. Blocker là thiếu kiểm chứng tương đương trên pool và caller đích. [Test E2-3][pool] | Có pool và caller đích để kiểm chứng đoạn ghi độc quyền, deadline, rollback, nhả khóa và lịch 100′. |
| Một statement cho totals và ledger/link | Production composition cung cấp probe. Claude quyết thiết kế. | chưa có bằng chứng production. Đang hoãn. | Blocker là chưa có yêu cầu chia sẻ kết nối trong đoạn ghi và chưa có probe cho phương án này. [Quyết định hoãn][handoff] | Chỉ khi production composition buộc chia sẻ kết nối trong đoạn ghi. Probe trên cả hai bản PG trước khi Claude quyết. |
| Release hold không có accounting link | Claude quyết chính sách hạch toán. Huynh quyết thay đổi ảnh hưởng điều kiện UNKNOWN. | chưa có bằng chứng production | Bằng chứng fixture ghim báo `orphan_hold` và giữ hold ở ca 9(d), 9(f). Blocker là thiếu dữ liệu tuổi hold, trạng thái transport/finalize và ảnh hưởng hạch toán. [Ca 9(d), 9(f)](#fixture-observations) | Có dữ liệu đủ cho đề xuất release riêng. Chuyển Huynh nếu đề xuất chạm điều kiện UNKNOWN. |
| TASK_BOUND/CLOSE | Huynh quyết mở cổng. | chưa có bằng chứng production. Hai cổng vẫn khóa. | Bằng chứng fixture chỉ ghi eligibility tại snapshot và xác nhận E3 giữ trạng thái session. Blocker là E4 chưa kết thúc và chưa có migration riêng được review. [Ca 10](#fixture-observations) · [Điều kiện gốc][handoff] | Sau khi hoàn thành E3 và E4, có migration riêng đã được review. |
| T2 pilot với token thật | Huynh quyết môi trường và pilot. | chưa có bằng chứng production | Blocker là chưa có môi trường provider thật được duyệt để thu mẫu token. Dữ liệu fixture là dữ liệu tổng hợp. [Điều kiện gốc][handoff] | Huynh duyệt môi trường và có thể thu mẫu token thực tế tại đó. |
| Khả năng tái lập báo cáo readiness | E4 | bằng chứng fixture. Quy trình tái chạy đã ghi. | Có SHA, run, image digest, số liệu và quy trình tái chạy. Bằng chứng production còn thiếu được ghi ở từng dòng trên. [CI](#ci-record) · [Tái chạy](#repeat-the-fixture) | Khi đổi SHA, run, phiên bản PG hoặc có bằng chứng mới cho một điều kiện. |
| Báo cáo readiness E4-2 | E4 | bằng chứng fixture. Báo cáo đã ghi theo SHA. | Đã đối chiếu 10 điều kiện của E3-3 với bằng chứng E4-1 hoặc blocker. Các quyết định còn mở thuộc chủ sở hữu trong bảng này. [Đối chiếu E4-1](#evidence-coverage-for-the-ten-handoff-conditions) · [CI gốc][ci] | Khi nguồn bằng chứng thay đổi hoặc chủ sở hữu cung cấp dữ liệu để gỡ blocker. |

[pin7]: https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L659-L691
[pin8]: https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L693-L717
[pin9]: https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L719-L731
[pin10]: https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L636-L657
[pool]: https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/packages/database/tests/telemetry-managed-dispatch-fixture.mjs#L519-L615
[handoff]: https://github.com/shmtoan08/SoftwareFactory/blob/6c34ded7b921eec9a3aff0771562575d527a61a5/docs/agent-efficiency/t1/stage-e1-dispatch-storage.md#L215-L226
[ci]: https://github.com/shmtoan08/SoftwareFactory/actions/runs/48196652387

## E4-3 independent rerun and handoff

Kit, Huynh’s review agent, independently reran the procedure on the Muse VM on 2026-12-09, approximately 21:38–21:54 JST. The VM ran Ubuntu 24.04.5 LTS, Node.js v22.21.0, and PostgreSQL from apt.postgresql.org (PGDG `16.16-1.pgdg24.04+1` and `17.12-1.pgdg24.04+1`). Kit used a clean clone at `6c34ded7b921eec9a3aff0771562575d527a61a5` and changed no tracked files. These observations apply only to that SHA.

| Evidence | Independent cross-check |
| --- | --- |
| CI metadata and logs | Kit checked the head SHA and final success after two attempts via GitHub API and job logs. PG16 and PG17 succeeded, with service startup reporting 16.16 and 17.12 and pull digests beginning `sha256:a0aa83bb` and `sha256:cc4e2396`, respectively. Both TAP summaries reported 539 tests, 533 pass, 0 fail and 6 skip. [CI run][ci] |
| Strict Linux external worker | Attempt 1 failed at step 6. The isolated rerun on the same SHA passed in job 147940915699. All nine preceding first-parent commits passed this check. The cause of the initial failure remains undetermined. [CI record](#ci-record) |
| Fixture totals and outcomes | All E4-1 quantitative results matched on both versions. Cases 9(a), 9(b) and 9(c) each returned 5 tokens / 39 µUSD, converted and eligible. Session 9(b) remained EXHAUSTED. Case 9(d) returned 0 / 0, orphan hold and ineligible. Case 9(e) returned 10 / 78, two converted and eligible. Case 9(f) returned 5 / 39, one orphan and one converted, ineligible. Case 10 returned 5 / 39 and ineligible at the intermediate snapshot, then 15 / 117, three converted and eligible. The final snapshot had three ledgers, three links, three releases and zero open holds. [Fixture observations](#fixture-observations) |
| Fixture markers and exit status | Both runs through the loopback proxy exited 0. The markers for pins 7–10, the E3-1 reconciler and the E2-3 fence/reset matched the original text. [Pin 7][pin7] · [Pin 8][pin8] · [Pin 9][pin9] · [Pin 10][pin10] · [Fence/reset][pool] |

Two differences were observed:

1. The outcome order in 9(f) and the intermediate case 10 marker varied across runs. The outcome sets, totals and eligibility matched. The original two CI job logs also differ at those same points, as allowed by the E4-1 note on outcome order.
2. The first direct-loopback attempt failed the auxiliary E2-3 reset error assertion. After `pg_terminate_backend`, the test expects `/terminating connection|closed|57P01/i`, but direct loopback produced `read ECONNRESET` on both Node 24 and Node 22. Kit attributed this to a socket RST obscuring the FATAL 57P01 message. Through a TCP loopback proxy simulating docker-proxy, the full fixture passed on both PostgreSQL versions, including the post-reset data assertions for totals `[0,0]` and state `0|0|0`. Kit recorded a socket-layer difference. The data assertions passed in the proxied runs. [Reset assertion][pool]

For this independent run, Kit substituted disposable local PGDG clusters and datadirs for Docker containers. The server versions matched exactly, with PGDG builds using glibc and the CI Alpine builds using musl. Kit used loopback trust authentication in those disposable clusters, a loopback TCP proxy to emulate the original Docker connection path, and a separate clone in place of a worktree.

### Blocker handoff by owner

The following handoff preserves the eleven E4-2 entries, their owners, status, evidence or blockers, and reopening conditions.

| Điều kiện | Chủ sở hữu | Trạng thái | Bằng chứng hoặc blocker | Mở lại khi |
| --- | --- | --- | --- | --- |
| 7. Caller-auth và nguồn gốc ledger | Production composition thu bằng chứng. Huynh quyết thay đổi mô hình tin cậy. | chưa có bằng chứng production | Bằng chứng fixture ghim 75′(b) và ca 84. Blocker là thiếu caller thật, điểm gọi, quyền SQL trực tiếp và role membership. [Test mục 7][pin7] | Có caller production được đề xuất và có thể rà các quyền và điểm gọi đó. |
| 8. FK settlement và phạm vi project | Production composition rà ingestion. Huynh quyết thay đổi mô hình tin cậy xuyên project. | chưa có bằng chứng production | Bằng chứng fixture ghim lookup bằng project và ledger dù FK chỉ tham chiếu ledger. Blocker là thiếu bằng chứng về writer và reconciliation thật. [Test mục 8][pin8] | Xác định được writer và nguồn tham chiếu xuyên project trong ingestion thật, hoặc reader đề xuất không giữ được hai khóa. |
| 9. Trigger 0037 và quyền đặc biệt | Huynh quyết ranh giới tin cậy vận hành. | chưa có bằng chứng production | Bằng chứng fixture ghim từ chối sửa khi trigger hoạt động và giới hạn bypass của quyền đặc biệt. Blocker là thiếu kế hoạch ownership, nâng quyền và audit. [Test mục 9][pin9] | Có kế hoạch nêu ai có thể tắt hoặc vượt trigger và thao tác đó được audit ra sao. |
| 10. Đăng ký production capability `accounting` | Production composition đề xuất đăng ký. Huynh quyết thay đổi ranh giới tin cậy. | chưa có bằng chứng production | Bằng chứng fixture chỉ thấy đăng ký trong clone và kiểm chứng đường mặc định tắt. Blocker là thiếu login, project scope và quy trình cấp, thu hồi quyền. [Test mục 10][pin10] | Có nhu cầu đăng ký cho login và project cụ thể, kèm quy trình triển khai và thu hồi để review. |
| Độc quyền kết nối trên pool thật | Production composition | chưa có bằng chứng production | Bằng chứng fixture kiểm tra chặn SQL trực tiếp và savepoint trong đoạn ghi, cùng rollback khi reset. Blocker là thiếu kiểm chứng tương đương trên pool và caller đích. [Test E2-3][pool] | Có pool và caller đích để kiểm chứng đoạn ghi độc quyền, deadline, rollback, nhả khóa và lịch 100′. |
| Một statement cho totals và ledger/link | Production composition cung cấp probe. Claude quyết thiết kế. | chưa có bằng chứng production. Đang hoãn. | Blocker là chưa có yêu cầu chia sẻ kết nối trong đoạn ghi và chưa có probe cho phương án này. [Quyết định hoãn][handoff] | Chỉ khi production composition buộc chia sẻ kết nối trong đoạn ghi. Probe trên cả hai bản PG trước khi Claude quyết. |
| Release hold không có accounting link | Claude quyết chính sách hạch toán. Huynh quyết thay đổi ảnh hưởng điều kiện UNKNOWN. | chưa có bằng chứng production | Bằng chứng fixture ghim báo `orphan_hold` và giữ hold ở ca 9(d), 9(f). Blocker là thiếu dữ liệu tuổi hold, trạng thái transport/finalize và ảnh hưởng hạch toán. [Ca 9(d), 9(f)](#fixture-observations) | Có dữ liệu đủ cho đề xuất release riêng. Chuyển Huynh nếu đề xuất chạm điều kiện UNKNOWN. |
| TASK_BOUND/CLOSE | Huynh quyết mở cổng. | chưa có bằng chứng production. Hai cổng vẫn khóa. | Bằng chứng fixture chỉ ghi eligibility tại snapshot và xác nhận E3 giữ trạng thái session. Blocker là E4 chưa kết thúc và chưa có migration riêng được review. [Ca 10](#fixture-observations) · [Điều kiện gốc][handoff] | Sau khi hoàn thành E3 và E4, có migration riêng đã được review. |
| T2 pilot với token thật | Huynh quyết môi trường và pilot. | chưa có bằng chứng production | Blocker là chưa có môi trường provider thật được duyệt để thu mẫu token. Dữ liệu fixture là dữ liệu tổng hợp. [Điều kiện gốc][handoff] | Huynh duyệt môi trường và có thể thu mẫu token thực tế tại đó. |
| Khả năng tái lập báo cáo readiness | E4 | bằng chứng fixture. Quy trình tái chạy đã ghi. | Có SHA, run, image digest, số liệu và quy trình tái chạy. Bằng chứng production còn thiếu được ghi ở từng dòng trên. [CI](#ci-record) · [Tái chạy](#repeat-the-fixture) | Khi đổi SHA, run, phiên bản PG hoặc có bằng chứng mới cho một điều kiện. |
| Báo cáo readiness E4-2 | E4 | bằng chứng fixture. Báo cáo đã ghi theo SHA. | Đã đối chiếu 10 điều kiện của E3-3 với bằng chứng E4-1 hoặc blocker. Các quyết định còn mở thuộc chủ sở hữu trong bảng này. [Đối chiếu E4-1](#evidence-coverage-for-the-ten-handoff-conditions) · [CI gốc][ci] | Khi nguồn bằng chứng thay đổi hoặc chủ sở hữu cung cấp dữ liệu để gỡ blocker. |
