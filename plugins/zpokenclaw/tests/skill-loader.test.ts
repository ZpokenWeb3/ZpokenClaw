/**
 * Tests for skill system — loading, matching, and body retrieval.
 * Run: node --import tsx --test tests/skill-loader.test.ts
 */

import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadAllSkills,
  getSkills,
  matchSkills,
  findBestSkill,
  loadSkillBody,
  formatSkillList,
} from "../services/skill-loader.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(__dirname, "..");

before(() => {
  // Load skills from the plugin's built-in skills directory
  loadAllSkills("/tmp/zpokenclaw-test-workspace", pluginDir);
});

describe("loadAllSkills()", () => {
  it("loads built-in skills", () => {
    const skills = getSkills();
    assert.ok(skills.length >= 3, `Expected at least 3 skills, got ${skills.length}`);
  });

  it("each skill has name and description", () => {
    for (const skill of getSkills()) {
      assert.ok(skill.name, `Skill missing name: ${JSON.stringify(skill)}`);
      assert.ok(skill.description, `Skill missing description: ${skill.name}`);
      assert.ok(skill.path, `Skill missing path: ${skill.name}`);
      assert.ok(skill.source, `Skill missing source: ${skill.name}`);
    }
  });

  it("includes known built-in skills", () => {
    const names = getSkills().map(s => s.name);
    assert.ok(names.includes("research-analyst"));
    assert.ok(names.includes("code-auditor"));
    assert.ok(names.includes("data-collector"));
  });
});

describe("matchSkills()", () => {
  it("matches research-analyst for research queries", () => {
    const matches = matchSkills("I need to research and compare React vs Vue frameworks", 2);
    assert.ok(matches.length > 0);
    assert.equal(matches[0].skill.name, "research-analyst");
  });

  it("matches code-auditor for security queries", () => {
    const matches = matchSkills("audit this code for security vulnerabilities and OWASP issues", 2);
    assert.ok(matches.length > 0);
    const names = matches.map(m => m.skill.name);
    assert.ok(names.includes("code-auditor"));
  });

  it("matches data-collector for data gathering queries", () => {
    const matches = matchSkills("collect data from GitHub API for all repositories and gather metrics", 2);
    assert.ok(matches.length > 0);
    const names = matches.map(m => m.skill.name);
    assert.ok(names.includes("data-collector"));
  });

  it("returns empty for irrelevant queries", () => {
    const matches = matchSkills("hello how are you today", 3);
    assert.equal(matches.length, 0);
  });

  it("scores are ordered descending", () => {
    const matches = matchSkills("research and analyze data from multiple sources with verification", 1);
    for (let i = 1; i < matches.length; i++) {
      assert.ok(matches[i - 1].score >= matches[i].score);
    }
  });
});

describe("findBestSkill()", () => {
  it("returns loaded skill with body", () => {
    const skill = findBestSkill("deep research comparing technologies with source verification");
    assert.ok(skill);
    assert.ok(skill!.body.length > 0);
    assert.ok(skill!.body.includes("#")); // markdown headings
  });

  it("returns null for no match", () => {
    const skill = findBestSkill("hi");
    assert.equal(skill, null);
  });
});

describe("loadSkillBody()", () => {
  it("loads full skill body from SKILL.md", () => {
    const skills = getSkills();
    const analyst = skills.find(s => s.name === "research-analyst")!;
    const loaded = loadSkillBody(analyst);
    assert.ok(loaded.body.includes("Workflow"));
    assert.ok(loaded.body.includes("Anti-Hallucination"));
  });
});

describe("formatSkillList()", () => {
  it("includes all skill names", () => {
    const list = formatSkillList();
    assert.ok(list.includes("research-analyst"));
    assert.ok(list.includes("code-auditor"));
    assert.ok(list.includes("data-collector"));
  });

  it("shows count", () => {
    const list = formatSkillList();
    assert.ok(list.includes("Loaded Skills"));
  });
});
