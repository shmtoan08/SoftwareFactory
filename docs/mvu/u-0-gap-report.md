# U-0 · Khoảng cách tới giao việc và duyệt trên Dashboard

[Issue #40](https://github.com/shmtoan08/SoftwareFactory/issues/40) · 17/12/2026 · Trích dòng trên [main tại `34d4dc1`](https://github.com/shmtoan08/SoftwareFactory/tree/34d4dc1d90d3018220be7ebd14c8d7ad6012cef3). Đây là rà soát mã nguồn. Các test được dẫn là bằng chứng về phạm vi fixture.

**Có thể làm giao diện U-1 trên API hiện có. Hai việc chặn vận hành thật là dựng host WNA (mục 3) và chứng minh Docker cùng reviewer độc lập thực sự được dùng cho đúng candidate (mục 10).** Chưa thấy cần migration cho phương án một task tuần tự mỗi repo.

Các tiền đề sau đã được review ĐẠT và nằm ngoài phạm vi rà lại. `f49154a` khóa CAS vào repo đăng ký, `14f8ec3` khóa candidate/import/bootstrap, `e0fefd4` khóa worktree/push theo bản sao đăng ký của host (bảng tại `docs/mvu/u-0.5b-repo-path-classification.md:11-24`). `34d4dc1` khóa verdict tự khai vào fixture tường minh, production từ chối trước ghi (`docs/mvu/u-0.5d-evidence-writes.md:5,13,46-48`).

## 1. Tạo task và theo dõi Ready

- `POST /api/v1/projects/:p/tasks` nhận `title` và `task_contract`, trả 201. Có `HttpCoreApiClient.createTask`. Grep `.createTask(` trong `apps/`, `packages/`, `scripts/` ngoài test không thấy CLI giao task riêng (`apps/core-api/src/http-server.ts:609-633,1746-1763`, `package.json:15-21`). Core kiểm tra quyền ghi và RLS rồi chuyển contract cho store (`apps/core-api/src/index.ts:200-204,649-690,720-741`).
- PG lưu `tasks.task_contract_json` và đặt `Ready` ngay khi INSERT, base mặc định từ project. Bộ nhớ làm tương tự (`packages/database/src/postgres-pool.ts:2916-2955`, `packages/database/src/index.ts:875-888`). Dispatch cấp lease riêng (`apps/core-api/src/http-server.ts:1320-1334`).
- Stage 7 ghép `allowed_files` với protected paths và hash chính sách từ bootstrap. Cả lập kế hoạch và áp dụng change request đều tạo `task_plan_links` (`packages/product-pipeline/src/planning-service.ts:347-360`, `packages/database/src/postgres-pool.ts:7433-7462,7764-7784`). Danh sách task theo session của [#22](https://github.com/shmtoan08/SoftwareFactory/issues/22) đòi liên kết này, trong khi INSERT trực tiếp ở trên không tạo nó (`apps/web/src/dashboard-data/client.ts:92-105`, `packages/database/src/postgres-pool.ts:8741-8750`). **Theo dõi task mới bằng ID** qua `GET /api/v1/projects/:p/tasks/:t` và chỉ hiển thị trường cần thiết (`apps/core-api/src/http-server.ts:651-667`, `apps/core-api/src/index.ts:743-750`).
- POST hiện chỉ kiểm tra sự hiện diện của title/contract và kiểu danh sách phụ thuộc. `TaskContractSpec` là interface (`apps/core-api/src/http-server.ts:612-626`, `packages/task-contract/src/index.ts:3-12`). U-1 cần form và kiểm tra runtime tại Core trước ghi, gồm title không trắng, kiểu, giới hạn, glob tương đối an toàn và `allowed_files` không rỗng. Lấy chính sách bảo vệ, hash và base từ nguồn tin cậy của project. Có thể dùng lại `packages/database/src/m6b-validation.ts:476-518` sau kiểm tra kiểu.

## 2. Duyệt và tự duyệt

**Có chỗ cắm hợp lệ.** Dùng `POST /api/v1/projects/:p/tasks/:t/approvals` → `submitHumanApproval` và Web POST tương ứng (`apps/core-api/src/http-server.ts:1305-1318,1557-1579`, `apps/web/src/index.ts:2491-2566`). Không cần endpoint duyệt mới ở Core.

- Token và membership đúng project phải cùng cho phép `PROJECT_APPROVER` hoặc `ORG_ADMIN`. **Người tạo có thể tự duyệt nếu có quyền này**. `DEVELOPER` tạo được task nhưng không có quyền duyệt. Task không lưu creator và kiểm tra duyệt không so creator (`apps/core-api/src/index.ts:200-205,633-646,695-709,1212-1236`, `packages/shared-types/src/index.ts:192-209`, `packages/database/src/postgres-pool.ts:5031-5042,5078-5107`). Fixture bộ nhớ dùng cùng `operator` tạo và duyệt (`packages/test-harness/src/m6c-import-adapters.test.ts:51-61,91-95,134-138,364`). Đề xuất cấp quyền duyệt cuối cho Huynh trong project MVU.
- PG yêu cầu `AwaitingHumanApproval`, khớp task/candidate, commit, tree, run PASS và artifact PASS còn hiệu lực. Nếu gửi ID request phải khớp. Riêng APPROVED kiểm tra thêm base, PENDING và hạn (`packages/database/src/postgres-pool.ts:5078-5148,5180-5206`). Core lấy actor từ `verified.principalId`. PG ghi `approval_decisions` với `clock_timestamp()`, ID, hash và quyết định, phát `human.approval_decided` (`apps/core-api/src/index.ts:1233-1249`, `packages/database/src/postgres-pool.ts:5213-5245,5273-5285`).
- APPROVED → `AtomicCasMerge`, REJECTED → `ManualIntervention`, REQUEST_CHANGES → `ReworkRequired` nếu còn lượt, hết lượt → `ManualIntervention`. Đây là bước chuyển trạng thái, CAS là bước riêng (`packages/database/src/postgres-pool.ts:5254-5271`, `apps/core-api/src/http-server.ts:1582-1604`).

## 3. Host production cho WNA

**Chưa thấy host production dựng daemon trong repo.** `git grep -n 'new WnaWorkerDaemon' -- '*.ts'` chỉ ra 11 chỗ trong `packages/test-harness/src/m5-acceptance.test.ts:551,1671,1961,2130,3777,3822`, `packages/test-harness/src/m6b-acceptance.test.ts:784` và `packages/test-harness/src/m6c-import-adapters.test.ts:335,351,626,667`. Entrypoint Core dựng runtime có store, token service, Gateway và verifier (`apps/core-api/src/main.ts:31-43`, `apps/core-api/src/runtime.ts:146-170,191-211,241-256`).

**Đề xuất U-1.** Chỉ bật vòng xử lý trên một host được chỉ định khi `createCoreApiRuntime` sẵn sàng. Dùng chung PG, Gateway và thư mục snapshot bền. Tránh dựng trùng vì Web cũng có thể khởi tạo Core (`apps/core-api/src/runtime.ts:116-120,146-152`, `apps/web/src/runtime.ts:52-61,86-95`). Với ID project do host cho phép, đọc `getProjectById` trong RLS, lấy `project_id → repo_bare_path` từ `projects` (`packages/database/src/postgres-pool.ts:1718-1723,2891-2913`). Chỉ cấp cho worker bản đồ `projectRepoBarePaths` đã kiểm tra, không lấy đường dẫn từ task/lease. Thiếu đăng ký thì ngừng nhận việc. Khi đổi đăng ký, dừng cấp lease, kết thúc hoặc thu hồi việc cũ, nạp lại và dựng lại daemon trước khi tiếp tục. Constructor sao chép Map (`packages/wna/src/daemon.ts:166-174`, ví dụ `packages/test-harness/src/m6c-import-adapters.test.ts:663-679`). Giữ HMAC hiện tại, để U-3 xét lại đích ký nếu đa repo.

Dispatch tuần tự, cấp token theo lease cho client Gateway và push, dùng sandbox và outbox của WNA. Chọn rõ `claude-code-cli` từ cấu hình host và kiểm tra CLI thực trả commit/tree. M5 dùng `WorkspaceCodingAgentAdapter` (`packages/test-harness/src/m5-acceptance.test.ts:533-575`, `packages/wna/src/daemon.ts:371-409`, `packages/adapter-sdk/src/runtime-adapters.ts:5-18`, `packages/adapter-sdk/src/index.ts:199-212,217-242`). Sau push, nối build → verify → review theo mục 10, dừng chờ Huynh.

## 4. Hai đường đọc phải khóa trong U-1

| Đường | Nguồn dữ liệu ở mốc rà |
|---|---|
| GET `approval-center` | Web và Core nhận query `repo_path`, `git_dir`. Sau kiểm tra quyền duyệt và đọc project/task theo RLS, đường caller vẫn thắng đăng ký. Core đọc HEAD, chạy `git diff --name-only` và `--unified=3` từ base tới candidate, trả `diffSummary` (`apps/web/src/index.ts:2417-2449`, `apps/core-api/src/http-server.ts:1545-1554`, `apps/core-api/src/index.ts:2235-2255,2303-2307,2326-2371,2406-2414`). |
| POST `review` | Body nhận cả hai đường dẫn. Core kiểm tra task/candidate/run rồi chuyển đường ưu tiên caller cho reviewer. `extra_forbidden_context` được trải cuối, có thể ghi đè tham số. Reviewer đọc cùng hai diff, thiếu repo thì dùng diff mô phỏng. Tên file và diff còn về HTTP trong `executionResult` (`apps/core-api/src/http-server.ts:1514-1542`, `apps/core-api/src/index.ts:1781-1815,1882-1919,2010-2016`, `packages/reviewer/src/independent-reviewer.ts:917-961,1233-1239`). |

**Cách khóa.** Giữ quyền và RLS ở trên. Sau xác thực, tra đúng project từ scope, bắt buộc repo đăng ký hợp lệ trước Git hoặc cấp phiên. Chỉ dùng nó cho `cwd` và thư mục Git, cô lập biến Git môi trường. Chặn `git_dir`, alias và trường ghi đè lồng nhau, chỉ nhận các trường đã định nghĩa. Nếu giữ `repo_path` cho M5 thì chỉ so chuỗi nguyên văn với đăng ký (`packages/test-harness/src/m5-acceptance.test.ts:771,784,797`). Không dùng diff mô phỏng khi thiếu nguồn production.

**Test phủ định.** Với token A, dựng ca chỉ B có đủ hai commit của phép diff và gắn dấu riêng trong tên file lẫn nội dung. Thử riêng từng trường, cả hai, symlink, `..`, ghi đè lồng nhau, sai project và thiếu đăng ký qua Web/Core. Đòi từ chối trước Git, 0 lệnh trên B, không trả dấu B trong HTML/Markdown/JSON/lỗi, không chuyển cho evaluator hay ghi artifact. Với candidate hợp lệ tại A, bỏ đường dẫn phải đọc đúng A.

## 5. Năm khoản nợ đọc xuyên project

Bảng gốc có **sáu vị trí còn lại** sau mục 4 (`docs/mvu/u-0.5b-repo-path-classification.md:47-54`). Gộp hai nơi đọc gián tiếp cùng ưu tiên `bootstrap.repo_path` lịch sử vào một khoản nợ, giữ cả hai trích dẫn.

| Đường đọc và nguy cơ | Chủ sở hữu đề xuất | Hạn |
|---|---|---|
| POST `approvals` ưu tiên đường caller, có thể lộ SHA qua lỗi và làm lệch kiểm tra base (`apps/core-api/src/index.ts:1220-1232`). | Nhóm Core API phụ trách duyệt | trước dự án thứ hai hoặc nhiều người dùng |
| POST `verify` có thể đọc blob của repo khác khi so baseline, lộ sự tồn tại hoặc khác biệt của file (`apps/core-api/src/index.ts:1508-1512,1546-1547`, `packages/verifier/src/docker-verifier.ts:479-499,547-557`). | Nhóm Verifier | trước dự án thứ hai hoặc nhiều người dùng |
| GET `lineage` có thể đưa HEAD ngoài project vào kết quả (`apps/core-api/src/index.ts:2601-2612`). | Nhóm Core API phụ trách truy vết | trước dự án thứ hai hoặc nhiều người dùng |
| `pre-receive-verify` so đường chuẩn khi có đủ hai đường, còn dùng caller nếu đăng ký trống. Nguy cơ dò metadata Git và thư mục object (`apps/agent-gateway/src/index.ts:786-814`). | Nhóm Agent Gateway | trước dự án thứ hai hoặc nhiều người dùng |
| Traceability và release acceptance có thể lấy sai HEAD hoặc quan hệ tổ tiên từ bootstrap cũ (`packages/product-pipeline/src/traceability.ts:353-358,415-421,925-934`). | Nhóm Product Pipeline | trước dự án thứ hai hoặc nhiều người dùng |

## 6. Codex ở đâu trước U-2

`CodexCliAdapter` chuẩn bị `exec --json` trên worktree detached, kiểm tra lượt kết thúc, cây sạch và commit theo contract. Chỉ emulator tường minh với binary và credential test mới qua được. Loader và WNA đều chặn production bằng `ERR_UNMETERED_CODEX_DISABLED` vì thiếu đo chi phí tin cậy (`packages/adapter-sdk/src/codex-cli.ts:38-57,69-86,126-142`, `packages/adapter-sdk/src/runtime-adapters.ts:11-15`, `packages/wna/src/daemon.ts:386-396`). Các đích ngoài cũng chặn (`apps/core-api/src/execution-target-broker.ts:41-42`, `packages/adapter-sdk/src/execution-targets.ts:56-57`, `packages/wna/src/worker-endpoint.ts:58`, `packages/wna/src/worker-endpoint-runner.ts:50`).

Test emulator tới `BuildingMergeCandidate`, ca production không chạy agent (`packages/test-harness/src/m6c-import-adapters.test.ts:328-359`). U-2 cần giải quyết Cost Guard, credential giới hạn và CLI thật trước khi cho phép chạy. Kiểm thử xuyên suốt lease → sandbox WNA → push qua hook/Gateway → candidate → Docker → review độc lập → Huynh → CAS. U-1 giữ nguyên khóa Codex.

## 7. Dashboard, xác thực và thao tác Web

- `/projects` còn là trang thông báo. `/projects/:p` có project, session, ngân sách, hồ sơ agent, pending theo project. Chọn session để xem task, work item, quyết định, bằng chứng, change request, chi phí và timeline. Tiến độ pipeline còn ghi UNSUPPORTED (`apps/web/src/dashboard-shell/router.ts:118-131`, `apps/web/src/dashboard-shell/project-detail.ts:87-104,119-168`). Các GET `dashboard-*` tải lại panel và phân trang. Pending hiển thị ID, trạng thái và hạn (`apps/web/src/index.ts:2316-2398`, `apps/web/src/dashboard-shell/pending-approvals.ts:26-40`).
- Web nhận `x-sf-auth-token` có sẵn, chuyển cho Core. Thiếu token, trang project hiển thị từ chối truy cập. Không thấy màn đăng nhập cấp token trong các route này (`apps/web/src/dashboard-shell/project-detail.ts:99-110`, `apps/web/src/dashboard-data/client.ts:33-36,224-229`, `apps/web/src/index.ts:2401-2415`, `apps/core-api/src/http-server.ts:115-139`). Core kiểm tra HMAC, hạn, project, role và membership (`apps/core-api/src/index.ts:237-238,340-393,695-709`). U-1 cần bảo đảm mọi lần điều hướng, refresh và POST mang đúng phiên người dùng, ví dụ qua proxy đã xác thực gắn token theo người và project. Chặn giả header, kiểm tra Origin/CSRF, không nhúng secret vào HTML.
- Shell có test giới hạn script và form chỉ đọc (`apps/web/src/dashboard-shell/tasks.test.ts:39-51`). Console Web riêng đã có GET `/projects/:p/tasks/:t/approval-center` hiển thị diff và liên kết bằng chứng, POST `.../approvals` nhận JSON tường minh hoặc nạp lại bundle. Web còn ghi session, stage/gate, freeze, profile, bootstrap, plan, change request và release (`apps/web/src/index.ts:196-242,2417-2449,2491-2566`, `apps/web/src/dashboard-shell/router.test.ts:194-231`).
- **Đề xuất** thêm link từ project sang màn tạo và theo dõi task riêng, link từ pending tới trang chi tiết duyệt. Để POST ngoài client đọc. Chỉ hiện Duyệt/Từ chối cho đúng quyền, đúng trạng thái và request còn hiệu lực. Gắn thao tác với request và candidate người dùng vừa xem. Server nạp lại, đối chiếu ID và hash, từ chối nếu đổi rồi mới dùng bộ tám trường (`apps/core-api/src/index.ts:2374-2388`, `apps/web/src/index.ts:358-379`). Form duyệt chỉ gửi quyết định, phản hồi và khóa đối chiếu. Không nhận actor, thời gian, TTL, đường Git hay HEAD từ form.

## 8. Khả năng chạm main hoặc đi vòng review

Trong các route đã đối chiếu, **không thấy đường mới từ Dashboard ghi trực tiếp `main` hoặc API đưa task tới duyệt mà bỏ hẳn review độc lập**. Web chuyển quyết định cho Core (mục 2). Bootstrap khởi tạo repo thuộc Stage 5 đã đóng (`apps/web/src/index.ts:3426-3456`, `docs/mvu/u-0.5b-repo-path-classification.md:14`). API có `cas-merge` và `merge-queue/drain` riêng (`apps/core-api/src/http-server.ts:578-592,1582-1604`). Ghi duyệt đòi cả hai PASS, CAS kiểm tra APPROVED và trạng thái task (`packages/database/src/postgres-pool.ts:5078-5107,5316-5341`). M5 có ca chặn push thẳng và sửa hash (`packages/test-harness/src/m5-acceptance.test.ts:673-704,808-838`).

Giới hạn của kết luận này là **nguồn danh tính và model** ở mục 10. Chưa thể xác nhận model khai báo đã thực hiện review. U-1 cần test gọi API trực tiếp khi thiếu run, thiếu artifact, sai candidate, sai phiên hoặc chưa duyệt. Khi thiếu bằng chứng, không được tạo quyết định duyệt hợp lệ. Khi chưa được duyệt, CAS phải từ chối và HEAD giữ nguyên. Dashboard không được gọi build, verify, review, drain hay CAS thay người vận hành.

## 9. Phạm vi U-1 đề xuất

**Chưa cần migration** nếu dùng task trực tiếp, quyền hiện hành và các bản ghi run/session/artifact/decision ở mục 1, 2, 10. Schema đã có các trạng thái và phiên cần dùng (`packages/database/migrations/0001_mvp_core_schema_and_rls.sql:67-87`, `packages/database/migrations/0004_m4_reviewer_sessions_approval_ttl_and_merge_ops.sql:8-34`). Bắt buộc liên kết phiên tại service, giữ nợ cột cho phép NULL ở store. Không thêm quy tắc cấm creator tự duyệt. Nếu phải đổi schema, guard hoặc mô hình tin cậy thì dừng báo Kit.

| Nhóm file dự kiến | Việc tối thiểu |
|---|---|
| `apps/web/src/index.ts`, `apps/web/src/dashboard-shell/project-detail.ts`, `apps/web/src/dashboard-shell/pending-approvals.ts`, thêm `apps/web/src/dashboard-actions.ts` | Link, form, theo dõi theo ID, quyết định và kiểm tra phiên theo mục 7. |
| `apps/core-api/src/index.ts`, `apps/core-api/src/http-server.ts`, thêm `apps/core-api/src/read-repository.ts`, `packages/reviewer/src/independent-reviewer.ts` | Kiểm tra contract, khóa hai nguồn diff ở mục 4, ràng buộc đầu vào production của verifier/reviewer ở mục 10. |
| `apps/core-api/src/runtime.ts`, thêm `apps/core-api/src/wna-host.ts` | Dựng và dừng host cùng runtime, nạp lại đăng ký, nối các bước mục 3 và 10. Dùng daemon và Gateway hiện có. |
| `apps/web/src/dashboard-shell/router.test.ts`, `packages/test-harness/src/m5-acceptance.test.ts`, thêm `packages/test-harness/src/mvu-u1.test.ts` và đăng ký trong `package.json` | Giữ test chỉ đọc, thêm test Web, host và PG cho cả hai nhánh quyết định và các ca từ chối. |

| # | Tiêu chí #40 và hai bổ sung của Claude | Khả thi và cách nghiệm thu |
|---|---|---|
| 1 | Web tạo Ready, lưu contract, bác sai định dạng | Khả thi sau kiểm tra mục 1. Đọc lại JSON đã lưu, input sai không tạo task. |
| 2 | Vòng Ready → AwaitingHumanApproval hiện trên Dashboard | M5 có vòng fixture (`packages/test-harness/src/m5-acceptance.test.ts:657-671,706-778`). Thêm quan sát UI theo ID. **Chạy thật bị chặn ở mục 3 và 10.** |
| 3 | Chỉ hiện và dùng Duyệt ở trạng thái chờ | Mục 2 và 7. Kiểm tra cả DOM và POST trực tiếp sai trạng thái, kể cả sau khi trang đã mở. |
| 4 | Duyệt → AtomicCasMerge, từ chối không merge | Mục 2. Kiểm tra REJECTED → ManualIntervention, HEAD không đổi. |
| 5 | Quyền duyệt và tự duyệt | Thử sai project, DEVELOPER, hai role hợp lệ và creator có quyền theo mục 2. |
| 6 | Hệ thống ghi ai, khi nào, task và commit | Mục 2 và 7. Gửi actor/time giả, kiểm tra bản ghi DB, hash hiển thị và outbox. |
| 7 | Không đụng main trực tiếp hay bỏ review | Test phủ định mục 8. Chưa đủ bảo đảm độc lập thực tế trước khi giải quyết mục 10. |
| 8 | Giữ projection và phạm vi GET projects | Giữ GET riêng, test token A không thấy B. Core kiểm phạm vi, PG dùng RLS chỉ đọc (`apps/core-api/src/project-read-projection.ts:53-79`, `packages/database/src/postgres-pool.ts:1583,2556-2565`). |
| 9 | E2E PG16/17, full suite và CI | Chạy test mới trên cả hai bản PG, đối chiếu lỗi môi trường và đòi 5/5. Ma trận hiện có tại `.github/workflows/ci.yml:11-16,2753-2763,2784,2809`. |
| 10 | Không đổi guard, migration, telemetry hay cổng | So diff, giữ TASK_BOUND/CLOSE khóa (`packages/database/tests/telemetry-authority.sql:28-31`, `packages/database/tests/telemetry-gated-close.sql:141,151`). |
| 11 | Không lộ tên file hoặc diff qua approval-center/review | Bắt buộc trong U-1. Chạy bộ A/B ở mục 4 qua cả Web và Core phù hợp với từng route. |
| 12 | Năm khoản nợ có chủ và hạn | Mục 5 đã ghi đủ, cần giao người phụ trách trước khi mở rộng. |

## 10. Bằng chứng production thật

**Có đường production tạo cả run và artifact gắn phiên. Chưa có vòng production chứng minh đồng thời Docker bắt buộc và đúng reviewer khác principal, session, model với developer thực tế. Đây là blocker U-1 khi chạy thật.**

1. **Verification.** Runtime cấp `Docker3TierVerifier` cho POST `verify`. HTTP kiểm quyền và chính sách nhưng còn nhận cấu hình chạy. Verifier chạy từng lần thử và gọi callback, Core ghi kết quả theo snapshot và candidate. PASS → `UnderIndependentReview` (`apps/core-api/src/runtime.ts:120,151-152,191-199`, `apps/core-api/src/http-server.ts:1402-1449,1464-1504`, `apps/core-api/src/index.ts:1493-1507,1534-1599`, `packages/verifier/src/docker-verifier.ts:1339-1355,1624-1635`, `packages/database/src/postgres-pool.ts:4640-4648,4688-4691`). Với `standard` và `auto`, nếu không buộc Docker thì thiếu daemon/image có thể chạy host. `docker` hoặc `requireDocker` buộc lỗi khi thiếu, gVisor còn đòi runsc (`packages/verifier/src/docker-verifier.ts:46-49,937-974`).
2. **Review.** POST `review` chuyển định danh hai phía từ body cho Gateway. Gateway yêu cầu reviewer chỉ đọc, tách principal, session, credential, profile và **cặp** provider/model. Cùng tên model khác provider vẫn qua phép so cặp (`apps/core-api/src/http-server.ts:1514-1540`, `apps/agent-gateway/src/index.ts:380-449`). Core đăng ký UUID ACTIVE từ claims, gọi reviewer, kết thúc FAILED hoặc COMPLETED, ghi `executionResult.verdict` và `completedSession.review_session_id`. PG kiểm run PASS mới nhất, review PASS tạo request PENDING và chuyển `AwaitingHumanApproval` (`apps/core-api/src/index.ts:1818-1879,1890-1919,1928-1935,1949-1985`, `packages/database/src/postgres-pool.ts:4868-4899,4939-4972`).
3. **Khoảng trống.** Reviewer kiểm snapshot chỉ đọc, run, diff, path và AST. Evaluator là tùy chọn, không có phát hiện HIGH/CRITICAL vẫn có thể PASS (`packages/reviewer/src/independent-reviewer.ts:998-1017,1110-1142,1175-1194`). Có helper gọi model, ví dụ nối vào Core trong M5 dùng server giả (`packages/adapter-sdk/src/model-providers.ts:628-650`, `packages/test-harness/src/m5-acceptance.test.ts:1611-1634,1717-1744`). Việc ký và lưu phiên từ trường caller chưa xác minh người chạy thật. Lease có worker/epoch, thiếu bộ định danh đầy đủ, còn store cho phép `review_session_id` NULL (`packages/shared-types/src/index.ts:211-231`, `packages/database/src/postgres-pool.ts:4857,4939`).
4. **Tối thiểu để gỡ chặn.** Host giữ cấu hình test tin cậy, buộc Docker, kiểm chứng backend/digest và cùng snapshot. Gắn phiên writer thực với lease/epoch và candidate. Tra hai profile active trong project theo Stage 6 (`packages/product-pipeline/src/planning-service.ts:129-159`, `packages/database/src/m6b-validation.ts:417-474`). Server chọn reviewer, cấp phiên và credential riêng, kiểm thêm model khác nhau, chạy evaluator bắt buộc. Áp dụng cả khi gọi API trực tiếp, từ chối danh tính tự khai hoặc lệch nguồn. Chỉ ghi artifact PASS khi có bằng chứng thực thi, phiên COMPLETED và liên kết đúng run/candidate. Test lỗi Docker, profile giả, trùng từng định danh, thiếu evaluator và phiên rỗng. Giữ nguyên khóa fixture.
