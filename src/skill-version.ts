/**
 * Version of the `toolsnap` skill: the frontmatter of the live /SKILL.md
 * (src/index.ts), of the copy in skills/toolsnap/SKILL.md, and
 * `latest_skill_version` in tool_catalog(). An installed skill compares its own
 * version with that field to tell its user about an update. Raise it whenever
 * either text changes; test/skill-version.ts checks that the three agree.
 */
export const SKILL_VERSION = "1.5.0";
