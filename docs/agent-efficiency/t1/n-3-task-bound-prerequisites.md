# N-3 — Điều kiện tiên quyết cho đường ghi TASK_BOUND

Baseline khảo sát là `a2657219326c46e237081c04e7640cd720445568`. CHECK của 0017 chỉ chấp nhận `CALL_ONLY`. Writer `telemetry.register_call` trong 0019 ghi cứng `CALL_ONLY / execution-authority-unavailable`. 0038 có cổng riêng cho CLOSE. [CHECK 0017][schema] · [Writer 0019][writer] · [Cổng CLOSE 0038][close]

**TASK_BOUND chưa biểu diễn/ghi được; mở cổng CLOSE không kéo theo TASK_BOUND**

## Điều kiện trước khi đề xuất nới CHECK

| Điều kiện | Bằng chứng hiện có | Phần còn thiếu và chủ sở hữu quyết |
| --- | --- | --- |
| Route enforcement | N-1 (`5e3d2e8`) kiểm năm route mô hình, mặc định tắt, và xác nhận deny không sinh side effect trong fixture. Prepare/fence 0030 có bằng chứng trên đường riêng của nó. [N-1][routes] · [M-3][handover] | Production composition phải trình inventory route có phiên bản cùng bằng chứng trên pool và biên thật. Kiểm authenticated context và generation hiện hành trước prepare, provider egress hoặc spawn, gồm generic prepare có thể gửi request, truy cập trực tiếp, takeover, route lạ và đường bypass. N-1 mô hình hóa hành vi; chưa có bằng chứng các route thật bị chặn. Huynh duyệt phạm vi deployment, quyền và ranh giới tin cậy. Claude duyệt kế hoạch kiểm hệ quả. |
| Mapping đã xác minh | N-2 (`a265721`) xác nhận các tầng T1 hiện có chưa cung cấp mapping đã xác minh. 0020 và ma trận ứng viên C1 vẫn là nguồn chưa xác minh. [N-2 §1][mapping] | TASK_BOUND chưa thể ràng buộc vào mapping cho tới khi Huynh quyết tạo nguồn mới và review nguồn đó. Cần thẩm quyền ghi hoặc ký, revision bất biến, tuple provider/model/endpoint/API/stream, phạm vi và hiệu lực, đối chiếu ngữ nghĩa bộ đếm và join đúng scope. Claude chốt cách kiểm nguồn đã chọn. |
| Đường ghi qua cổng | 0019 cho mẫu writer giới hạn quyền. 0038 cho mẫu cổng bền mặc định khóa và kiểm scope, dành riêng cho CLOSE. [Writer 0019][writer] · [Cổng CLOSE 0038][close] | Cần đặc tả predicate TASK_BOUND, principal ghi, quyền đổi cổng, thứ tự khóa và thời điểm ghi. Chứng minh kiểm cổng, kiểm predicate và ghi cùng transaction, kể cả khi gate flip, takeover hoặc rollback. Huynh duyệt thẩm quyền. Claude duyệt contract và các phép kiểm giao dịch. |
| Tương thích dữ liệu | 0017 giới hạn cặp state/reason và bảo vệ invocation bất biến. 0019 giữ replay theo digest. [0017][schema] · [0019][writer] | Cần thiết kế CHECK theo cặp state/reason và chứng minh các hàng cũ giữ nguyên. Claude duyệt định dạng reason và semantics replay. Huynh quyết nếu đề xuất đòi thay đổi quyền hoặc mô hình tin cậy. |
| Migration và review riêng | §8 yêu cầu migration riêng qua review cho boundary được duyệt. N-1 đã được review ở mức fixture. [Hợp đồng §8][contract] | Chỉ xét nới CHECK của 0017 sau review N-1 và review nguồn mapping đã chọn, cùng bằng chứng deployment ở trên. Huynh quyết có nới và khi nào. Một migration mới, review riêng, sẽ thay CHECK qua DDL mới và giữ nguyên file 0017/0019 đã review. Claude chốt tiêu chí kiểm kỹ thuật bên dưới. |

## Đề xuất thiết kế để review

