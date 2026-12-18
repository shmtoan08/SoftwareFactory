import { approvalCenterQuery, validateReviewInput } from "./read-repository.ts";
export { approvalCenterQuery };
import { rejectRepositoryHints } from "./write-repository.ts";
import { ReadProjectionError } from "./project-read-projection.ts";
import type { AssignExecutionTargetInput } from "./execution-target-broker.ts";
import type { ApproveReconciliationInput, ExecuteReconciliationInput } from "./deployment-reconciliation.ts";
import type { ApproveProductionDeploymentInput, ExecuteProductionDeploymentInput } from "./production-deployment.ts";
import { FactoryTelemetry, extractHttpTraceContext, formatTraceparent } from "@software-factory/observability";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  CostBudgetExceededError,
  type ModelProviderConfig,
  ModelProviderConfigurationError,
  ModelProviderHttpError,
  PromptNotFoundError,
  PromptRenderError,
  PromptVersionConflictError,
  StructuredOutputValidationError,
} from "@software-factory/adapter-sdk";
import type {
  AgentGatewayService,
  IssuedReviewerSessionCredential,
} from "@software-factory/agent-gateway";
import {
  Ac10ViolationError,
  BudgetAutoPausedError,
  TaskDependencyBlockedError,
  ApprovalExpiredOrStaleError,
  type CasMergeResult,
  type ControlPlaneStore,
  PostgresRlsError,
  type RecordResourceUsageMetricInput,
  SimulatedPostMergeCrashError,
} from "@software-factory/database";
import type {
  Stage1ExtractOutcome,
  Stage5AcceptanceSpecOverride,
  Stage5BootstrapOutcome,
  Stage6ReviewerPairOutcome,
  Stage7PlanExecutionOutcome,
  StageExecutionOutcome,
} from "@software-factory/product-pipeline";
import type { IndependentReviewExecutionResult } from "@software-factory/reviewer";
import type {
  AgentOrgRole,
  AgentOrganizationProfileRecord,
  ApprovalDecisionRecord,
  ApprovalRequestRecord,
  BaselineSpecFreezeRecord,
  BidirectionalTraceabilityMatrix,
  CandidateBoundLineage,
  ChangeRequestProposedTaskSpec,
  ChangeRequestRecord,
  CostSessionRecord,
  ExecutionTargetType,
  M6BStages5To9Bundle,
  MergeCandidateRecord,
  ModelCallLedgerRecord,
  ProductPipelineBundle,
  ProductPipelineSessionRecord,
  ReleaseAcceptancePackageRecord,
  ResourceUsageMetricRecord,
  ReviewArtifactRecord,
  ReviewSessionRecord,
  Stage1DiscoveryItemRecord,
  Stage4ConsistencyReport,
  StageApprovalGateRecord,
  StageApprovalGateStage,
  StageArtifactRecord,
  TargetTrustTier,
  TaskLeaseRecord,
  TaskPlanLinkRecord,
  TaskRecord,
  TaskStatus,
  VerificationRunRecord,
  VerifiedCodeImportRecord,
} from "@software-factory/shared-types";
import { CodeImportError, validateCodeImportSubmission } from "@software-factory/task-contract";
import type { GitTreeImportCandidateInput, TaskContractSpec } from "@software-factory/task-contract";
import type {
  Docker3TierVerifier,
  ImmutableSourceSnapshotStore,
  RetryableVerificationResult,
  TierCommandSpec,
} from "@software-factory/verifier";
import type { ApprovalCenterBundle, CoreApiAuthContext, CoreApiService } from "./index.ts";

function sanitizeHttpModelConfig(raw: unknown): ModelProviderConfig | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new BadRequestHttpError("model_config must be an object");
  }
  const candidate = raw as Record<string, unknown>;
  const provider = candidate.provider;
  const model = candidate.model;
  if (provider !== "anthropic" && provider !== "openai" && provider !== "google") {
    throw new BadRequestHttpError(
      "model_config.provider must be one of anthropic, openai, google"
    );
  }
  if (typeof model !== "string" || !model.trim()) {
    throw new BadRequestHttpError("model_config.model must be a non-empty string");
  }
  return {
    provider,
    model: model.trim(),
    ...(typeof candidate.apiKey === "string" ? { apiKey: candidate.apiKey } : {}),
    ...(typeof candidate.apiKeyEnvVar === "string" ? { apiKeyEnvVar: candidate.apiKeyEnvVar } : {}),
    ...(typeof candidate.baseUrl === "string" ? { baseUrl: candidate.baseUrl } : {}),
    ...(typeof candidate.timeoutMs === "number" ? { timeoutMs: candidate.timeoutMs } : {}),
    allowInsecureHttpBaseUrl: false,
  };
}

export const CORE_API_AUTH_HEADER = "x-sf-auth-token";

export function encodeCoreApiAuthHeader(auth: CoreApiAuthContext): string {
  return Buffer.from(JSON.stringify(auth), "utf8").toString("base64url");
}

export function decodeCoreApiAuthHeader(
  headerValue: string | string[] | undefined
): CoreApiAuthContext | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || !raw.trim()) {
    return null;
  }
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith("{")
    ? trimmed
    : Buffer.from(trimmed, "base64url").toString("utf8");
  try {
    const parsed = JSON.parse(jsonText) as CoreApiAuthContext;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface CoreApiVerifyHttpPolicy {
  /** Allow verified ORG_ADMIN callers to override isolation or command/image allowlists on POST /verify. Default: false. */
  readonly allowAdminVerifyOverrides?: boolean;
  /** Allowed binary executables for tier1/tier2/tier3 commands. Default: ["node", process.execPath]. */
  readonly allowedCommandBinaries?: readonly string[];
  /** Allowed Docker image tags/digests. Default: ["node:22-alpine"]. */
  readonly allowedDockerImages?: readonly string[];
  /** Allowed extra_env keys. Default: []. */
  readonly allowedEnvKeys?: readonly string[];
}

export interface CoreApiHttpServerOptions {
  readonly coreApi: CoreApiService;
  readonly host?: string;
  readonly port?: number;
  readonly snapshotStore?: ImmutableSourceSnapshotStore;
  readonly defaultVerifier?: Docker3TierVerifier;
  readonly defaultAgentGateway?: AgentGatewayService;
  readonly defaultOrphanedDiffProvider?: Parameters<
    ControlPlaneStore["runLeaseExpiryAndOrphanedPushReconciler"]
  >[0];
  readonly verifyPolicy?: CoreApiVerifyHttpPolicy;
  readonly enableTestFaultInjection?: boolean;
}

class BadRequestHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestHttpError";
  }
}

/**
 * Live HTTP Control Plane API Server wrapping `CoreApiService` (`M5`).
 * Exposes task dispatch, candidate building, verification/review triggers,
 * Approval Center, 8-field approval submission, atomic CAS merge, lineage inspection,
 * resource usage metrics, and orphaned-push reconciliation over HTTP JSON.
 */
export class CoreApiHttpServer {
  private readonly coreApi: CoreApiService;
  private readonly host: string;
  private readonly port: number;
  private readonly snapshotStore?: ImmutableSourceSnapshotStore;
  private readonly defaultVerifier?: Docker3TierVerifier;
  private readonly defaultAgentGateway?: AgentGatewayService;
  private readonly defaultOrphanedDiffProvider?: CoreApiHttpServerOptions["defaultOrphanedDiffProvider"];
  private readonly verifyPolicy: {
    readonly allowAdminVerifyOverrides: boolean;
    readonly allowedCommandBinaries: readonly string[];
    readonly allowedDockerImages: readonly string[];
    readonly allowedEnvKeys: readonly string[];
  };
  private readonly enableTestFaultInjection: boolean;
  private server: Server | null = null;

  constructor(options: CoreApiHttpServerOptions) {
    this.coreApi = options.coreApi;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.snapshotStore = options.snapshotStore ?? options.coreApi.snapshotStore ?? undefined;
    this.defaultVerifier = options.defaultVerifier;
    this.defaultAgentGateway = options.defaultAgentGateway;
    this.defaultOrphanedDiffProvider = options.defaultOrphanedDiffProvider;
    this.verifyPolicy = {
      allowAdminVerifyOverrides: options.verifyPolicy?.allowAdminVerifyOverrides ?? false,
      allowedCommandBinaries: options.verifyPolicy?.allowedCommandBinaries ?? [
        "node",
        process.execPath,
      ],
      allowedDockerImages: options.verifyPolicy?.allowedDockerImages ?? ["node:22-alpine"],
      allowedEnvKeys: options.verifyPolicy?.allowedEnvKeys ?? [],
    };
    this.enableTestFaultInjection = options.enableTestFaultInjection ?? false;
  }

