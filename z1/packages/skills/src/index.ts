/**
 * Skills: discovery of `SKILL.md` packs, the per-skill on/off overlay, and the
 * `skill.load` host tool.
 *
 * Three roots in one precedence order — `~/.z1/skills`, `<repoRoot>/.z1/skills`,
 * `<workspace>/.z1/skills` — scanned to depth 2. The nearest root wins a
 * duplicate name, a broken file is one warning line and never a crash, and the
 * body is reached only through `skill.load`, one skill per task on the model's
 * own decision. `allowed-tools` grants nothing: it is reported, never applied.
 *
 * @module @z1/skills
 */

export const PACKAGE = '@z1/skills'

export {
  MAX_SKILLS_PER_ROOT,
  MAX_SKILL_ALLOWED_TOOLS,
  MAX_SKILL_DEPTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_LICENSE_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  SKILL_FILE_NAME,
  collapseWhitespace,
  discoverSkills,
  displayPath,
  listSkillFiles,
  skillRoots,
  warningLine,
  type DiscoverSkillsOptions,
  type DisplayPathOptions,
  type SkillRootsInput,
} from './catalog.ts'
export { homeOf } from './home.ts'
export {
  createSkillSurface,
  emptySkillSurface,
  type SkillSurface,
  type SkillSurfaceOptions,
} from './surface.ts'
export {
  SKILL_PREFERENCES_SCHEMA_VERSION,
  emptySkillPreferences,
  readSkillPreferences,
  resetSkillPreferences,
  saveSkillStates,
  skillPreferencesPath,
  skillPreferencesProblem,
  skillState,
  withSkillState,
  writeSkillPreferences,
  type SkillDecision,
  type SkillPreferences,
  type SkillPreferencesOptions,
  type SkillPreferencesRead,
} from './policy.ts'
export {
  MAX_SKILL_BODY_BYTES,
  MAX_SKILL_FILE_ARG_LENGTH,
  MAX_SKILL_NAME_ARG_LENGTH,
  SKILL_TOOL_NAME,
  SkillToolError,
  createSkillTool,
  renderSkillResult,
  sanitizeSkillText,
  skillLoadSchema,
  withSkillTool,
  type RenderSkillResultOptions,
  type SkillTool,
  type SkillToolCode,
  type SkillToolOptions,
  type WithSkillToolOptions,
} from './tool.ts'
export {
  parseFrontmatter,
  normalizeNewlines,
  type FrontmatterDiagnostic,
  type FrontmatterParse,
  type FrontmatterValue,
} from './frontmatter.ts'
export type {
  Env,
  SkillCatalog,
  SkillRecord,
  SkillRoot,
  SkillScope,
  SkillState,
  SkillWarning,
  SkillWarningCode,
} from './types.ts'
