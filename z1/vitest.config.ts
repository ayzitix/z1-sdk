import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'

// The z1 workspace has its own tsconfig root, so path aliases must come from
// tsconfig.base.json rather than the upstream repository config.
export default defineConfig({
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['packages/*/tests/**/*.spec.ts', 'apps/*/tests/**/*.spec.ts'],
    pool: 'forks',
    // Many suites here spawn real child processes: hook runners, background
    // tasks, the LSP server, `git` inside checkpoint fixtures. A single test can
    // take seconds on its own, so the 5 s default turns a loaded machine into a
    // red run that says nothing about the code. A hung process still fails, it
    // just takes 30 s to say so.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
