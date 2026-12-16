import { PostgresRlsError } from "@software-factory/database";
import { gitDirectoryAt, registeredWritePath } from "@software-factory/task-contract";

export function rejectRepositoryHints(input: unknown): void {
  if (input && typeof input === "object" && ("repo_path" in input || "git_dir" in input)) {
    throw new PostgresRlsError("42501", "This operation does not accept repository paths");
  }
}

export function candidateRepository(registered: string | undefined, input: { repo_path?: string }) {
  const repoPath = registeredWritePath(registered, input);
  if (!repoPath) {
    throw new PostgresRlsError("42501", "Candidate build requires the registered project repository");
  }
  return { repoPath, gitDir: gitDirectoryAt(repoPath) };
}
