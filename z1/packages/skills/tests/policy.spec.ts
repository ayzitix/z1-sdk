import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'

import {
  discoverSkills,
  emptySkillPreferences,
  readSkillPreferences,
  resetSkillPreferences,
  saveSkillStates,
  skillPreferencesPath,
  skillState,
  withSkillState,
  writeSkillPreferences,
} from '../src/index.ts'
import { cleanupTrees, layout, putSkill, tempTree } from './fixtures.ts'

afterAll(cleanupTrees)

function overlay(): { path: string; env: Record<string, string>; home: string } {
  const directory = tempTree('z1-skills-state-')
  const path = join(directory, 'skills.json')
  return { path, env: { HOME: directory, Z1_SKILLS_FILE: path }, home: directory }
}

describe('skills.json', () => {
  test('a missing file is not a problem and nothing is disabled', () => {
    const { path, env } = overlay()
    const read = readSkillPreferences({ env })
    expect(read.path).toBe(path)
    expect(read.degraded).toBe(false)
    expect(read.problems).toEqual([])
    expect(read.disabled).toEqual([])
    expect(read.preferences).toEqual({ schemaVersion: 1, updatedAt: 0, skills: {} })
  })

  test('a disabled decision is written in the documented envelope and merges on a fresh read', () => {
    const { path, env } = overlay()
    const first = saveSkillStates({ 'internal-comms': 'disabled' }, { env, now: 1_764_000_000_000 })
    expect(first.skills['internal-comms']).toEqual({ state: 'disabled', at: 1_764_000_000_000 })

    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(onDisk).toEqual({
      schemaVersion: 1,
      updatedAt: 1_764_000_000_000,
      skills: { 'internal-comms': { state: 'disabled', at: 1_764_000_000_000 } },
    })

    // A second write merges into the file instead of replacing it.
    saveSkillStates({ 'frontend-design': 'disabled' }, { env, now: 1_764_000_000_001 })
    const read = readSkillPreferences({ env })
    expect(read.disabled).toEqual(['internal-comms', 'frontend-design'])
    expect(skillState(read.preferences, 'internal-comms')).toBe('disabled')
    expect(skillState(read.preferences, 'never-seen')).toBe('enabled')
  })

  test('enabled removes the entry, because enabled is the absence of a decision', () => {
    const { env } = overlay()
    saveSkillStates({ one: 'disabled', two: 'disabled' }, { env, now: 1 })
    saveSkillStates({ one: 'enabled' }, { env, now: 2 })
    const read = readSkillPreferences({ env })
    expect(read.disabled).toEqual(['two'])

    const inMemory = withSkillState(emptySkillPreferences(3), 'three', 'disabled', 3)
    expect(inMemory.skills['three']).toEqual({ state: 'disabled', at: 3 })
    expect(withSkillState(inMemory, 'three', 'enabled', 4).skills['three']).toBeUndefined()
    // `writeSkillPreferences` replaces the file, which is what a reset needs.
    writeSkillPreferences(inMemory, { env })
    expect(readSkillPreferences({ env }).disabled).toEqual(['three'])
  })

  test('a corrupt file degrades with the documented line and reset repairs it', () => {
    const { path, env } = overlay()
    writeFileSync(path, '{ not json', 'utf8')
    const read = readSkillPreferences({ env })
    expect(read.degraded).toBe(true)
    expect(read.disabled).toEqual([])
    expect(read.problems).toHaveLength(1)
    expect(read.problems[0]).toMatch(
      /^skills · preferences are not readable \(.+skills\.json\): .+ · run \/skills reset to repair$/,
    )

    resetSkillPreferences({ env, now: 7 })
    const repaired = readSkillPreferences({ env })
    expect(repaired.degraded).toBe(false)
    expect(repaired.preferences).toEqual({ schemaVersion: 1, updatedAt: 7, skills: {} })
  })

  test('an unrecognised state is kept as disabled and reported, never dropped', () => {
    const { path, env } = overlay()
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 5,
        skills: { one: { state: 'off', at: 5 }, two: { state: 'disabled', at: 6 } },
      }),
      'utf8',
    )
    const read = readSkillPreferences({ env })
    expect(read.degraded).toBe(false)
    expect(read.disabled).toEqual(['one', 'two'])
    expect(read.preferences.skills['one']).toEqual({ state: 'disabled', at: 5 })
    expect(read.problems[0]).toContain('skill "one" has state "off" · kept as disabled')
  })

  test('the path is Z1_SKILLS_FILE, then XDG_CONFIG_HOME, then the home directory', () => {
    expect(skillPreferencesPath({ env: { HOME: '/home/x', Z1_SKILLS_FILE: '/tmp/s.json' } })).toBe(
      '/tmp/s.json',
    )
    expect(
      skillPreferencesPath({ env: { HOME: '/home/x', XDG_CONFIG_HOME: '/cfg' } }).split('\\').join('/'),
    ).toBe('/cfg/z1/skills.json')
    expect(
      skillPreferencesPath({ env: { HOME: '/home/x' } }).split('\\').join('/'),
    ).toBe('/home/x/.config/z1/skills.json')
  })

  test('discovery reads the overlay from the environment and refuses its body', () => {
    const { repo, workspace, env } = layout()
    const statePath = join(env['HOME'] ?? workspace, 'skills.json')
    const withState = { ...env, Z1_SKILLS_FILE: statePath }
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, 'one'), 'name: one\ndescription: One.')
    putSkill(join(root, 'two'), 'name: two\ndescription: Two.')
    saveSkillStates({ one: 'disabled' }, { env: withState, now: 1 })

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env: withState })
    expect(catalog.skills.map((skill) => [skill.name, skill.state])).toEqual([
      ['one', 'disabled'],
      ['two', 'enabled'],
    ])
  })
})
