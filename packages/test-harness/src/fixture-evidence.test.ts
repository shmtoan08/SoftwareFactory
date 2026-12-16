import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import ts from "typescript";
import {
  CoreApiService, createCoreApiRuntime, CORE_API_AUTH_HEADER, encodeCoreApiAuthHeader,
} from "@software-factory/core-api";
import { PostgresRlsError, type ControlPlaneStore } from "@software-factory/database";
import { sha256Hex } from "@software-factory/shared-types";
import { createControlPlaneStackRuntime } from "@software-factory/web";
import { repositoryTestStore } from "./git-write-fixture.ts";

const roles = ["DEVELOPER", "PROJECT_APPROVER", "ORG_ADMIN"] as const;

async function prepareCandidate(t: TestContext, store: ControlPlaneStore, core: CoreApiService) {
  const projectId = randomUUID();
  const base = "1".repeat(40);
  await store.withRlsTransaction({ currentRole: "system_admin_role" }, async () => {
    await store.createProject({ project_id: projectId, slug: `evidence-${projectId}`, name: "Evidence",
      repo_bare_path: "/nonexistent/evidence.git", initial_main_commit_hash: base });
    for (const role of roles) {
      await store.addProjectMembership({ project_id: projectId, principal_id: role, member_role: role });
    }
  });
  const authFor = (service: CoreApiService, role: typeof roles[number]) =>
    service.issueAuthContext({ projectId, principalId: role, roles: [role] });
  const auth = authFor(core, "DEVELOPER");
  const contract = { allowed_files: ["src/value.ts"] };
  const task = await core.createTask(projectId, auth, { title: "Evidence boundary", task_contract: contract });
  const lease = await core.dispatchTaskLease(projectId, auth, { task_id: task.task_id, worker_id: "worker" });
  const { mergeCandidate: mc } = await core.importAndBuildCandidate(projectId, auth, {
    task_id: task.task_id, lease_id: lease.lease_id, lease_epoch: lease.lease_epoch,
    staging_ref: `refs/factory/Verify/${task.task_id}/${lease.lease_epoch}`,
    base_main_commit_hash: base, merge_candidate_hash: "2".repeat(40),
    candidate_input: { contract, agent_commit_hash: "3".repeat(40), verified_tree_hash: "4".repeat(40),
      expected_base_main_commit_hash: base, parent_commit_hashes: [base],
      changes: [{ path: "src/value.ts", mode: "100644", size_bytes: 1, is_binary: false,
        added_lines: 1, deleted_lines: 0, blob_sha: "5".repeat(40) }] },
  });
  const input = {
    task_id: task.task_id, merge_candidate_id: mc.merge_candidate_id, merge_candidate_hash: mc.merge_candidate_hash,
    verified_tree_hash: mc.verified_tree_hash, verifier_image_digest: "sha256:test", verification_verdict: "PASS",
    exit_code: 0, duration_ms: 1, report_sha256: sha256Hex("fixture"), review_verdict: "PASS",
    writer_provider: "openai", writer_model: "writer", reviewer_provider: "google", reviewer_model: "reviewer",
    developer_principal_id: "coder", reviewer_principal_id: "reviewer",
    developer_session_id: "coder-session", reviewer_session_id: "reviewer-session",
  } as const;
  const before = structuredClone(await core.getTask(projectId, auth, task.task_id));
  assert.equal(before?.status, "VerifyingInDocker");
  const writes = [
    t.mock.method(store, "recordVerificationRun"), t.mock.method(store, "recordReviewArtifact"),
    t.mock.method(store, "recordReviewSession"), t.mock.method(store, "completeReviewSession"),
  ];
  const assertUnchanged = async () => {
    assert.deepEqual(writes.map(writer => writer.mock.callCount()), [0, 0, 0, 0]);
    assert.deepEqual(await core.getTask(projectId, auth, task.task_id), before);
    await store.withRlsTransaction({ currentProjectId: projectId, currentPrincipalId: auth.principalId,
      currentRole: "core_api_service" }, async () => {
      assert.deepEqual(await store.listVerificationRunsForTask(task.task_id), []);
      assert.deepEqual(await store.listReviewArtifactsForTask(task.task_id), []);
      assert.deepEqual(await store.listReviewSessionsForTask(task.task_id), []);
      assert.deepEqual(await store.listApprovalRequestsForTask(task.task_id), []);
    });
  };
  return { projectId, authFor, input, assertUnchanged };
}

const denied = (error: unknown) => error instanceof PostgresRlsError &&
  error.sqlState === "42501" && /fixture/i.test(error.message);

test("U-0.5-d: production rejects caller verdicts for every mutation role before any store write", async t => {
  const store = repositoryTestStore(t);
  const core = new CoreApiService(store);
  const { projectId, authFor, input, assertUnchanged } = await prepareCandidate(t, store, core);
  for (const role of roles) {
    const auth = authFor(core, role);
    await core.authorizeAction(auth, projectId, [role]);
    await assert.rejects(core.recordVerificationAndIndependentReview(projectId, auth, input), denied);
    await assert.rejects(core.recordVerificationAndIndependentReview(projectId, auth, {
      ...input, review_verdict: "FAIL",
    }), denied);
  }
  await assertUnchanged();
});

