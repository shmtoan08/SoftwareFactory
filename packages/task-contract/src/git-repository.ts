import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";

/** Compare legacy hints verbatim, before resolving only the registered path. */
export function registeredWritePath(
  registered: string | undefined,
  input: { readonly repo_path?: string; readonly git_dir?: unknown }
): string | null {
  if (
    !registered?.trim() ||
    (input.repo_path !== undefined && input.repo_path !== registered) ||
    input.git_dir !== undefined
  ) {
    return null;
  }
  return resolve(registered);
}

/** Pin Git to the registered bare repo or its local .git directory, never an ancestor. */
export function gitDirectoryAt(root: string): string {
  const local = join(root, ".git");
  return lstatSync(local, { throwIfNoEntry: false })?.isDirectory() ? local : root;
}
