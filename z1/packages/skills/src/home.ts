import { homedir } from 'node:os'

import type { Env } from './types.ts'

/**
 * `~` from `HOME`, else the platform home — the `session-root.ts` expansion.
 * It lives alone in this file so the catalog and the overlay can both use it
 * without importing each other.
 */
export function homeOf(env: Env): string {
  const fromEnv = env.HOME?.trim()
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : homedir()
}