  public async start(): Promise<{ port: number; baseUrl: string }> {
    if (this.server) {
      throw new Error("CoreApiHttpServer already started");
    }
    this.server = createServer((req, res) => {
      const parent = extractHttpTraceContext(req.headers);
      const span = this.coreApi.telemetry.startSpan({ name: "http.server.request", kind: "SERVER", parentContext: parent,
        attributes: { "http.request.method": req.method ?? "GET" } });
      res.setHeader("traceparent", formatTraceparent(span.context));
      res.once("finish", () => {
        span.setAttribute("http.response.status_code", res.statusCode);
        span.setStatus(res.statusCode >= 500 ? "ERROR" : "OK");
        this.coreApi.telemetry.recordCounter("http.server.requests", 1, { status: res.statusCode });
        span.end();
      });
      void this.coreApi.telemetry.runWithTraceContext(span.context, () => this.handleRequest(req, res));
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => {
        this.server!.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected CoreApiHttpServer address");
    }
    return {
      port: addr.port,
      baseUrl: `http://${this.host}:${addr.port}`,
    };
  }

  public async stop(): Promise<void> {
    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
    this.sendJsonPayload(res, statusCode, JSON.stringify(body));
  }

  private sendJsonPayload(res: ServerResponse, statusCode: number, payload: string | Buffer): void {
    res.writeHead(statusCode, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      Connection: "close",
    });
    res.end(payload);
  }

  private async readJsonBody<T>(req: IncomingMessage): Promise<T> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 4 * 1024 * 1024) {
        throw new BadRequestHttpError("Request body exceeds 4 MiB limit");
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) {
      return {} as T;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new BadRequestHttpError("Malformed JSON request body");
    }
  }

  private requireAuth(req: IncomingMessage): CoreApiAuthContext | null {
    return decodeCoreApiAuthHeader(req.headers[CORE_API_AUTH_HEADER]);
  }

  private sendError(res: ServerResponse, err: unknown): void {
    if (err instanceof ReadProjectionError) { this.sendJson(res, err.httpStatus, { error_code: err.code }); return; }
    if (err instanceof CodeImportError) {
      this.sendJson(res, err.httpStatus, { error_code: err.code, reason: err.message }); return;
    }
    if (err instanceof BudgetAutoPausedError || err instanceof TaskDependencyBlockedError) {
      this.sendJson(res, err.httpStatus, { error_code: err.code, reason: err.message });
      return;
    }
    if (err instanceof BadRequestHttpError) {
      this.sendJson(res, 400, {
        error_code: "ERR_BAD_REQUEST",
        reason: err.message,
      });
      return;
    }
    if (err instanceof CostBudgetExceededError) {
      this.sendJson(res, 402, {
        error_code: err.code,
        limit_scope: err.limitScope,
        cost_session_id: err.costSessionId,
        ledger_id: err.ledgerId,
        details: err.details,
        reason: err.message,
      });
      return;
    }
    if (err instanceof StructuredOutputValidationError) {
      this.sendJson(res, 422, {
        error_code: err.code,
        validation_errors: err.validationErrors,
        reason: err.message,
      });
      return;
    }
    if (err instanceof PromptVersionConflictError) {
      this.sendJson(res, 409, {
        error_code: err.code,
        prompt_id: err.promptId,
        version: err.version,
        reason: err.message,
      });
      return;
    }
    if (err instanceof PromptNotFoundError) {
      this.sendJson(res, 404, {
        error_code: err.code,
        prompt_id: err.promptId,
        version: err.version,
        reason: err.message,
      });
      return;
    }
    if (err instanceof PromptRenderError) {
      this.sendJson(res, 400, {
        error_code: err.code,
        reason: err.message,
      });
      return;
    }
    if (err instanceof ModelProviderConfigurationError) {
      this.sendJson(res, 503, {
        error_code: err.code,
        provider: err.provider,
        reason: err.message,
      });
      return;
    }
    if (err instanceof ModelProviderHttpError) {
      this.sendJson(res, 502, {
        error_code: "ERR_MODEL_PROVIDER_UPSTREAM",
        provider: err.provider,
        upstream_status: err.statusCode,
        reason: err.message,
      });
      return;
    }
    if (err instanceof Ac10ViolationError) {
      this.sendJson(res, 422, {
        error_code: err.code,
        sqlState: err.sqlState,
        offending_item_ids: err.offendingItemIds,
        reason: err.message,
      });
      return;
    }
    if (err instanceof ApprovalExpiredOrStaleError) {
      this.sendJson(res, 409, {
        error_code: err.code,
        sqlState: err.sqlState,
        approval_request_status: err.approvalRequestStatus,
        reason: err.message,
      });
      return;
    }
    if (err instanceof SimulatedPostMergeCrashError) {
      this.sendJson(res, 500, {
        error_code: err.code,
        merge_op_id: err.mergeOpId,
        reason: err.message,
      });
      return;
    }
    if (err instanceof PostgresRlsError) {
      const status =
        err.sqlState === "42501"
          ? 403
          : err.sqlState === "23503"
          ? 404
          : err.sqlState === "23505"
          ? 409
          : 422;
      const errorCode =
        err.sqlState === "42501"
          ? "ERR_FORBIDDEN_RLS"
          : err.sqlState === "23503"
          ? "ERR_NOT_FOUND_FK"
          : err.sqlState === "23505"
          ? "ERR_CONFLICT_UNIQUE"
          : "ERR_CHECK_VIOLATION";
      this.sendJson(res, status, {
        error_code: errorCode,
        sqlState: err.sqlState,
        reason: err.message,
      });
      return;
    }
    this.sendJson(res, 500, {
      error_code: "ERR_INTERNAL",
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", `http://${this.host}`);
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/health") {
        this.sendJson(res, 200, { ok: true, service: "core-api" });
        return;
      }

      const sessionRead = method === "GET" ? pathname.match(/^\/api\/v1\/projects\/([^/]+)\/sessions$/) : null;
      const costSnapshotRead = method === "GET"
        ? pathname.match(/^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/cost-session-snapshot$/) : null;
      const auth = this.requireAuth(req);
      const pendingApprovalsRead = method === "GET"
        ? pathname.match(/^\/api\/v1\/projects\/([^/]+)\/pending-approvals$/) : null;
      if (pendingApprovalsRead?.[1]) {
        let projectId = "";
        try { projectId = decodeURIComponent(pendingApprovalsRead[1]); }
        catch { /* The projection validates the pathname after checking auth transport. */ }
        this.sendJsonPayload(res, 200, await this.coreApi.readPendingApprovalsProjectionBody(auth, projectId, url.searchParams));
        return;
      }

      const timelineRead = method === "GET"
        ? pathname.match(/^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/timeline$/) : null;
      if (timelineRead?.[1] && timelineRead[2]) {
        const decodeId = (segment: string): string => {
          try { return decodeURIComponent(segment); }
          catch { return ""; }
        };
        this.sendJsonPayload(res, 200, await this.coreApi.readTimelineProjectionBody(
          auth, decodeId(timelineRead[1]), decodeId(timelineRead[2]), url.searchParams,
        ));
        return;
      }

      if (!auth) {
        if (sessionRead || costSnapshotRead) throw new ReadProjectionError(401, "ERR_UNAUTHORIZED");
        this.sendJson(res, 401, {
          error_code: "ERR_UNAUTHORIZED",
          reason: `Missing or invalid ${CORE_API_AUTH_HEADER} header`,
        });
        return;
      }

      const projectRead = pathname.match(/^\/api\/v1\/projects(?:\/([^/]+))?$/);
      if (method === "GET" && projectRead) {
        let projectId: string | undefined;
        try { projectId = projectRead[1] ? decodeURIComponent(projectRead[1]) : undefined; }
        catch { throw new ReadProjectionError(400, "ERR_READ_QUERY_INVALID"); }
        this.sendJson(res, 200, await this.coreApi.readProjectProjection(auth, projectId, url.searchParams));
        return;
      }

      if (sessionRead?.[1]) {
        let projectId: string;
        try { projectId = decodeURIComponent(sessionRead[1]); }
        catch { throw new ReadProjectionError(400, "ERR_READ_QUERY_INVALID"); }
        this.sendJson(res, 200, await this.coreApi.readSessionProjection(auth, projectId, url.searchParams));
        return;
      }

      if (costSnapshotRead?.[1] && costSnapshotRead[2]) {
        // Keep auth and scope precedence even when a path segment cannot be decoded.
        const decodeId = (segment: string): string => {
          try { return decodeURIComponent(segment); }
          catch { return ""; }
        };
        this.sendJsonPayload(res, 200, await this.coreApi.readCostSessionProjectionBody(
          auth, decodeId(costSnapshotRead[1]), decodeId(costSnapshotRead[2]), url.searchParams,
        ));
        return;
      }

      const taskRead = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/sessions\/([^/]+)\/tasks$/);
      if (method === "GET" && taskRead?.[1] && taskRead[2]) {
        let projectId: string, sessionId: string;
        try { projectId = decodeURIComponent(taskRead[1]); sessionId = decodeURIComponent(taskRead[2]); }
        catch { throw new ReadProjectionError(400, "ERR_READ_QUERY_INVALID"); }
        this.sendJson(res, 200, await this.coreApi.readTaskProjection(auth, projectId, sessionId, url.searchParams));
        return;
      }

      const budgetRead = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/budget-snapshot$/);
      if (method === "GET" && budgetRead?.[1]) {
        let projectId: string;
        try { projectId = decodeURIComponent(budgetRead[1]); }
        catch { throw new ReadProjectionError(400, "ERR_READ_QUERY_INVALID"); }
        this.sendJson(res, 200, await this.coreApi.readBudgetProjection(auth, projectId, url.searchParams));
        return;
      }

      const budgetRoute = pathname.match(/^\/api\/v1\/projects\/([^/]+)(?:\/tasks\/([^/]+))?\/budget(?:\/(resume))?$/);
      if (budgetRoute?.[1]) {
        const projectId = decodeURIComponent(budgetRoute[1]);
        const taskId = budgetRoute[2] ? decodeURIComponent(budgetRoute[2]) : null;
        if (method === "GET" && !taskId && !budgetRoute[3]) {
          this.sendJson(res, 200, await this.coreApi.getBudgetSnapshot(projectId, auth)); return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody<Record<string, unknown>>(req);
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequestHttpError("Budget body must be an object");
          const fields = taskId ? ["max_task_tokens", "max_task_cost_micro_usd", "max_task_wall_time_ms"]
            : ["max_project_tokens", "max_project_cost_micro_usd", "max_project_wall_time_ms", "default_task_max_tokens", "default_task_max_cost_micro_usd", "default_task_max_wall_time_ms", "max_concurrent_tasks"];
          const limits: Record<string, number | null> = {};
          for (const field of fields) {
            const value = body[field];
            if (value === undefined) continue;
            if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1))
              throw new BadRequestHttpError(`${field} must be a positive safe integer or null`);
            limits[field] = value as number | null;
          }
          const result = budgetRoute[3]
            ? (typeof body.reason !== "string" || !body.reason.trim()
              ? (() => { throw new BadRequestHttpError("reason required to resume budget"); })()
              : taskId ? await this.coreApi.resumeTaskBudget(projectId, auth, { ...limits, task_id: taskId, reason: body.reason })
                : await this.coreApi.resumeBudget(projectId, auth, { ...limits, reason: body.reason }))
            : taskId ? await this.coreApi.updateTaskBudget(projectId, auth, { ...limits, task_id: taskId })
              : await this.coreApi.updateProjectBudget(projectId, auth, limits);
          this.sendJson(res, 200, result); return;
        }
      }

      const depsRoute = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/task-dependencies$/);
      if (depsRoute?.[1]) {
        const projectId = decodeURIComponent(depsRoute[1]);
        if (method === "GET") { this.sendJson(res, 200, { dependencies: await this.coreApi.listTaskDependencies(projectId, auth) }); return; }
        if (method === "POST") {
          const body = await this.readJsonBody<{ task_id: string; depends_on_task_id: string }>(req);
          if (typeof body?.task_id !== "string" || typeof body.depends_on_task_id !== "string") throw new BadRequestHttpError("task_id and depends_on_task_id required");
          this.sendJson(res, 201, await this.coreApi.addTaskDependency(projectId, auth, {
            task_id: body.task_id, depends_on_task_id: body.depends_on_task_id, dependency_kind: "MANUAL" })); return;
        }
      }
      const schedulerRoute = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/scheduler\/dispatch$/);
      if (method === "POST" && schedulerRoute?.[1]) {
        const body = await this.readJsonBody<{ worker_id: string; max_tasks?: number }>(req);
        this.sendJson(res, 200, await this.coreApi.scheduleReadyTasks(decodeURIComponent(schedulerRoute[1]), auth,
          { worker_id: body?.worker_id, max_tasks: body?.max_tasks })); return;
      }
      const queueRoute = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/merge-queue(?:\/(drain))?$/);
      if (queueRoute?.[1]) {
        const projectId = decodeURIComponent(queueRoute[1]);
        if (method === "GET" && !queueRoute[2]) {
          this.sendJson(res, 200, { entries: await this.coreApi.listMergeQueue(projectId, auth) }); return;
        }
        if (method === "POST" && queueRoute[2]) {
          rejectRepositoryHints(await this.readJsonBody(req));
          this.sendJson(res, 200, { entry: await this.coreApi.drainMergeQueue(projectId, auth, { require_real_git: true }) }); return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody<{ task_id: string; merge_candidate_id: string; approval_id: string }>(req);
          if (typeof body?.task_id !== "string" || typeof body.merge_candidate_id !== "string" || typeof body.approval_id !== "string") throw new BadRequestHttpError("task_id, merge_candidate_id and approval_id required");
          this.sendJson(res, 201, await this.coreApi.enqueueMerge(projectId, auth, {
            task_id: body.task_id, merge_candidate_id: body.merge_candidate_id, approval_id: body.approval_id })); return;
        }
      }

      const importsRoute = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/imports$/);
      if (method === "POST" && importsRoute?.[1] && importsRoute[2]) {
        const body = await this.readJsonBody<{ lease_id: string; lease_epoch: number; submission: unknown }>(req);
        if (typeof body?.lease_id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lease_id) || !Number.isSafeInteger(body.lease_epoch) || body.lease_epoch < 1)
          throw new BadRequestHttpError("lease_id and a positive integer lease_epoch required");
        rejectRepositoryHints(body);
        const receipt = await this.coreApi.submitCodeImport(decodeURIComponent(importsRoute[1]), auth, {
          task_id: decodeURIComponent(importsRoute[2]), lease_id: body.lease_id, lease_epoch: body.lease_epoch,
          submission: validateCodeImportSubmission(body.submission),
        });
        this.sendJson(res, 200, receipt); return;
      }

      const tasksCollection = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/tasks$/);
      if (tasksCollection?.[1]) {
        const projectId = decodeURIComponent(tasksCollection[1]);
        if (method === "POST") {
          const body = await this.readJsonBody<{
            title: string;
            task_contract: TaskContractSpec;
            base_main_commit_hash?: string;
            max_rework_cycles?: number;
            depends_on_task_ids?: readonly string[];
          }>(req);
          if (!body.title || !body.task_contract) {
            throw new BadRequestHttpError("title and task_contract are required");
          }
          if (body.depends_on_task_ids !== undefined && (!Array.isArray(body.depends_on_task_ids) || body.depends_on_task_ids.some((id) => typeof id !== "string"))) {
            throw new BadRequestHttpError("depends_on_task_ids must be an array of task IDs");
          }
          const created = await this.coreApi.createTask(projectId, auth, body);
          this.sendJson(res, 201, created);
          return;
        }
        if (method === "GET") {
          const list = await this.coreApi.listTasks(projectId, auth);
          this.sendJson(res, 200, { tasks: list });
          return;
        }
      }

      const reconcilerMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/reconciler\/orphaned-pushes$/
      );
      if (method === "POST" && reconcilerMatch?.[1]) {
        const projectId = decodeURIComponent(reconcilerMatch[1]);
        const results = await this.coreApi.runOrphanedPushReconciler(
          projectId,
          auth,
          this.defaultOrphanedDiffProvider
        );
        this.sendJson(res, 200, { recovered: results });
        return;
      }

      const singleTaskMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/tasks\/([^/]+)$/
      );
      if (method === "GET" && singleTaskMatch?.[1] && singleTaskMatch?.[2]) {
        const projectId = decodeURIComponent(singleTaskMatch[1]);
        const taskId = decodeURIComponent(singleTaskMatch[2]);
        const task = await this.coreApi.getTask(projectId, auth, taskId);
        if (!task) {
          this.sendJson(res, 404, {
            error_code: "ERR_TASK_NOT_FOUND",
            reason: `Task ${taskId} not found in project ${projectId}`,
          });
          return;
        }
        this.sendJson(res, 200, task);
        return;
      }

      const costSessionsMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/cost-sessions$/
      );
      if (method === "POST" && costSessionsMatch?.[1]) {
        const projectId = decodeURIComponent(costSessionsMatch[1]);
        const body = await this.readJsonBody<{
          cost_session_id?: string;
          pipeline_session_id?: string | null;
          task_id?: string | null;
          max_tokens_per_request: number;
          max_cost_micro_usd_per_request: number;
          session_token_budget: number;
          session_cost_budget_micro_usd: number;
        }>(req);
        if (
          typeof body.max_tokens_per_request !== "number" ||
          typeof body.max_cost_micro_usd_per_request !== "number" ||
          typeof body.session_token_budget !== "number" ||
          typeof body.session_cost_budget_micro_usd !== "number"
        ) {
          throw new BadRequestHttpError(
            "max_tokens_per_request, max_cost_micro_usd_per_request, session_token_budget, and session_cost_budget_micro_usd are required numeric budgets"
          );
        }
        const created = await this.coreApi.createCostSession(projectId, auth, body);
        this.sendJson(res, 201, created);
        return;
      }

      const singleCostSessionMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/cost-sessions\/([^/]+)$/
      );
      if (method === "GET" && singleCostSessionMatch?.[1] && singleCostSessionMatch?.[2]) {
        const projectId = decodeURIComponent(singleCostSessionMatch[1]);
        const costSessionId = decodeURIComponent(singleCostSessionMatch[2]);
        const costView = await this.coreApi.getCostSessionWithLedgers(
          projectId,
          auth,
          costSessionId
        );
        if (!costView) {
          this.sendJson(res, 404, {
            error_code: "ERR_COST_SESSION_NOT_FOUND",
            reason: `Cost session ${costSessionId} not found in project ${projectId}`,
          });
          return;
        }
        this.sendJson(res, 200, costView);
        return;
      }

      const pipelineSessionsMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions$/
      );
      if (pipelineSessionsMatch?.[1]) {
        const projectId = decodeURIComponent(pipelineSessionsMatch[1]);
        if (method === "POST") {
          const body = await this.readJsonBody<{
            pipeline_session_id?: string;
            cost_session_id?: string | null;
            cost_budget?: {
              cost_session_id?: string;
              max_tokens_per_request: number;
              max_cost_micro_usd_per_request: number;
              session_token_budget: number;
              session_cost_budget_micro_usd: number;
            };
            title: string;
            raw_idea_text: string;
          }>(req);
          if (
            typeof body.title !== "string" ||
            !body.title.trim() ||
            typeof body.raw_idea_text !== "string" ||
            !body.raw_idea_text.trim()
          ) {
            throw new BadRequestHttpError("title and raw_idea_text are required non-empty strings");
          }
          if (
            body.cost_budget !== undefined &&
            (typeof body.cost_budget !== "object" ||
              body.cost_budget === null ||
              typeof body.cost_budget.max_tokens_per_request !== "number" ||
              typeof body.cost_budget.max_cost_micro_usd_per_request !== "number" ||
              typeof body.cost_budget.session_token_budget !== "number" ||
              typeof body.cost_budget.session_cost_budget_micro_usd !== "number")
          ) {
            throw new BadRequestHttpError(
              "cost_budget must include numeric per-request and session token/cost budgets"
            );
          }
          const created = await this.coreApi.createPipelineSession(projectId, auth, body);
          this.sendJson(res, 201, created);
          return;
        }
        if (method === "GET") {
          const sessions = await this.coreApi.listPipelineSessions(projectId, auth);
          this.sendJson(res, 200, { sessions });
          return;
        }
      }

      const singlePipelineMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)$/
      );
      if (method === "GET" && singlePipelineMatch?.[1] && singlePipelineMatch?.[2]) {
        const projectId = decodeURIComponent(singlePipelineMatch[1]);
        const pipelineSessionId = decodeURIComponent(singlePipelineMatch[2]);
        const bundle = await this.coreApi.getPipelineBundle(projectId, auth, pipelineSessionId);
        if (!bundle) {
          this.sendJson(res, 404, {
            error_code: "ERR_PIPELINE_SESSION_NOT_FOUND",
            reason: `Product pipeline session ${pipelineSessionId} not found in project ${projectId}`,
          });
          return;
        }
        this.sendJson(res, 200, bundle);
        return;
      }

      const stage1ExtractMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/stage1\/extract$/
      );
      if (method === "POST" && stage1ExtractMatch?.[1] && stage1ExtractMatch?.[2]) {
        const projectId = decodeURIComponent(stage1ExtractMatch[1]);
        const pipelineSessionId = decodeURIComponent(stage1ExtractMatch[2]);
        const body = await this.readJsonBody<{
          cost_session_id?: string;
          prompt_version?: string;
          max_tokens?: number;
          temperature?: number;
          model_config?: unknown;
        }>(req);
        const outcome = await this.coreApi.runPipelineStage1Extract(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          cost_session_id: body.cost_session_id,
          prompt_version: body.prompt_version,
          max_tokens: body.max_tokens,
          temperature: body.temperature,
          model_config: sanitizeHttpModelConfig(body.model_config),
        });
        this.sendJson(res, 200, outcome);
        return;
      }

      const stage1ResolveMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/stage1\/items\/([^/]+)\/resolve$/
      );
      if (
        method === "POST" &&
        stage1ResolveMatch?.[1] &&
        stage1ResolveMatch?.[2] &&
        stage1ResolveMatch?.[3]
      ) {
        const projectId = decodeURIComponent(stage1ResolveMatch[1]);
        const pipelineSessionId = decodeURIComponent(stage1ResolveMatch[2]);
        const itemId = decodeURIComponent(stage1ResolveMatch[3]);
        const body = await this.readJsonBody<{
          decision?: "CONFIRM" | "REJECT";
          resolution_note?: string | null;
        }>(req);
        if (body.decision !== "CONFIRM" && body.decision !== "REJECT") {
          throw new BadRequestHttpError("decision must be CONFIRM or REJECT");
        }
        const resolved = await this.coreApi.resolvePipelineStage1Item(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          item_id: itemId,
          decision: body.decision,
          resolution_note: body.resolution_note,
        });
        this.sendJson(res, 200, resolved);
        return;
      }

      const stage2RequirementsMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/stage2\/requirements$/
      );
      if (method === "POST" && stage2RequirementsMatch?.[1] && stage2RequirementsMatch?.[2]) {
        const projectId = decodeURIComponent(stage2RequirementsMatch[1]);
        const pipelineSessionId = decodeURIComponent(stage2RequirementsMatch[2]);
        const body = await this.readJsonBody<{
          cost_session_id?: string;
          prompt_version?: string;
          max_tokens?: number;
          temperature?: number;
          model_config?: unknown;
        }>(req);
        const outcome = await this.coreApi.runPipelineStage2Requirements(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          cost_session_id: body.cost_session_id,
          prompt_version: body.prompt_version,
          max_tokens: body.max_tokens,
          temperature: body.temperature,
          model_config: sanitizeHttpModelConfig(body.model_config),
        });
        this.sendJson(res, 200, outcome);
        return;
      }

      const stage3ArchitectureMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/stage3\/architecture$/
      );
      if (method === "POST" && stage3ArchitectureMatch?.[1] && stage3ArchitectureMatch?.[2]) {
        const projectId = decodeURIComponent(stage3ArchitectureMatch[1]);
        const pipelineSessionId = decodeURIComponent(stage3ArchitectureMatch[2]);
        const body = await this.readJsonBody<{
          cost_session_id?: string;
          stage2_artifact_id?: string;
          prompt_version?: string;
          max_tokens?: number;
          temperature?: number;
          model_config?: unknown;
        }>(req);
        const outcome = await this.coreApi.runPipelineStage3Architecture(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          cost_session_id: body.cost_session_id,
          stage2_artifact_id: body.stage2_artifact_id,
          prompt_version: body.prompt_version,
          max_tokens: body.max_tokens,
          temperature: body.temperature,
          model_config: sanitizeHttpModelConfig(body.model_config),
        });
        this.sendJson(res, 200, outcome);
        return;
      }

      const stage4CheckMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/stage4\/consistency-check$/
      );
      if (method === "POST" && stage4CheckMatch?.[1] && stage4CheckMatch?.[2]) {
        const projectId = decodeURIComponent(stage4CheckMatch[1]);
        const pipelineSessionId = decodeURIComponent(stage4CheckMatch[2]);
        const body = await this.readJsonBody<{
          stage1_artifact_id?: string;
          stage2_artifact_id?: string;
          stage3_artifact_id?: string;
          checked_at?: string;
        }>(req);
        const outcome = await this.coreApi.runPipelineStage4ConsistencyCheck(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          stage1_artifact_id: body.stage1_artifact_id,
          stage2_artifact_id: body.stage2_artifact_id,
          stage3_artifact_id: body.stage3_artifact_id,
          checked_at: body.checked_at,
        });
        this.sendJson(res, 200, outcome);
        return;
      }

      const pipelineGateMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/approval-gates$/
      );
      if (method === "POST" && pipelineGateMatch?.[1] && pipelineGateMatch?.[2]) {
        const projectId = decodeURIComponent(pipelineGateMatch[1]);
        const pipelineSessionId = decodeURIComponent(pipelineGateMatch[2]);
        const body = await this.readJsonBody<{
          gate_stage?: StageApprovalGateStage;
          target_artifact_id?: string;
          target_artifact_sha256?: string;
          decision?: "APPROVED" | "REJECTED" | "REQUEST_CHANGES";
          rationale?: string | null;
        }>(req);
        if (
          body.gate_stage !== "STAGE_1_DISCOVERY" &&
          body.gate_stage !== "STAGE_2_REQUIREMENTS" &&
          body.gate_stage !== "STAGE_3_ARCHITECTURE" &&
          body.gate_stage !== "STAGE_4_SPEC_FREEZE"
        ) {
          throw new BadRequestHttpError(
            "gate_stage must be STAGE_1_DISCOVERY, STAGE_2_REQUIREMENTS, STAGE_3_ARCHITECTURE, or STAGE_4_SPEC_FREEZE"
          );
        }
        if (
          body.decision !== "APPROVED" &&
          body.decision !== "REJECTED" &&
          body.decision !== "REQUEST_CHANGES"
        ) {
          throw new BadRequestHttpError(
            "decision must be APPROVED, REJECTED, or REQUEST_CHANGES"
          );
        }
        const gate = await this.coreApi.submitPipelineApprovalGate(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          gate_stage: body.gate_stage,
          target_artifact_id: body.target_artifact_id,
          target_artifact_sha256: body.target_artifact_sha256,
          decision: body.decision,
          rationale: body.rationale,
        });
        this.sendJson(res, 201, gate);
        return;
      }

      const pipelineFreezeMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/freeze$/
      );
      if (method === "POST" && pipelineFreezeMatch?.[1] && pipelineFreezeMatch?.[2]) {
        const projectId = decodeURIComponent(pipelineFreezeMatch[1]);
        const pipelineSessionId = decodeURIComponent(pipelineFreezeMatch[2]);
        const body = await this.readJsonBody<{
          stage1_artifact_id?: string;
          stage1_artifact_sha256?: string;
          stage2_artifact_id?: string;
          stage2_artifact_sha256?: string;
          stage3_artifact_id?: string;
          stage3_artifact_sha256?: string;
          validation_report_artifact_id?: string;
          validation_report_sha256?: string;
          approval_gate_id?: string;
        }>(req);
        const freeze = await this.coreApi.freezePipelineBaseline(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          ...body,
        });
        this.sendJson(res, 201, freeze);
        return;
      }

      // Milestone M6B: Agent Profiles (Stage 6) & Stages 5–9 Lifecycle
      const agentProfilesMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/agent-profiles$/
      );
      if (agentProfilesMatch?.[1]) {
        const projectId = decodeURIComponent(agentProfilesMatch[1]);
        if (method === "GET") {
          const roleParam = url.searchParams.get("role") as AgentOrgRole | null;
          const activeOnly = url.searchParams.get("active_only") === "true";
          const profiles = await this.coreApi.listAgentOrganizationProfiles(projectId, auth, {
            role: roleParam ?? undefined,
            active_only: activeOnly,
          });
          this.sendJson(res, 200, { profiles });
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody<{
            profile_id?: string;
            profile_key?: string;
            role?: AgentOrgRole;
            principal_id?: string;
            provider?: string;
            model?: string;
            execution_target_type?: ExecutionTargetType;
            trust_tier?: TargetTrustTier;
            target_locator?: string | null;
            capabilities_json?: Readonly<Record<string, unknown>>;
            is_active?: boolean;
          }>(req);
          if (
            !body.profile_key ||
            !body.role ||
            !body.principal_id ||
            !body.provider ||
            !body.model ||
            !body.execution_target_type ||
            !body.trust_tier
          ) {
            throw new BadRequestHttpError(
              "profile_key, role, principal_id, provider, model, execution_target_type, and trust_tier are required"
            );
          }
          const profile = await this.coreApi.upsertAgentOrganizationProfile(projectId, auth, {
            profile_id: body.profile_id,
            profile_key: body.profile_key,
            role: body.role,
            principal_id: body.principal_id,
            provider: body.provider,
            model: body.model,
            execution_target_type: body.execution_target_type,
            trust_tier: body.trust_tier,
            target_locator: body.target_locator ?? null,
            capabilities_json: body.capabilities_json ?? {},
            is_active: body.is_active ?? true,
          });
          this.sendJson(res, 200, profile);
          return;
        }
      }

      const validatePairMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/agent-profiles\/validate-pair$/
      );
      if (method === "POST" && validatePairMatch?.[1]) {
        const projectId = decodeURIComponent(validatePairMatch[1]);
        const body = await this.readJsonBody<{
          developer_profile_id?: string;
          reviewer_profile_id?: string;
        }>(req);
        if (!body.developer_profile_id || !body.reviewer_profile_id) {
          throw new BadRequestHttpError(
            "developer_profile_id and reviewer_profile_id are required"
          );
        }
        const pair = await this.coreApi.validateStage6ReviewerPair(projectId, auth, {
          developer_profile_id: body.developer_profile_id,
          reviewer_profile_id: body.reviewer_profile_id,
        });
        this.sendJson(res, 200, pair);
        return;
      }

      const pipelineBootstrapMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/bootstrap$/
      );
      if (method === "POST" && pipelineBootstrapMatch?.[1] && pipelineBootstrapMatch?.[2]) {
        const projectId = decodeURIComponent(pipelineBootstrapMatch[1]);
        const pipelineSessionId = decodeURIComponent(pipelineBootstrapMatch[2]);
        const body = await this.readJsonBody<{
          repo_path?: string;
          trusted_acceptance_dir?: string;
          extra_protected_paths?: readonly string[];
          scaffold_files?: Readonly<Record<string, string>>;
          acceptance_specs?: Readonly<Record<string, Stage5AcceptanceSpecOverride>>;
        }>(req);
        const outcome = await this.coreApi.bootstrapPipelineProject(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          ...body,
        });
        this.sendJson(res, 201, outcome);
        return;
      }

      const stage7PlanMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/stage7\/plan$/
      );
      if (method === "POST" && stage7PlanMatch?.[1] && stage7PlanMatch?.[2]) {
        const projectId = decodeURIComponent(stage7PlanMatch[1]);
        const pipelineSessionId = decodeURIComponent(stage7PlanMatch[2]);
        const body = await this.readJsonBody<{
          cost_session_id?: string;
          prompt_version?: string;
          max_tokens?: number;
          temperature?: number;
          max_rework_cycles?: number;
          model_config?: unknown;
        }>(req);
        const outcome = await this.coreApi.runPipelineStage7Plan(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          cost_session_id: body.cost_session_id,
          prompt_version: body.prompt_version,
          max_tokens: body.max_tokens,
          temperature: body.temperature,
          max_rework_cycles: body.max_rework_cycles,
          model_config: sanitizeHttpModelConfig(body.model_config),
        });
        this.sendJson(res, 201, outcome);
        return;
      }

      const m6bBundleMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/m6b-bundle$/
      );
      if (method === "GET" && m6bBundleMatch?.[1] && m6bBundleMatch?.[2]) {
        const projectId = decodeURIComponent(m6bBundleMatch[1]);
        const pipelineSessionId = decodeURIComponent(m6bBundleMatch[2]);
        const bundle = await this.coreApi.getPipelineM6BBundle(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
        });
        this.sendJson(res, 200, bundle);
        return;
      }

      const changeRequestsMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/change-requests$/
      );
      if (changeRequestsMatch?.[1] && changeRequestsMatch?.[2]) {
        const projectId = decodeURIComponent(changeRequestsMatch[1]);
        const pipelineSessionId = decodeURIComponent(changeRequestsMatch[2]);
        if (method === "GET") {
          const changeRequests = await this.coreApi.listPipelineChangeRequests(
            projectId,
            auth,
            pipelineSessionId
          );
          this.sendJson(res, 200, { change_requests: changeRequests });
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody<{
            cr_id?: string;
            cr_key?: string;
            title?: string;
            rationale?: string;
            impacted_requirement_ids?: readonly string[];
            impacted_component_ids?: readonly string[];
            proposed_tasks?: readonly ChangeRequestProposedTaskSpec[];
          }>(req);
          if (
            !body.cr_key ||
            !body.title ||
            !body.rationale ||
            !Array.isArray(body.impacted_requirement_ids) ||
            !Array.isArray(body.proposed_tasks)
          ) {
            throw new BadRequestHttpError(
              "cr_key, title, rationale, impacted_requirement_ids, and proposed_tasks are required"
            );
          }
          const created = await this.coreApi.submitPipelineChangeRequest(projectId, auth, {
            cr_id: body.cr_id,
            pipeline_session_id: pipelineSessionId,
            cr_key: body.cr_key,
            title: body.title,
            rationale: body.rationale,
            impacted_requirement_ids: body.impacted_requirement_ids,
            impacted_component_ids: body.impacted_component_ids,
            proposed_tasks: body.proposed_tasks,
          });
          this.sendJson(res, 201, created);
          return;
        }
      }

      const crDecideMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/change-requests\/([^/]+)\/decide$/
      );
      if (method === "POST" && crDecideMatch?.[1] && crDecideMatch?.[2] && crDecideMatch?.[3]) {
        const projectId = decodeURIComponent(crDecideMatch[1]);
        const pipelineSessionId = decodeURIComponent(crDecideMatch[2]);
        const crId = decodeURIComponent(crDecideMatch[3]);
        const body = await this.readJsonBody<{
          decision?: "APPROVED" | "REJECTED";
          decision_rationale?: string | null;
        }>(req);
        if (body.decision !== "APPROVED" && body.decision !== "REJECTED") {
          throw new BadRequestHttpError("decision must be APPROVED or REJECTED");
        }
        const decided = await this.coreApi.decidePipelineChangeRequest(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          cr_id: crId,
          decision: body.decision,
          decision_rationale: body.decision_rationale ?? null,
        });
        this.sendJson(res, 200, decided);
        return;
      }

      const crApplyMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/change-requests\/([^/]+)\/apply$/
      );
      if (method === "POST" && crApplyMatch?.[1] && crApplyMatch?.[2] && crApplyMatch?.[3]) {
        const projectId = decodeURIComponent(crApplyMatch[1]);
        const pipelineSessionId = decodeURIComponent(crApplyMatch[2]);
        const crId = decodeURIComponent(crApplyMatch[3]);
        const applied = await this.coreApi.applyPipelineChangeRequest(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
          cr_id: crId,
        });
        this.sendJson(res, 200, applied);
        return;
      }

      const traceabilityMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/traceability$/
      );
      if (method === "GET" && traceabilityMatch?.[1] && traceabilityMatch?.[2]) {
        const projectId = decodeURIComponent(traceabilityMatch[1]);
        const pipelineSessionId = decodeURIComponent(traceabilityMatch[2]);
        const matrix = await this.coreApi.getPipelineTraceabilityMatrix(projectId, auth, {
          pipeline_session_id: pipelineSessionId,
        });
        this.sendJson(res, 200, matrix);
        return;
      }

      const reconcileMatch=pathname.match(/^\/api\/v1\/projects\/([^/]+)\/production-deployments\/([^/]+)\/(reconciliation-evidence|reconciliation-approvals|reconciliation)$/);
      if(reconcileMatch?.[1]&&reconcileMatch[2]){
        const projectId=decodeURIComponent(reconcileMatch[1]);const originalApprovalId=decodeURIComponent(reconcileMatch[2]);const action=reconcileMatch[3];
        if(method==="GET"&&action==="reconciliation-evidence"){this.sendJson(res,200,await this.coreApi.previewProductionReconciliation(projectId,auth,originalApprovalId));return;}
        if(method==="POST"&&action==="reconciliation-approvals"){const body=await this.readJsonBody<ApproveReconciliationInput>(req);this.sendJson(res,201,await this.coreApi.approveProductionReconciliation(projectId,auth,originalApprovalId,body));return;}
        if(method==="GET"&&action==="reconciliation"){const record=await this.coreApi.getProductionReconciliation(projectId,auth,originalApprovalId);this.sendJson(res,record?200:404,record??{error_code:"ERR_NOT_FOUND"});return;}
      }
      const revokeReconcileMatch=pathname.match(/^\/api\/v1\/projects\/([^/]+)\/deployment-reconciliations\/([^/]+)\/revoke$/);
      if(method==="POST"&&revokeReconcileMatch?.[1]&&revokeReconcileMatch[2]){await this.coreApi.revokeProductionReconciliationApproval(decodeURIComponent(revokeReconcileMatch[1]),auth,decodeURIComponent(revokeReconcileMatch[2]));this.sendJson(res,200,{revoked:true});return;}
      const executeReconcileMatch=pathname.match(/^\/api\/v1\/projects\/([^/]+)\/deployment-reconciliations$/);
      if(method==="POST"&&executeReconcileMatch?.[1]){const body=await this.readJsonBody<ExecuteReconciliationInput>(req);this.sendJson(res,200,await this.coreApi.executeProductionReconciliation(decodeURIComponent(executeReconcileMatch[1]),auth,body));return;}

      const deploymentMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/(deployment-approvals|production-deployments)(?:\/([^/]+)(?:\/(revoke))?)?$/);
      if (deploymentMatch?.[1]) {
        const projectId = decodeURIComponent(deploymentMatch[1]);
        const kind = deploymentMatch[2]; const approvalId = deploymentMatch[3] ? decodeURIComponent(deploymentMatch[3]) : undefined;
        if (method === "POST" && kind === "deployment-approvals" && !approvalId) {
          const body = await this.readJsonBody<ApproveProductionDeploymentInput>(req);
          this.sendJson(res,201,await this.coreApi.approveProductionDeployment(projectId,auth,body)); return;
        }
        if (method === "POST" && kind === "production-deployments" && !approvalId) {
          const body = await this.readJsonBody<ExecuteProductionDeploymentInput>(req);
          this.sendJson(res,200,await this.coreApi.executeProductionDeployment(projectId,auth,body)); return;
        }
        if (method === "POST" && kind === "deployment-approvals" && approvalId && deploymentMatch[4] === "revoke") {
          await this.coreApi.revokeProductionDeploymentApproval(projectId,auth,approvalId);
          this.sendJson(res,200,{revoked:true}); return;
        }
        if (method === "GET" && kind === "production-deployments" && approvalId && !deploymentMatch[4]) {
          const record = await this.coreApi.getProductionDeployment(projectId,auth,approvalId);
          this.sendJson(res,record ? 200 : 404,record ?? {error_code:"ERR_NOT_FOUND"}); return;
        }
      }

      const releasePackageMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/pipeline-sessions\/([^/]+)\/release-package$/
      );
      if (releasePackageMatch?.[1] && releasePackageMatch?.[2]) {
        const projectId = decodeURIComponent(releasePackageMatch[1]);
        const pipelineSessionId = decodeURIComponent(releasePackageMatch[2]);
        if (method === "GET") {
          const releasePackages = await this.coreApi.listPipelineReleasePackages(
            projectId,
            auth,
            pipelineSessionId
          );
          this.sendJson(res, 200, { release_packages: releasePackages });
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody<{
            notes?: string;
          }>(req);
          const pkg = await this.coreApi.issuePipelineReleasePackage(projectId, auth, {
            pipeline_session_id: pipelineSessionId,
            notes: body.notes,
          });
          this.sendJson(res, 201, pkg);
          return;
        }
      }

      const targetMatch=pathname.match(/^\/api\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/(execution-target|execute-target|target-dispatches)$/);
      if(targetMatch?.[1]&&targetMatch[2]){
        const projectId=decodeURIComponent(targetMatch[1]),taskId=decodeURIComponent(targetMatch[2]),action=targetMatch[3];
        if(action==="execution-target"&&method==="POST"){const body=await this.readJsonBody<AssignExecutionTargetInput>(req);this.sendJson(res,201,await this.coreApi.assignTaskExecutionTarget(projectId,auth,taskId,body));return;}
        if(action==="execution-target"&&method==="GET"){const assignment=await this.coreApi.getTaskExecutionTarget(projectId,auth,taskId);this.sendJson(res,assignment?200:404,assignment??{error_code:"ERR_NOT_FOUND"});return;}
        if(action==="execute-target"&&method==="POST"){const body=await this.readJsonBody<{execution_request_id:string}>(req);this.sendJson(res,200,await this.coreApi.executeTaskOnTarget(projectId,auth,taskId,body));return;}
        if(action==="target-dispatches"&&method==="GET"){this.sendJson(res,200,{dispatches:await this.coreApi.listTaskTargetDispatches(projectId,auth,taskId)});return;}
      }

      const taskActionMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/([a-z-]+)$/
      );
      if (!taskActionMatch?.[1] || !taskActionMatch?.[2] || !taskActionMatch?.[3]) {
        this.sendJson(res, 404, {
          error_code: "ERR_NOT_FOUND",
          reason: `Unknown route ${method} ${pathname}`,
        });
        return;
      }

      const projectId = decodeURIComponent(taskActionMatch[1]);
      const taskId = decodeURIComponent(taskActionMatch[2]);
      const action = taskActionMatch[3];

      if (method === "POST" && action === "dispatch") {
        const body = await this.readJsonBody<{
          worker_id: string;
          heartbeat_interval_ms?: number;
          lease_ttl_ms?: number;
        }>(req);
        if (!body.worker_id) {
          throw new BadRequestHttpError("worker_id is required");
        }
        const lease = await this.coreApi.dispatchTaskLease(projectId, auth, {
          ...body,
          task_id: taskId,
        });
        this.sendJson(res, 201, lease);
        return;
      }

      if (method === "POST" && action === "revoke-lease") {
        const body = await this.readJsonBody<{
          lease_id: string;
          reason: string;
          requeueTask?: boolean;
        }>(req);
        if (!body.lease_id || !body.reason) {
          throw new BadRequestHttpError("lease_id and reason are required");
        }
        const lease = await this.coreApi.revokeTaskLease(projectId, auth, {
          ...body,
          task_id: taskId,
        });
        this.sendJson(res, 200, lease);
        return;
      }

      if (method === "POST" && action === "build-candidate") {
        const body = await this.readJsonBody<{
          lease_id: string;
          lease_epoch: number;
          staging_ref: string;
          agent_commit_hash: string;
          repo_path?: string;
          candidate_input?: GitTreeImportCandidateInput;
        }>(req);
        if (
          !body.lease_id ||
          typeof body.lease_epoch !== "number" ||
          !body.staging_ref ||
          !body.agent_commit_hash
        ) {
          throw new BadRequestHttpError(
            "lease_id, lease_epoch, staging_ref, and agent_commit_hash are required"
          );
        }
        const built = await this.coreApi.buildMergeCandidateFromGit(projectId, auth, {
          ...body,
          task_id: taskId,
          snapshot_store: this.snapshotStore,
        });
        this.sendJson(res, built.ok ? 200 : 409, built);
        return;
      }

      if (method === "POST" && action === "rebuild-candidate") {
        const body = await this.readJsonBody<{
          repo_path?: string;
          import_id?: string;
        }>(req);
        const rebuilt = await this.coreApi.rebuildMergeCandidateAfterCasConflict(projectId, auth, {
          ...body,
          task_id: taskId,
          snapshot_store: this.snapshotStore,
        });
        this.sendJson(res, rebuilt.ok ? 200 : 409, rebuilt);
        return;
      }

      if (method === "POST" && action === "verify") {
        if (!this.defaultVerifier) {
          throw new BadRequestHttpError(
            "CoreApiHttpServer was not initialized with defaultVerifier for HTTP /verify route"
          );
        }
        const body = await this.readJsonBody<{
          merge_candidate_id: string;
          trusted_acceptance_dir: string;
          expected_trusted_policy_sha256?: string;
          repo_path?: string;
          base_baseline_dir?: string;
          deps_cache_dir?: string;
          docker_image?: string;
          execution_mode?: "auto" | "docker" | "sandbox" | "subprocess";
          require_docker?: boolean;
          require_kernel_isolation?: boolean;
          network_disabled?: boolean;
          step_timeout_ms?: number;
          max_infra_retries?: number;
          tier1_command: TierCommandSpec;
          tier2_command?: TierCommandSpec;
          tier3_command?: TierCommandSpec;
          tier3_test_files?: readonly string[];
          extra_env?: Readonly<Record<string, string>>;
        }>(req);
        if (!body.merge_candidate_id || !body.trusted_acceptance_dir || !body.tier1_command) {
          throw new BadRequestHttpError(
            "merge_candidate_id, trusted_acceptance_dir, and tier1_command are required"
          );
        }

        // Authenticate caller first so forged tokens never probe HTTP /verify policy rules
        await this.coreApi.authorizeAction(auth, projectId, ["DEVELOPER", "ORG_ADMIN"]);

        const policyViolations: string[] = [];
        if (body.execution_mode === "subprocess" || body.execution_mode === "sandbox") {
          policyViolations.push(
            `execution_mode '${body.execution_mode}' is restricted; HTTP /verify requires 'auto' or 'docker'`
          );
        }
        if (body.require_docker === false) {
          policyViolations.push("require_docker=false is forbidden on HTTP /verify");
        }
        if (body.network_disabled === false) {
          policyViolations.push("network_disabled=false is forbidden on HTTP /verify");
        }
        if (
          body.docker_image !== undefined &&
          !this.verifyPolicy.allowedDockerImages.includes(body.docker_image)
        ) {
          policyViolations.push(
            `docker_image '${body.docker_image}' is not in HTTP /verify allowlist`
          );
        }
        if (body.extra_env !== undefined) {
          if (!body.extra_env || typeof body.extra_env !== "object" || Array.isArray(body.extra_env)) {
            policyViolations.push("extra_env must be a plain key/value object");
          } else {
            for (const envKey of Object.keys(body.extra_env)) {
              if (!this.verifyPolicy.allowedEnvKeys.includes(envKey)) {
                policyViolations.push(
                  `extra_env key '${envKey}' is not in HTTP /verify allowlist`
                );
              }
            }
          }
        }
        const commandsToValidate: Array<[string, TierCommandSpec | undefined]> = [
          ["tier1_command", body.tier1_command],
          ["tier2_command", body.tier2_command],
          ["tier3_command", body.tier3_command],
        ];
        for (const [label, cmdSpec] of commandsToValidate) {
          if (!cmdSpec) {
            continue;
          }
          const cmdBin = typeof cmdSpec.command === "string" ? cmdSpec.command.trim() : "";
          if (!cmdBin || !this.verifyPolicy.allowedCommandBinaries.includes(cmdBin)) {
            policyViolations.push(
              `${label}.command '${cmdBin}' is not in HTTP /verify command allowlist`
            );
          }
        }

        if (policyViolations.length > 0) {
          let adminOverrideAuthorized = false;
          if (this.verifyPolicy.allowAdminVerifyOverrides) {
            try {
              await this.coreApi.authorizeAction(auth, projectId, ["ORG_ADMIN"]);
              adminOverrideAuthorized = true;
            } catch {
              adminOverrideAuthorized = false;
            }
          }
          if (!adminOverrideAuthorized) {
            throw new PostgresRlsError(
              "42501",
              `HTTP /verify policy violation: ${policyViolations.join("; ")}`
            );
          }
        }

        const verified = await this.coreApi.verifyMergeCandidate(projectId, auth, {
          ...body,
          task_id: taskId,
          verifier: this.defaultVerifier,
        });
        this.sendJson(res, 200, verified);
        return;
      }

      if (method === "POST" && action === "review") {
        if (!this.defaultAgentGateway) {
          throw new BadRequestHttpError(
            "CoreApiHttpServer was not initialized with defaultAgentGateway for HTTP /review route"
          );
        }
        const body = await this.readJsonBody<{
          merge_candidate_id: string;
          verification_run_id: string;
          reviewer_principal_id: string;
          reviewer_session_id?: string;
          reviewer_credential_id?: string;
          reviewer_agent_profile_id: string;
          reviewer_provider: string;
          reviewer_model: string;
          developer_principal_id: string;
          developer_session_id: string;
          developer_credential_id: string;
          developer_agent_profile_id: string;
          writer_provider: string;
          writer_model: string;
          repo_path?: string;
          git_dir?: string;
          tier3_test_files?: readonly string[];
          probe_read_only_enforcement?: boolean;
          approval_request_ttl_ms?: number;
        }>(req);
        // Keep the existing not-found response for requests without a run to review.
        if (!body?.verification_run_id) throw new PostgresRlsError("23503", "Verification run not found");
        if (url.searchParams.size) throw new BadRequestHttpError("Review does not accept query parameters");
        validateReviewInput(body, "http");
        const reviewed = await this.coreApi.runIndependentReview(projectId, auth, {
          ...body,
          task_id: taskId,
          agent_gateway: this.defaultAgentGateway,
          snapshot_store: this.snapshotStore,
        });
        this.sendJson(res, 200, reviewed);
        return;
      }

      if (method === "GET" && action === "approval-center") {
        const bundle = await this.coreApi.getApprovalCenterBundle(projectId, auth, {
          task_id: taskId,
          repo_path: approvalCenterQuery(url.searchParams),
        });
        this.sendJson(res, 200, bundle);
        return;
      }

      if (method === "POST" && action === "approvals") {
        const body = await this.readJsonBody<{
          merge_candidate_id: string;
          approval_request_id?: string;
          agent_commit_hash: string;
          base_main_commit_hash: string;
          verified_tree_hash: string;
          merge_candidate_hash: string;
          verification_run_id: string;
          review_artifact_id: string;
          decision: "APPROVED" | "REJECTED" | "REQUEST_CHANGES";
          feedback?: string;
          ttl_ms?: number;
          repo_path?: string;
          git_dir?: string;
          current_main_commit_hash?: string;
        }>(req);
        const decision = await this.coreApi.submitHumanApproval(projectId, auth, {
          ...body,
          task_id: taskId,
        });
        this.sendJson(res, 201, decision);
        return;
      }

      if (method === "POST" && action === "cas-merge") {
        const body = await this.readJsonBody<{
          merge_candidate_id: string;
          approval_id: string;
          repo_path?: string;
          git_dir?: string;
          require_real_git?: boolean;
          simulateCrashAfterGitUpdateRef?: boolean;
        }>(req);
        if (!body.merge_candidate_id || !body.approval_id) {
          throw new BadRequestHttpError("merge_candidate_id and approval_id are required");
        }
        if (body.simulateCrashAfterGitUpdateRef !== undefined && !this.enableTestFaultInjection) {
          throw new PostgresRlsError(
            "42501",
            "simulateCrashAfterGitUpdateRef is disabled unless CoreApiHttpServer enableTestFaultInjection is enabled"
          );
        }
        const mergeResult = await this.coreApi.executeCasMerge(projectId, auth, {
          ...body,
          task_id: taskId,
          snapshot_store: this.snapshotStore ?? undefined,
        });
        const statusCode =
          mergeResult.status === "MERGED_BY_CAS" ||
          mergeResult.status === "RECONCILED_ALREADY_MERGED"
            ? 200
            : 409;
        this.sendJson(res, statusCode, mergeResult);
        return;
      }

      if (method === "GET" && action === "lineage") {
        const repoPath = url.searchParams.get("repo_path") ?? undefined;
        const gitDir = url.searchParams.get("git_dir") ?? undefined;
        const lineage = await this.coreApi.getCandidateBoundLineage(projectId, auth, {
          task_id: taskId,
          repo_path: repoPath,
          git_dir: gitDir,
        });
        this.sendJson(res, 200, lineage);
        return;
      }

      if (method === "GET" && action === "metrics") {
        const metrics = await this.coreApi.listResourceUsageMetrics(projectId, auth, taskId);
        this.sendJson(res, 200, { metrics });
        return;
      }

      if (method === "POST" && action === "metrics") {
        const body = await this.readJsonBody<Omit<RecordResourceUsageMetricInput, "project_id">>(
          req
        );
        const metric = await this.coreApi.recordResourceUsageMetric(projectId, auth, {
          ...body,
          task_id: taskId,
        });
        this.sendJson(res, 201, metric);
        return;
      }

      this.sendJson(res, 404, {
        error_code: "ERR_NOT_FOUND",
        reason: `Unknown route ${method} ${pathname}`,
      });
    } catch (err: unknown) {
      this.sendError(res, err);
    }
  }
}

