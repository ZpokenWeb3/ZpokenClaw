/**
 * Skill management tools — list, search, and invoke skills.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  loadAllSkills,
  getSkills,
  matchSkills,
  loadSkillBody,
  formatSkillList,
  type SkillMeta,
} from "../services/skill-loader.js";

export function registerSkillTools(api: OpenClawPluginApi) {
  // ═══════════════════════════════════════════════════════════════
  // skill_list — show all loaded skills
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "skill_list",
    label: "List Skills",
    description: "List all loaded skills with their descriptions and sources.",
    parameters: Type.Object({}),

    async execute() {
      const skills = getSkills();
      if (skills.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No skills loaded. Skills are loaded from: plugin/skills/, ~/.openclaw/skills/, workspace/skills/" }],
          details: { count: 0 },
        };
      }
      return {
        content: [{ type: "text" as const, text: formatSkillList() }],
        details: { count: skills.length },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // skill_search — find skills matching a query
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "skill_search",
    label: "Search Skills",
    description: "Search for skills matching a query. Returns matching skills with relevance scores.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query to match against skill descriptions" }),
    }),

    async execute(_id, params) {
      const matches = matchSkills(params.query, 1);
      if (matches.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No skills match "${params.query}".` }],
          details: { count: 0 },
        };
      }

      const lines = matches.map(m =>
        `  **${m.skill.name}** (score: ${m.score.toFixed(1)}, matched: ${m.matchedTokens.join(", ")})\n    ${m.skill.description.slice(0, 100)}...`
      );

      return {
        content: [{ type: "text" as const, text: `**Matching Skills** (${matches.length})\n\n${lines.join("\n\n")}` }],
        details: { count: matches.length, matches: matches.map(m => ({ name: m.skill.name, score: m.score })) },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // skill_load — load a skill's full instructions
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "skill_load",
    label: "Load Skill",
    description: "Load a skill's full instructions by name. Use after skill_list or skill_search to get detailed guidance for a specific task type.",
    parameters: Type.Object({
      name: Type.String({ description: "Skill name to load" }),
    }),

    async execute(_id, params) {
      const skills = getSkills();
      const skill = skills.find(s => s.name === params.name);
      if (!skill) {
        const available = skills.map(s => s.name).join(", ");
        return {
          content: [{ type: "text" as const, text: `Skill "${params.name}" not found. Available: ${available || "(none)"}` }],
          details: { loaded: false },
        };
      }

      const loaded = loadSkillBody(skill);
      return {
        content: [{ type: "text" as const, text: `[SKILL: ${loaded.name}]\n\n${loaded.body}` }],
        details: { loaded: true, name: loaded.name, source: loaded.source },
      };
    },
  });
}
