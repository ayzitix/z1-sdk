/**
 * Shared scaffolding for the background-task specs.
 *
 * Every file gets its own temporary `.z1/bg`, its own working directory and a
 * `sleep` that does not hold the event loop open, because the assertions here
 * are about *processes* and *files*, never about a promise resolving.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A fresh directory under the system temp dir. */
export function tempDir(prefix = 'z1-bg-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Remove a tree, ignoring a missing path. */
export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

/** `setTimeout` as a promise; the timer is not unref'd, so it really waits. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** Wait until `predicate` is true, or throw after `timeoutMs`. */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(20)
  }
}

/** Signal-0 probe used by the assertions: is this pid still a process? */
export function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