export class HttpCoreApiError extends Error {
  public readonly statusCode: number;
  public readonly body: Record<string, unknown>;

  constructor(statusCode: number, body: Record<string, unknown>, message: string) {
    super(message);
    this.name = "HttpCoreApiError";
    this.statusCode = statusCode;
    this.body = body;
  }
}

/**
 * Lightweight typed HTTP client for `CoreApiHttpServer` (`M5`).
 */
export class HttpCoreApiClient {
  private readonly baseUrl: string;

  private readonly telemetry: FactoryTelemetry;

  constructor(baseUrl: string, telemetry = new FactoryTelemetry({ serviceName: "core-api-client" })) {
    this.telemetry = telemetry;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  public async submitCodeImport(projectId: string, auth: CoreApiAuthContext,
    input: Parameters<CoreApiService["submitCodeImport"]>[2]) {
    rejectRepositoryHints(input);
    return (await this.requestJson<Awaited<ReturnType<CoreApiService["submitCodeImport"]>>>("POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(input.task_id)}/imports`, auth,
      { lease_id: input.lease_id, lease_epoch: input.lease_epoch, submission: input.submission })).data;
  }

  public async getBudgetSnapshot(projectId: string, auth: CoreApiAuthContext) {
    return (await this.requestJson<Awaited<ReturnType<CoreApiService["getBudgetSnapshot"]>>>("GET", `/api/v1/projects/${encodeURIComponent(projectId)}/budget`, auth)).data;
  }

  public async scheduleReadyTasks(projectId: string, auth: CoreApiAuthContext,
    input: Parameters<CoreApiService["scheduleReadyTasks"]>[2]) {
    return (await this.requestJson<Awaited<ReturnType<CoreApiService["scheduleReadyTasks"]>>>("POST", `/api/v1/projects/${encodeURIComponent(projectId)}/scheduler/dispatch`, auth, input)).data;
  }

  public async updateProjectBudget(projectId: string, auth: CoreApiAuthContext,
    input: Parameters<CoreApiService["updateProjectBudget"]>[2]) {
    return (await this.requestJson<Awaited<ReturnType<CoreApiService["updateProjectBudget"]>>>("POST", `/api/v1/projects/${encodeURIComponent(projectId)}/budget`, auth, input)).data;
  }

  public async resumeBudget(projectId: string, auth: CoreApiAuthContext,
    input: Parameters<CoreApiService["resumeBudget"]>[2]) {
    return (await this.requestJson<Awaited<ReturnType<CoreApiService["resumeBudget"]>>>("POST", `/api/v1/projects/${encodeURIComponent(projectId)}/budget/resume`, auth, input)).data;
  }

  public async enqueueMerge(projectId: string, auth: CoreApiAuthContext,
    input: Parameters<CoreApiService["enqueueMerge"]>[2]) {
    return (await this.requestJson<Awaited<ReturnType<CoreApiService["enqueueMerge"]>>>("POST", `/api/v1/projects/${encodeURIComponent(projectId)}/merge-queue`, auth, input)).data;
  }

  public async drainMergeQueue(projectId: string, auth: CoreApiAuthContext) {
    return (await this.requestJson<{ entry: Awaited<ReturnType<CoreApiService["drainMergeQueue"]>> }>("POST", `/api/v1/projects/${encodeURIComponent(projectId)}/merge-queue/drain`, auth)).data.entry;
  }

  private async requestJson<T>(
    method: string,
    path: string,
    auth: CoreApiAuthContext,
    body?: unknown,
    acceptedStatuses: readonly number[] = [200, 201]
  ): Promise<{ status: number; data: T }> {
    return this.telemetry.withSpan("http.client.request", { kind: "CLIENT", attributes: { "http.request.method": method } }, async (span) => {
      const resp = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.telemetry.injectHttpTraceHeaders({
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          [CORE_API_AUTH_HEADER]: encodeCoreApiAuthHeader(auth),
        }),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      span.setAttribute("http.response.status_code", resp.status);
      const parsed = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!acceptedStatuses.includes(resp.status)) {
        throw new HttpCoreApiError(
          resp.status,
          parsed,
          `CoreApi HTTP ${resp.status} on ${method} ${path}: ${String(
            parsed.reason ?? JSON.stringify(parsed)
          )}`
        );
      }
      return { status: resp.status, data: parsed as T };
    });
  }

