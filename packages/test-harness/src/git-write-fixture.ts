import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";
import {
  buildPostgresPoolConfigFromEnv, type ControlPlaneStore, PostgresControlPlaneRepository,
  PostgresRuntimePool, SoftwareFactoryControlPlaneStore,
} from "@software-factory/database";

export function repositoryTestStore(t: TestContext): ControlPlaneStore {
  const config = buildPostgresPoolConfigFromEnv();
  if (!config) return new SoftwareFactoryControlPlaneStore();
  const pool = new PostgresRuntimePool(config);
  t.after(() => pool.close());
  return new PostgresControlPlaneRepository(pool);
}

// Also observes calls with stripped Git tracing variables. Never run a real Git
// command on a denied path, even if a regression reaches the first probe.
export async function assertNoGit(root: string, run: () => Promise<void>): Promise<void> {
  const bin = mkdtempSync(join(root, "git-probe-"));
  const marker = join(bin, "git.called");
  writeFileSync(join(bin, "git"), '#!/bin/sh\n: > "$0.called"\nexit 97\n', { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + previous;
  try {
    await run();
    assert.equal(existsSync(marker), false, "denial must precede every Git command");
    assert.equal(spawnSync("git", ["--version"]).status, 97, "probe must intercept Git");
    assert.equal(existsSync(marker), true);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}