test("U-0.5-d: production runtimes ignore fixture flags from environment, HTTP and method input", async t => {
  const store = repositoryTestStore(t);
  const options = { store, withGatewayHttp: false, enableTestFaultInjection: true, allowFixtureEvidence: true,
    env: { NODE_ENV: "test", SF_ALLOW_FIXTURE_EVIDENCE: "1", allowFixtureEvidence: "true" } };
  const runtime = await createCoreApiRuntime({ ...options, startServer: false });
  t.after(() => runtime.close());
  const stack = await createControlPlaneStackRuntime(options);
  t.after(() => stack.close());
  const { projectId, authFor, input, assertUnchanged } = await prepareCandidate(t, store, stack.coreApi);
  const body = { ...input, allowFixtureEvidence: true, fixture: true };
  const post = async (url: string) => {
    const response = await fetch(url + "?allowFixtureEvidence=true", { method: "POST",
      headers: { "Content-Type": "application/json", [CORE_API_AUTH_HEADER]: encodeCoreApiAuthHeader(authFor(stack.coreApi, "ORG_ADMIN")) },
      body: JSON.stringify(body) });
    await response.text();
    return response.status;
  };
  const path = `/projects/${projectId}/tasks/${input.task_id}`;
  const api = stack.coreApiRuntime!.coreApiEndpoint!.baseUrl + "/api/v1" + path;
  assert.equal(await post(api + "/record-verification-and-independent-review"), 404);
  assert.equal(await post(stack.webEndpoint!.baseUrl + path + "/record-verification-and-independent-review"), 404);
  assert.equal(await post(api + "/verify"), 400);
  assert.equal(await post(api + "/review"), 404); // No real verification run to review.
  for (const core of [runtime.coreApi, stack.coreApi]) {
    await assert.rejects(core.recordVerificationAndIndependentReview(projectId, authFor(core, "ORG_ADMIN"), body), denied);
  }
  await assertUnchanged();
});

test("U-0.5-d: only the explicit fixture instance can write this same candidate's evidence", async t => {
  const store = repositoryTestStore(t);
  const core = new CoreApiService(store);
  const { projectId, authFor, input, assertUnchanged } = await prepareCandidate(t, store, core);
  const options = { allowFixtureEvidence: false };
  const locked = new CoreApiService(store, options);
  options.allowFixtureEvidence = true;
  const fixture = new CoreApiService(store, options);
  options.allowFixtureEvidence = false;
  const inherited = new CoreApiService(store, Object.create({ allowFixtureEvidence: true }));
  const nonBoolean = new CoreApiService(store, JSON.parse('{"allowFixtureEvidence":"true"}'));
  for (const service of [locked, inherited, nonBoolean]) {
    await assert.rejects(service.recordVerificationAndIndependentReview(projectId, authFor(service, "DEVELOPER"), input), denied);
  }
  const outsider = fixture.issueAuthContext({ projectId, principalId: "outsider", roles: ["DEVELOPER"] });
  await assert.rejects(fixture.recordVerificationAndIndependentReview(projectId, outsider, input),
    (err: unknown) => err instanceof PostgresRlsError && err.sqlState === "42501" && /membership/.test(err.message));
  await assertUnchanged();
  const result = await fixture.recordVerificationAndIndependentReview(projectId, authFor(fixture, "DEVELOPER"), input);
  assert.equal(result.reviewArtifact.verification_run_id, result.verificationRun.verification_run_id);
  assert.equal((await core.getTask(projectId, authFor(core, "DEVELOPER"), input.task_id))?.status, "AwaitingHumanApproval");
});

test("U-0.5-d: production has no caller of the fixture shortcut or side entrance to the evidence store", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const sources = ts.sys.readDirectory(root, [".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts"],
    ["**/node_modules/**", "**/dist/**", "**/*.test.*", "packages/test-harness/**"],
    ["apps/**/*", "packages/**/*", "scripts/**/*"]);
  const service = "apps/core-api/src/index.ts";
  const shortcut = "recordVerificationAndIndependentReview";
  const writers = new Set([shortcut, "recordVerificationRun", "recordReviewSession", "completeReviewSession", "recordReviewArtifact"]);
  const sites: string[] = [];
  for (const file of sources) {
    const path = relative(root, file).replaceAll("\\", "/");
    const source = readFileSync(file, "utf8");
    if (path !== service) assert.doesNotMatch(source, /allowFixtureEvidence/, path);
    if (![...writers].some(name => source.includes(name))) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    // Count references too, so taking a method alias or indexing by a literal cannot hide a call.
    function visit(node: ts.Node, owner: string) {
      if (ts.isMethodDeclaration(node)) owner = node.name.getText(tree);
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && writers.has(node.text)) {
        const parent = node.parent;
        if ((ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent)) && node === parent.name) return;
        assert.equal(path, service, `Unexpected reference to ${node.text} in ${path}`);
        sites.push(`${owner}.${node.text}`);
      }
      ts.forEachChild(node, child => visit(child, owner));
    }
    visit(tree, "");
  }
  assert.deepEqual(sites.sort(), [
    `${shortcut}.recordVerificationRun`, `${shortcut}.recordReviewArtifact`,
    "verifyMergeCandidate.recordVerificationRun", "runIndependentReview.recordReviewSession",
    "runIndependentReview.completeReviewSession", "runIndependentReview.completeReviewSession",
    "runIndependentReview.recordReviewArtifact",
  ].sort());
});