  public async createTask(
    projectId: string,
    auth: CoreApiAuthContext,
    input: {
      title: string;
      task_contract: TaskContractSpec;
      base_main_commit_hash?: string;
      max_rework_cycles?: number;
      depends_on_task_ids?: readonly string[];
    }
  ): Promise<TaskRecord> {
    const res = await this.requestJson<TaskRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async getTask(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string
  ): Promise<TaskRecord> {
    const res = await this.requestJson<TaskRecord>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async dispatchTaskLease(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: { worker_id: string; heartbeat_interval_ms?: number; lease_ttl_ms?: number }
  ): Promise<TaskLeaseRecord> {
    const res = await this.requestJson<TaskLeaseRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/dispatch`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async buildCandidate(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: {
      lease_id: string;
      lease_epoch: number;
      staging_ref: string;
      agent_commit_hash: string;
      repo_path?: string;
    }
  ): Promise<
    | {
        ok: true;
        verifiedImport: VerifiedCodeImportRecord;
        mergeCandidate: MergeCandidateRecord;
      }
    | {
        ok: false;
        reason: "MERGE_CONFLICT";
        conflictedFiles: readonly string[];
        conflictSummary: string;
      }
  > {
    const res = await this.requestJson<{
      ok: boolean;
      verifiedImport?: VerifiedCodeImportRecord;
      mergeCandidate?: MergeCandidateRecord;
      reason?: "MERGE_CONFLICT";
      conflictedFiles?: readonly string[];
      conflictSummary?: string;
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/build-candidate`,
      auth,
      input,
      [200, 409]
    );
    return res.data as
      | {
          ok: true;
          verifiedImport: VerifiedCodeImportRecord;
          mergeCandidate: MergeCandidateRecord;
        }
        | {
          ok: false;
          reason: "MERGE_CONFLICT";
          conflictedFiles: readonly string[];
          conflictSummary: string;
        };
  }

  public async rebuildCandidate(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: {
      repo_path?: string;
      import_id?: string;
    } = {}
  ): Promise<
    | {
        ok: true;
        verifiedImport: VerifiedCodeImportRecord;
        mergeCandidate: MergeCandidateRecord;
      }
    | {
        ok: false;
        reason: "MERGE_CONFLICT";
        verifiedImport: VerifiedCodeImportRecord;
        taskStatus: TaskStatus;
        conflictedFiles: readonly string[];
        conflictSummary: string;
      }
  > {
    const res = await this.requestJson<Record<string, unknown>>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/rebuild-candidate`,
      auth,
      input,
      [200, 409]
    );
    return res.data as
      | {
          ok: true;
          verifiedImport: VerifiedCodeImportRecord;
          mergeCandidate: MergeCandidateRecord;
        }
      | {
          ok: false;
          reason: "MERGE_CONFLICT";
          verifiedImport: VerifiedCodeImportRecord;
          taskStatus: TaskStatus;
          conflictedFiles: readonly string[];
          conflictSummary: string;
        };
  }

  public async verifyCandidate(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: {
      merge_candidate_id: string;
      trusted_acceptance_dir: string;
      expected_trusted_policy_sha256?: string;
      repo_path?: string;
      base_baseline_dir?: string;
      deps_cache_dir?: string;
      docker_image?: string;
      execution_mode?: "auto" | "docker" | "sandbox" | "subprocess";
      require_docker?: boolean;
      require_kernel_isolation?: boolean;
      network_disabled?: boolean;
      step_timeout_ms?: number;
      max_infra_retries?: number;
      tier1_command: TierCommandSpec;
      tier2_command?: TierCommandSpec;
      tier3_command?: TierCommandSpec;
      tier3_test_files?: readonly string[];
      extra_env?: Readonly<Record<string, string>>;
    }
  ): Promise<{
    finalRun: VerificationRunRecord;
    allRuns: readonly VerificationRunRecord[];
    retryResult: RetryableVerificationResult;
    taskStatus: TaskStatus;
  }> {
    const res = await this.requestJson<{
      finalRun: VerificationRunRecord;
      allRuns: readonly VerificationRunRecord[];
      retryResult: RetryableVerificationResult;
      taskStatus: TaskStatus;
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/verify`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async runIndependentReview(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: {
      merge_candidate_id: string;
      verification_run_id: string;
      reviewer_principal_id: string;
      reviewer_session_id?: string;
      reviewer_credential_id?: string;
      reviewer_agent_profile_id: string;
      reviewer_provider: string;
      reviewer_model: string;
      developer_principal_id: string;
      developer_session_id: string;
      developer_credential_id: string;
      developer_agent_profile_id: string;
      writer_provider: string;
      writer_model: string;
      repo_path?: string;
      git_dir?: string;
      tier3_test_files?: readonly string[];
      probe_read_only_enforcement?: boolean;
      approval_request_ttl_ms?: number;
    }
  ): Promise<{
    reviewSession: ReviewSessionRecord;
    reviewArtifact: ReviewArtifactRecord;
    approvalRequest: ApprovalRequestRecord | null;
    executionResult: IndependentReviewExecutionResult;
    taskStatus: TaskStatus;
    issuedCredential: IssuedReviewerSessionCredential;
  }> {
    const res = await this.requestJson<{
      reviewSession: ReviewSessionRecord;
      reviewArtifact: ReviewArtifactRecord;
      approvalRequest: ApprovalRequestRecord | null;
      executionResult: IndependentReviewExecutionResult;
      taskStatus: TaskStatus;
      issuedCredential: IssuedReviewerSessionCredential;
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/review`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async getApprovalCenterBundle(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    query?: { repo_path?: string; git_dir?: string }
  ): Promise<ApprovalCenterBundle> {
    const qs = new URLSearchParams();
    if (query?.repo_path !== undefined) qs.set("repo_path", query.repo_path);
    if (query?.git_dir !== undefined) qs.set("git_dir", query.git_dir);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestJson<ApprovalCenterBundle>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/approval-center${suffix}`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async submitApproval(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: {
      merge_candidate_id: string;
      approval_request_id?: string;
      agent_commit_hash: string;
      base_main_commit_hash: string;
      verified_tree_hash: string;
      merge_candidate_hash: string;
      verification_run_id: string;
      review_artifact_id: string;
      decision: "APPROVED" | "REJECTED" | "REQUEST_CHANGES";
      feedback?: string;
      ttl_ms?: number;
      repo_path?: string;
      git_dir?: string;
      current_main_commit_hash?: string;
    }
  ): Promise<ApprovalDecisionRecord> {
    const res = await this.requestJson<ApprovalDecisionRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/approvals`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async executeCasMerge(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    input: {
      merge_candidate_id: string;
      approval_id: string;
      repo_path?: string;
      git_dir?: string;
      require_real_git?: boolean;
      simulateCrashAfterGitUpdateRef?: boolean;
    }
  ): Promise<CasMergeResult> {
    const res = await this.requestJson<CasMergeResult>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/cas-merge`,
      auth,
      input,
      [200, 409]
    );
    return res.data;
  }

  public async getCandidateLineage(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string,
    query?: { repo_path?: string; git_dir?: string }
  ): Promise<CandidateBoundLineage> {
    const qs = new URLSearchParams();
    if (query?.repo_path) qs.set("repo_path", query.repo_path);
    if (query?.git_dir) qs.set("git_dir", query.git_dir);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestJson<CandidateBoundLineage>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/lineage${suffix}`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async listMetrics(
    projectId: string,
    auth: CoreApiAuthContext,
    taskId: string
  ): Promise<ResourceUsageMetricRecord[]> {
    const res = await this.requestJson<{ metrics: ResourceUsageMetricRecord[] }>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/metrics`,
      auth,
      undefined,
      [200]
    );
    return res.data.metrics;
  }

  public async runOrphanedPushReconciler(
    projectId: string,
    auth: CoreApiAuthContext
  ): Promise<
    Array<{
      lease_id: string;
      task_id: string;
      outcome: "RECOVERED_ORPHANED_PUSH" | "EXPIRED_AND_REQUEUED";
      import_id?: string;
    }>
  > {
    const res = await this.requestJson<{
      recovered: Array<{
        lease_id: string;
        task_id: string;
        outcome: "RECOVERED_ORPHANED_PUSH" | "EXPIRED_AND_REQUEUED";
        import_id?: string;
      }>;
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/reconciler/orphaned-pushes`,
      auth,
      {},
      [200]
    );
    return res.data.recovered;
  }

  // Milestone M6A: Cost Sessions & Product Pipeline Stages 1–4
  public async createCostSession(
    projectId: string,
    auth: CoreApiAuthContext,
    input: {
      readonly cost_session_id?: string;
      readonly pipeline_session_id?: string | null;
      readonly task_id?: string | null;
      readonly max_tokens_per_request: number;
      readonly max_cost_micro_usd_per_request: number;
      readonly session_token_budget: number;
      readonly session_cost_budget_micro_usd: number;
    }
  ): Promise<CostSessionRecord> {
    const res = await this.requestJson<CostSessionRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/cost-sessions`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async getCostSession(
    projectId: string,
    auth: CoreApiAuthContext,
    costSessionId: string
  ): Promise<{
    readonly session: CostSessionRecord;
    readonly ledgers: readonly ModelCallLedgerRecord[];
  }> {
    const res = await this.requestJson<{
      readonly session: CostSessionRecord;
      readonly ledgers: readonly ModelCallLedgerRecord[];
    }>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/cost-sessions/${encodeURIComponent(
        costSessionId
      )}`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async createPipelineSession(
    projectId: string,
    auth: CoreApiAuthContext,
    input: {
      readonly pipeline_session_id?: string;
      readonly cost_session_id?: string | null;
      readonly cost_budget?: {
        readonly cost_session_id?: string;
        readonly max_tokens_per_request: number;
        readonly max_cost_micro_usd_per_request: number;
        readonly session_token_budget: number;
        readonly session_cost_budget_micro_usd: number;
      };
      readonly title: string;
      readonly raw_idea_text: string;
    }
  ): Promise<{
    readonly session: ProductPipelineSessionRecord;
    readonly costSession: CostSessionRecord | null;
  }> {
    const res = await this.requestJson<{
      readonly session: ProductPipelineSessionRecord;
      readonly costSession: CostSessionRecord | null;
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async listPipelineSessions(
    projectId: string,
    auth: CoreApiAuthContext
  ): Promise<ProductPipelineSessionRecord[]> {
    const res = await this.requestJson<{ sessions: ProductPipelineSessionRecord[] }>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions`,
      auth,
      undefined,
      [200]
    );
    return res.data.sessions;
  }

  public async getPipelineBundle(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string
  ): Promise<ProductPipelineBundle> {
    const res = await this.requestJson<ProductPipelineBundle>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async runPipelineStage1Extract(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly cost_session_id?: string;
      readonly prompt_version?: string;
      readonly max_tokens?: number;
      readonly temperature?: number;
      readonly model_config?: ModelProviderConfig;
    } = {}
  ): Promise<Stage1ExtractOutcome> {
    const res = await this.requestJson<Stage1ExtractOutcome>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/stage1/extract`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async resolvePipelineStage1Item(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    itemId: string,
    input: {
      readonly decision: "CONFIRM" | "REJECT";
      readonly resolution_note?: string | null;
    }
  ): Promise<Stage1DiscoveryItemRecord> {
    const res = await this.requestJson<Stage1DiscoveryItemRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/stage1/items/${encodeURIComponent(itemId)}/resolve`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async runPipelineStage2Requirements(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly cost_session_id?: string;
      readonly prompt_version?: string;
      readonly max_tokens?: number;
      readonly temperature?: number;
      readonly model_config?: ModelProviderConfig;
    } = {}
  ): Promise<StageExecutionOutcome<Record<string, unknown>>> {
    const res = await this.requestJson<StageExecutionOutcome<Record<string, unknown>>>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/stage2/requirements`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async runPipelineStage3Architecture(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly cost_session_id?: string;
      readonly stage2_artifact_id?: string;
      readonly prompt_version?: string;
      readonly max_tokens?: number;
      readonly temperature?: number;
      readonly model_config?: ModelProviderConfig;
    } = {}
  ): Promise<StageExecutionOutcome<Record<string, unknown>>> {
    const res = await this.requestJson<StageExecutionOutcome<Record<string, unknown>>>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/stage3/architecture`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async runPipelineStage4ConsistencyCheck(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly stage1_artifact_id?: string;
      readonly stage2_artifact_id?: string;
      readonly stage3_artifact_id?: string;
      readonly checked_at?: string;
    } = {}
  ): Promise<{
    readonly session: ProductPipelineSessionRecord;
    readonly report: Stage4ConsistencyReport;
    readonly artifact: StageArtifactRecord;
  }> {
    const res = await this.requestJson<{
      readonly session: ProductPipelineSessionRecord;
      readonly report: Stage4ConsistencyReport;
      readonly artifact: StageArtifactRecord;
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/stage4/consistency-check`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async submitPipelineApprovalGate(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly gate_stage: StageApprovalGateStage;
      readonly target_artifact_id?: string;
      readonly target_artifact_sha256?: string;
      readonly decision: "APPROVED" | "REJECTED" | "REQUEST_CHANGES";
      readonly rationale?: string | null;
    }
  ): Promise<StageApprovalGateRecord> {
    const res = await this.requestJson<StageApprovalGateRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/approval-gates`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async freezePipelineBaseline(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly stage1_artifact_id?: string;
      readonly stage1_artifact_sha256?: string;
      readonly stage2_artifact_id?: string;
      readonly stage2_artifact_sha256?: string;
      readonly stage3_artifact_id?: string;
      readonly stage3_artifact_sha256?: string;
      readonly validation_report_artifact_id?: string;
      readonly validation_report_sha256?: string;
      readonly approval_gate_id?: string;
    } = {}
  ): Promise<BaselineSpecFreezeRecord> {
    const res = await this.requestJson<BaselineSpecFreezeRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/freeze`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  // Milestone M6B: Agent Profiles (Stage 6) & Stages 5–9 Lifecycle
  public async upsertAgentOrganizationProfile(
    projectId: string,
    auth: CoreApiAuthContext,
    input: {
      readonly profile_id?: string;
      readonly profile_key: string;
      readonly role: AgentOrgRole;
      readonly principal_id: string;
      readonly provider: string;
      readonly model: string;
      readonly execution_target_type: ExecutionTargetType;
      readonly trust_tier: TargetTrustTier;
      readonly target_locator?: string | null;
      readonly capabilities_json?: Readonly<Record<string, unknown>>;
      readonly is_active?: boolean;
    }
  ): Promise<AgentOrganizationProfileRecord> {
    const res = await this.requestJson<AgentOrganizationProfileRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/agent-profiles`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async listAgentOrganizationProfiles(
    projectId: string,
    auth: CoreApiAuthContext,
    filter?: {
      readonly role?: AgentOrgRole;
      readonly active_only?: boolean;
    }
  ): Promise<AgentOrganizationProfileRecord[]> {
    const qs = new URLSearchParams();
    if (filter?.role) qs.set("role", filter.role);
    if (filter?.active_only) qs.set("active_only", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.requestJson<{ profiles: AgentOrganizationProfileRecord[] }>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/agent-profiles${suffix}`,
      auth,
      undefined,
      [200]
    );
    return res.data.profiles;
  }

  public async validateStage6ReviewerPair(
    projectId: string,
    auth: CoreApiAuthContext,
    input: {
      readonly developer_profile_id: string;
      readonly reviewer_profile_id: string;
    }
  ): Promise<Stage6ReviewerPairOutcome> {
    const res = await this.requestJson<Stage6ReviewerPairOutcome>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/agent-profiles/validate-pair`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async bootstrapPipelineProject(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly repo_path?: string;
      readonly trusted_acceptance_dir?: string;
      readonly extra_protected_paths?: readonly string[];
      readonly scaffold_files?: Readonly<Record<string, string>>;
      readonly acceptance_specs?: Readonly<Record<string, Stage5AcceptanceSpecOverride>>;
    } = {}
  ): Promise<Stage5BootstrapOutcome> {
    const res = await this.requestJson<Stage5BootstrapOutcome>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/bootstrap`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async runPipelineStage7Plan(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly cost_session_id?: string;
      readonly prompt_version?: string;
      readonly max_tokens?: number;
      readonly temperature?: number;
      readonly max_rework_cycles?: number;
      readonly model_config?: ModelProviderConfig;
    } = {}
  ): Promise<Stage7PlanExecutionOutcome> {
    const res = await this.requestJson<Stage7PlanExecutionOutcome>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/stage7/plan`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async getPipelineM6BBundle(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string
  ): Promise<M6BStages5To9Bundle> {
    const res = await this.requestJson<M6BStages5To9Bundle>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/m6b-bundle`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async submitPipelineChangeRequest(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly cr_id?: string;
      readonly cr_key: string;
      readonly title: string;
      readonly rationale: string;
      readonly impacted_requirement_ids: readonly string[];
      readonly impacted_component_ids?: readonly string[];
      readonly proposed_tasks: readonly ChangeRequestProposedTaskSpec[];
    }
  ): Promise<ChangeRequestRecord> {
    const res = await this.requestJson<ChangeRequestRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/change-requests`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async listPipelineChangeRequests(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string
  ): Promise<ChangeRequestRecord[]> {
    const res = await this.requestJson<{ change_requests: ChangeRequestRecord[] }>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/change-requests`,
      auth,
      undefined,
      [200]
    );
    return res.data.change_requests;
  }

  public async decidePipelineChangeRequest(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    crId: string,
    input: {
      readonly decision: "APPROVED" | "REJECTED";
      readonly decision_rationale?: string | null;
    }
  ): Promise<ChangeRequestRecord> {
    const res = await this.requestJson<ChangeRequestRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/change-requests/${encodeURIComponent(crId)}/decide`,
      auth,
      input,
      [200]
    );
    return res.data;
  }

  public async applyPipelineChangeRequest(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    crId: string
  ): Promise<{
    readonly changeRequest: ChangeRequestRecord;
    readonly tasks: readonly TaskRecord[];
    readonly taskLinks: readonly TaskPlanLinkRecord[];
  }> {
    const res = await this.requestJson<{
      readonly changeRequest: ChangeRequestRecord;
      readonly tasks: readonly TaskRecord[];
      readonly taskLinks: readonly TaskPlanLinkRecord[];
    }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/change-requests/${encodeURIComponent(crId)}/apply`,
      auth,
      {},
      [200]
    );
    return res.data;
  }

  public async getPipelineTraceabilityMatrix(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string
  ): Promise<BidirectionalTraceabilityMatrix> {
    const res = await this.requestJson<BidirectionalTraceabilityMatrix>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/traceability`,
      auth,
      undefined,
      [200]
    );
    return res.data;
  }

  public async issuePipelineReleasePackage(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string,
    input: {
      readonly notes?: string;
    } = {}
  ): Promise<ReleaseAcceptancePackageRecord> {
    const res = await this.requestJson<ReleaseAcceptancePackageRecord>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/release-package`,
      auth,
      input,
      [201]
    );
    return res.data;
  }

  public async listPipelineReleasePackages(
    projectId: string,
    auth: CoreApiAuthContext,
    pipelineSessionId: string
  ): Promise<ReleaseAcceptancePackageRecord[]> {
    const res = await this.requestJson<{ release_packages: ReleaseAcceptancePackageRecord[] }>(
      "GET",
      `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline-sessions/${encodeURIComponent(
        pipelineSessionId
      )}/release-package`,
      auth,
      undefined,
      [200]
    );
    return res.data.release_packages;
  }
}
