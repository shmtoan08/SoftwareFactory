import assert from "node:assert/strict";
import { SoftwareFactoryControlPlaneStore } from "../src/index.ts";
import { DispatchSettlementVerifier } from "../../adapter-sdk/src/dispatch-settlement-verifier.ts";
import { deriveProtectedTemplateHmac } from "../../adapter-sdk/src/protected-template-hmac.ts";

const projectId = "10000000-0000-0000-0000-000000000291";
const costSessionId = "20000000-0000-0000-0000-000000000291";
const taskId = "30000000-0000-0000-0000-000000000291";
const reservationId = "70000000-0000-0000-0000-000000000291";
const attemptId = "80000000-0000-0000-0000-000000000291";
const secondReservation = "70000000-0000-0000-0000-000000000292";
const secondAttempt = "80000000-0000-0000-0000-000000000292";
const environment = "fixture";
const key = Buffer.alloc(32, 7);
const fingerprint = "a".repeat(64);
const keyVersion = "invocation-1";
const evidence = {
  key_version: keyVersion, prompt_id: "prompt", prompt_version: "1",
  prompt_hmac_ref: deriveProtectedTemplateHmac({
    environment, projectId, keyVersion, promptId: "prompt", promptVersion: "1", promptSha256: fingerprint,
  }, key),
};
let ledgerId;
let secondLedger;
let currentEvidence = evidence;
const memory = new SoftwareFactoryControlPlaneStore(undefined, {
  readStartedReservation: (p, r) => p === projectId && [reservationId, secondReservation].includes(r) ? {
    attemptId: r === reservationId ? attemptId : secondAttempt, costSessionId, taskId, pipelineSessionId: null, provider: "anthropic", model: "fixture",
  } : undefined,
  canConvert: (p, principal) => p === projectId && principal === "accounting",
  canSettle: (p, principal) => p === projectId && principal === "dispatch",
  readSettlementInvocation: (p, c) => p === projectId && [ledgerId, secondLedger].includes(c) ? currentEvidence : undefined,
});
const context = { currentProjectId: projectId, currentRole: "core_api_service" };
await memory.withRlsTransaction({ ...context, currentRole: "system_admin_role" }, () => {
  memory.createProject({ project_id: projectId, slug: "fixture", name: "Fixture", repo_bare_path: "/unused", initial_main_commit_hash: "a".repeat(40) });
  memory.createTask({ project_id: projectId, task_id: taskId, title: "Fixture", task_contract: {}, base_main_commit_hash: "a".repeat(40) });
  memory.createCostSession({ project_id: projectId, task_id: taskId, cost_session_id: costSessionId,
    max_tokens_per_request: 10, max_cost_micro_usd_per_request: 10, session_token_budget: 10, session_cost_budget_micro_usd: 10 });
});
await memory.withRlsTransaction(context, async () => {
  const finalize = (reservation, attempt) => memory.finalizeModelCallLedger({
    project_id: projectId, cost_session_id: costSessionId, task_id: taskId, stage: "fixture",
    provider: "anthropic", model: "fixture", prompt_id: "prompt", prompt_version: "1",
    prompt_sha256: fingerprint, request_sha256: "b".repeat(64),
    estimated_input_tokens: 1, reserved_output_tokens: 0, actual_input_tokens: 1,
    actual_output_tokens: 0, estimated_cost_micro_usd: 1, actual_cost_micro_usd: 1,
    outcome: "ALLOWED", latency_ms: 0,
    reservation_identity: { reservation_id: reservation, attempt_id: attempt },
  });
  await finalize(reservationId, attemptId);
  ledgerId = memory.listModelCallLedgers({ cost_session_id: costSessionId })[0].call_id;
  await finalize(secondReservation, secondAttempt);
  secondLedger = memory.listModelCallLedgers({ cost_session_id: costSessionId }).find(row => row.call_id !== ledgerId).call_id;
});
const identity = { projectId, reservationId, attemptId, callId: ledgerId };
const asDispatch = fn => memory.withRlsTransaction({ ...context, currentPrincipalId: "dispatch" }, fn);
await assert.rejects(asDispatch(() => memory.readEvidence(identity)), /DISPATCH_SETTLEMENT_PENDING/);
await memory.withRlsTransaction({ ...context, currentPrincipalId: "accounting" }, () =>
  memory.convertDispatchAccounting(projectId, reservationId));
const verifier = new DispatchSettlementVerifier(memory, { environment, resolve: async () => key });
const wrongEnvironment = new DispatchSettlementVerifier(memory, { environment: "wrong", resolve: async () => key });
await assert.rejects(asDispatch(() => wrongEnvironment.verify(identity)), /DISPATCH_SETTLEMENT_PENDING/);
const wrongFingerprint = new DispatchSettlementVerifier({
  readEvidence: async binding => ({ ...await memory.readEvidence(binding), prompt_sha256: "f".repeat(64) }),
  recordVerification: binding => memory.recordVerification(binding),
}, { environment, resolve: async () => key });
await assert.rejects(asDispatch(() => wrongFingerprint.verify(identity)), /DISPATCH_SETTLEMENT_PENDING/);
currentEvidence = { ...evidence, key_version: "unknown" };
await assert.rejects(asDispatch(() => verifier.verify(identity)), /DISPATCH_SETTLEMENT_PENDING/);
currentEvidence = evidence;
await assert.rejects(asDispatch(() => memory.settle(reservationId, attemptId)), /DISPATCH_SETTLEMENT_PENDING/);
await assert.rejects(asDispatch(async () => {
  await verifier.verify(identity);
  assert.equal(await memory.settle(reservationId, attemptId), ledgerId);
  throw new Error("fixture rollback");
}), /fixture rollback/);
await assert.rejects(asDispatch(() => memory.settle(reservationId, attemptId)), /DISPATCH_SETTLEMENT_PENDING/);
await asDispatch(() => verifier.verify(identity));
await memory.withRlsTransaction({ ...context, currentPrincipalId: "accounting" }, () =>
  memory.convertDispatchAccounting(projectId, secondReservation));
const secondIdentity = { projectId, reservationId: secondReservation, attemptId: secondAttempt, callId: secondLedger };
assert.equal((await asDispatch(() => memory.readEvidence(secondIdentity))).prompt_hmac_ref, evidence.prompt_hmac_ref);
await assert.rejects(asDispatch(() => memory.recordVerification({ ...secondIdentity, callId: ledgerId })), /DISPATCH_SETTLEMENT_PENDING/);
await assert.rejects(asDispatch(() => memory.settle(secondReservation, secondAttempt)), /DISPATCH_SETTLEMENT_PENDING/);
currentEvidence = { ...evidence, key_version: "rotated" };
await assert.rejects(asDispatch(() => memory.settle(reservationId, attemptId)), /DISPATCH_SETTLEMENT_PENDING/);
currentEvidence = evidence;
await asDispatch(async () => {
  assert.equal(await memory.settle(reservationId, attemptId), ledgerId);
  assert.equal(await memory.settle(reservationId, attemptId), ledgerId);
});
await assert.rejects(asDispatch(() => memory.settle(secondReservation, attemptId)), /DISPATCH_BINDING_CONFLICT/);
console.log("memory settlement: conversion gate, HMAC environment, exact certificate, rollback, version mismatch, replay");
