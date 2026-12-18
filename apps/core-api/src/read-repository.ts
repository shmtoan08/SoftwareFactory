import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { PostgresRlsError } from "@software-factory/database";
import { codeImportGitEnvironment, gitDirectoryAt, isSafeRelativePosixPath } from "@software-factory/task-contract";

function deny(): never {
  throw new PostgresRlsError("42501", "Review requires the registered project repository");
}

// M5 sends repo_path as an assertion. Never normalize or probe that value.
export function approvalCenterQuery(query: URLSearchParams, web = false): string | undefined {
  for (const [key, value] of query) {
    if (query.getAll(key).length !== 1) deny();
    if (key === "repo_path") continue;
    if (web && key === "format" && ["html", "md", "json"].includes(value)) continue;
    deny();
  }
  return query.get("repo_path") ?? undefined;
}

const requiredStrings = [
  "merge_candidate_id", "verification_run_id", "reviewer_principal_id", "reviewer_agent_profile_id",
  "reviewer_provider", "reviewer_model", "developer_principal_id", "developer_session_id",
  "developer_credential_id", "developer_agent_profile_id", "writer_provider", "writer_model",
] as const;
const optionalStrings = ["reviewer_session_id", "reviewer_credential_id", "repo_path"] as const;
const reviewFields = new Set<string>([
  ...requiredStrings, ...optionalStrings, "tier3_test_files", "probe_read_only_enforcement", "approval_request_ttl_ms",
]);
const serviceFields = new Set([
  ...reviewFields, "task_id", "agent_gateway", "reviewer_service", "snapshot_store", "sandbox_backend",
  "evaluator", "requested_role", "extra_forbidden_context", "git_dir",
]);

// Keep in-process dependencies off the wire. Do not spread arbitrary extensions
// into the reviewer, even for direct calls from a trusted host.
export function validateReviewInput(input: Record<string, unknown>, source: "http" | "service"): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) deny();
  const allowed = source === "http" ? reviewFields : serviceFields;
  if (Object.keys(input).some(key => !allowed.has(key)) ||
      requiredStrings.some(key => typeof input[key] !== "string") ||
      optionalStrings.some(key => input[key] !== undefined && typeof input[key] !== "string") ||
      (input.probe_read_only_enforcement !== undefined && typeof input.probe_read_only_enforcement !== "boolean") ||
      (input.approval_request_ttl_ms !== undefined && !Number.isSafeInteger(input.approval_request_ttl_ms))) deny();
  const files = input.tier3_test_files;
  if (files !== undefined && (!Array.isArray(files) ||
      files.some(path => typeof path !== "string" || !isSafeRelativePosixPath(path)))) deny();
}

export function reviewRepository(
  registered: string,
  input: { repo_path?: string; git_dir?: string }
) {
  if (input.git_dir !== undefined || (input.repo_path !== undefined && input.repo_path !== registered) ||
      typeof registered !== "string" || !registered.trim() || resolve(registered) !== registered) deny();

  try {
    if (realpathSync(registered) !== registered) deny();
    const gitDir = gitDirectoryAt(registered);
    const stat = (name: string) => lstatSync(join(gitDir, name), { throwIfNoEntry: false });
    // No parent discovery, linked worktrees, symlinked stores or alternate object databases.
    if ((gitDir === registered && stat(".git")) || !stat("HEAD")?.isFile() ||
        !stat("refs")?.isDirectory() || !stat("objects")?.isDirectory() ||
        stat("commondir") || stat("objects/info/alternates")) deny();

    return { repoPath: registered, gitDir };
  } catch {
    deny();
  }
}

// Resolve the actual commits before opening a session that could run a review.
export function readReviewHead(
  { repoPath, gitDir }: ReturnType<typeof reviewRepository>,
  candidate: { base_main_commit_hash: string; merge_candidate_hash: string } | null
) {
  try {
    const commits = candidate ? [candidate.base_main_commit_hash, candidate.merge_candidate_hash] : [];
    if (commits.some(hash => !/^[a-f0-9]{40}$/.test(hash))) deny();
    const [liveMainCommitHash, ...resolved] = execFileSync("git", [
      "rev-parse", "--revs-only", "--end-of-options", "refs/heads/main^{commit}",
      ...commits.map(hash => hash + "^{commit}"),
    ], {
      cwd: repoPath, env: { ...codeImportGitEnvironment(), GIT_DIR: gitDir, GIT_NO_LAZY_FETCH: "1" },
      encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    }).trim().split("\n");
    if (!liveMainCommitHash || !/^[a-f0-9]{40}$/.test(liveMainCommitHash) ||
        resolved.length !== commits.length || commits.some((hash, i) => hash !== resolved[i])) deny();
    return liveMainCommitHash;
  } catch {
    // Neither filesystem errors nor Git diagnostics belong in HTTP responses.
    deny();
  }
}