- **Cổng và transaction.** Dùng cổng TASK_BOUND bền, mặc định khóa, độc lập với cổng CLOSE. Writer mới xác thực principal và scope, kiểm cổng, kiểm predicate rồi chèn invocation TASK_BOUND trong **cùng một giao dịch**. Scope phải do server xác thực và ràng buộc đúng project, lifecycle, task, execution, lease/epoch, generation, route version, attempt và invocation. Dùng một snapshot/cutoff đã đặc tả cho bằng chứng, cùng khóa hoặc CAS được review để gate flip hay takeover không chen giữa kiểm và ghi. Kiểm race và rollback trên PG16/17.
- **Biên quyền.** Đường ghi mới là hàm `SECURITY DEFINER` có owner chuyên dụng NOLOGIN, `search_path=pg_catalog`, tên object fully qualified, đầu vào typed có bound, không SQL động và không actor/timestamp/digest do caller cấp. Chỉ principal dịch vụ được Huynh duyệt mới có EXECUTE theo registry project và context xác thực. PUBLIC, `app_runtime` và member làm nhiễm quyền dispatch bị loại. Owner chỉ có quyền tối thiểu để đọc bằng chứng và chèn hàng mới theo RLS; quyền đổi cổng thuộc principal vận hành riêng được duyệt. [Hợp đồng §4][authority]
- **Hành vi và lỗi.** Khi khóa, đường `register_call` cũ giữ hành vi byte-for-byte, gồm dữ liệu CALL_ONLY, digest, replay và lỗi hiện tại. Đường mới từ chối và không ghi. Review phải ghim các lớp lỗi ổn định, phân biệt thiếu thẩm quyền, cổng khóa, scope/generation stale, thiếu bằng chứng route, thiếu hoặc sai mapping, và conflict. Ngoại lỗi hoặc transaction abort phải để lại 0 ghi TASK_BOUND. Chi tiết lỗi không tiết lộ dữ liệu project khác.
- **Thời điểm và tránh vòng tròn.** Review phải chốt chính xác bằng chứng nào tồn tại ở thời điểm ghi. Nếu nguồn mapping yêu cầu đối soát response sau transport còn invocation cần ghi trước transport, hai điều kiện đó không thể đồng thời thỏa trên đường ghi dự kiến. Giữ blocker cho tới khi Claude đặc tả thứ tự hợp lệ và Huynh duyệt mọi thay đổi boundary. Tương tự, predicate không được dựa vào CLOSE tương lai hoặc dùng settlement thay terminal workflow; các blocker N-2 vẫn thuộc review của CLOSE. [N-2 §2][terminal]
- **CALL_ONLY hiện hữu.** Giữ nguyên ID, state, reason và digest. Không backfill, nâng state, tái gắn lịch sử hay suy ra bằng chứng từ `mapping_id` caller cung cấp. CHECK tương lai phải giữ đúng hai reason hiện hữu cho CALL_ONLY và chỉ chấp nhận reason chuyên biệt đã review cho TASK_BOUND, với bằng chứng exact-ID ở đường ghi. Không dùng lại reason thiếu thẩm quyền hoặc thiếu coverage cho TASK_BOUND. Một ID cũ không được tái sử dụng để ghi đè.

## Review tối thiểu cho migration tương lai

1. Catalog xác nhận CHECK state/reason, tính bất biến, owner NOLOGIN, `search_path`, EXECUTE allowlist, ACL theo cột, RLS và quyền đổi gate. Test ghi trực tiếp và sai project phải bị từ chối.
2. PG16/17 kiểm forward, rollback và apply lại trên DB dùng một lần có cả hai reason CALL_ONLY. Chứng minh hàng cũ và writer cũ giữ nguyên, test cũ xanh nguyên văn. Trước rollback phiên bản đã có ghi TASK_BOUND, yêu cầu kế hoạch riêng bảo toàn bằng chứng; không âm thầm hạ state hay xóa record để khôi phục CHECK.
3. Grep migration/seed và kiểm bảng gate chứng minh không có bản ghi mở. Cả TASK_BOUND lẫn CLOSE khóa sau migration mặc định. DB fixture dùng một lần kiểm hai cổng độc lập, bao gồm mở giả CLOSE không cho ghi TASK_BOUND.
4. Fixture chạy allow/deny theo từng điều kiện, exact replay/conflict, race gate flip/takeover và rollback. Review đối chiếu thêm bằng chứng production composition đã được duyệt trước khi xét migration; kết quả fixture đứng riêng.

## Quyết định chuyển Huynh

| Quyết định | Trạng thái |
| --- | --- |
| Có nới CHECK của 0017 hay không | Chờ Huynh sau review route enforcement và nguồn mapping. |
| Khi nào đưa migration riêng vào review và triển khai | Chờ Huynh sau khi đặc tả đường ghi, tương thích và bằng chứng kỹ thuật được review. Mọi hành động đổi trạng thái cổng cần quyết định riêng. |
| Chọn nguồn mapping và duyệt quyền ghi/chứng thực, hiệu lực, mẫu và phạm vi | Chờ Huynh theo N-2. |
| Duyệt production composition, inventory route, pool/boundary, authority và bằng chứng chống bypass | Chờ Huynh theo N-1 và M-3. |
| Duyệt principal ghi TASK_BOUND và principal vận hành cổng | Chờ Huynh. Claude chốt đặc tả predicate, giao dịch, reason và test trước khi đưa migration riêng ra review. |

[schema]: ../../../packages/database/migrations/0017_t1_telemetry_authority_foundation.sql#L27-L65
[writer]: ../../../packages/database/migrations/0019_t1_lifecycle_storage.sql#L88-L117
[close]: ../../../packages/database/migrations/0038_t1_gated_lifecycle_close.sql#L244-L287
[routes]: stage-e1-dispatch-storage.md#n-1-cross-route-enrollment-model
[handover]: m-3-handover.md#decision-handover
[mapping]: n-2-evidence-sources-design.md#1-nguồn-bằng-chứng-mapping-đã-xác-minh
[terminal]: n-2-evidence-sources-design.md#2-nguồn-terminal-workflow-độc-lập
[contract]: dispatch-inflight-authority-contract.md#L112-L119
[authority]: dispatch-inflight-authority-contract.md#L54-L61
