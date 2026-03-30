/**
 * Plugin scaffold tool — generates new OpenClaw plugin boilerplate.
 */

import { Type } from "@sinclair/typebox";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

interface ToolDef {
  name: string;
  description: string;
  parameters: Array<{ name: string; type: string; description: string; required?: boolean }>;
}

/** Escape a string for safe embedding in generated TypeScript string literals */
function escapeTs(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/`/g, "\\`").replace(/\$/g, "\\$").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

function generateIndexTs(pluginId: string, tools: ToolDef[]): string {
  const imports = tools.length > 0
    ? `import { registerTools } from "./tools/plugin-tools.js";\n`
    : "";
  const registration = tools.length > 0
    ? `\n  registerTools(api);\n  api.logger.info?.("${escapeTs(pluginId)}: tools registered");\n`
    : "";

  return `/**
 * ${escapeTs(pluginId)} — OpenClaw Plugin
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
${imports}
export default function register(api: OpenClawPluginApi) {
  api.logger.info?.("${escapeTs(pluginId)}: loaded");
${registration}}
`;
}

function generateToolsTs(tools: ToolDef[]): string {
  const toolBlocks = tools.map(t => {
    const params = t.parameters.map(p => {
      const typeFn = p.type === "number" ? "Type.Number" :
                     p.type === "boolean" ? "Type.Boolean" :
                     p.type === "array" ? "Type.Array(Type.String())" : "Type.String";
      const wrap = p.required === false ? `Type.Optional(${typeFn}({ description: "${escapeTs(p.description)}" }))` :
                   `${typeFn}({ description: "${escapeTs(p.description)}" })`;
      return `      ${escapeTs(p.name)}: ${wrap},`;
    }).join("\n");

    return `  api.registerTool({
    name: "${escapeTs(t.name)}",
    label: "${escapeTs(t.name.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase()))}",
    description: \`${escapeTs(t.description)}\`,
    parameters: Type.Object({
${params}
    }),

    async execute(_id, params) {
      // TODO: implement
      return {
        content: [{ type: "text" as const, text: "Not yet implemented" }],
        details: { ok: false },
      };
    },
  });`;
  }).join("\n\n");

  return `import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

export function registerTools(api: OpenClawPluginApi) {
${toolBlocks}
}
`;
}

function generatePluginJson(pluginId: string, name: string, description: string): string {
  return JSON.stringify({
    id: pluginId,
    name,
    description,
    version: "1.0.0",
    configSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  }, null, 2);
}

function generatePackageJson(pluginId: string, description: string): string {
  return JSON.stringify({
    name: pluginId,
    version: "1.0.0",
    description,
    author: "Zpoken",
    license: "MIT",
    type: "module",
    engines: { node: ">=18.0.0" },
    openclaw: { extensions: ["./index.ts"] },
    dependencies: { "@sinclair/typebox": "^0.34.48" },
  }, null, 2);
}

function generateTsconfig(): string {
  return JSON.stringify({
    compilerOptions: {
      target: "ES2022", module: "ES2022", moduleResolution: "node",
      strict: true, esModuleInterop: true, skipLibCheck: true,
    },
    include: ["*.ts", "tools/*.ts"],
  }, null, 2);
}

function generateServiceManifest(pluginId: string, services: Array<{
  id: string; name: string; image: string; port: number; memoryMb: number;
}>): string {
  return JSON.stringify({
    pluginId,
    services: services.map(s => ({
      id: s.id,
      name: s.name,
      type: "docker-compose",
      composePath: `TO_BE_CONFIGURED`,
      composeService: s.id,
      healthCheck: {
        type: "port",
        target: `127.0.0.1:${s.port}`,
        intervalMs: 60000,
        timeoutMs: 5000,
        retries: 3,
        startupGraceMs: 30000,
      },
      resources: { memoryMb: s.memoryMb, cpuShares: 1024, pidsLimit: 256 },
      dependsOn: [],
      startPolicy: "on-demand",
    })),
  }, null, 2);
}

export function registerScaffoldTools(api: OpenClawPluginApi, extensionsDir: string) {

  api.registerTool({
    name: "plugin_scaffold",
    label: "Scaffold Plugin",
    description: `Generate a new OpenClaw plugin with boilerplate code. Creates the plugin directory with index.ts, plugin manifest, package.json, tsconfig, and optionally tool stubs and service manifest.

The plugin is created locally in the extensions directory. Run \`npm install\` in the generated directory, then add the plugin to openclaw.json to activate it.`,

    parameters: Type.Object({
      id: Type.String({ description: 'Plugin ID (e.g. "oc12-my-plugin")' }),
      name: Type.String({ description: 'Human-readable name (e.g. "My Plugin")' }),
      description: Type.String({ description: "What the plugin does" }),
      tools: Type.Optional(Type.Array(
        Type.Object({
          name: Type.String({ description: "Tool name (snake_case)" }),
          description: Type.String({ description: "Tool description" }),
          parameters: Type.Array(Type.Object({
            name: Type.String(),
            type: Type.String({ description: '"string", "number", "boolean", or "array"' }),
            description: Type.String(),
            required: Type.Optional(Type.Boolean()),
          })),
        }),
        { description: "Tool definitions to generate stubs for" },
      )),
      services: Type.Optional(Type.Array(
        Type.Object({
          id: Type.String({ description: "Service ID" }),
          name: Type.String({ description: "Service display name" }),
          image: Type.String({ description: "Docker image" }),
          port: Type.Number({ description: "Host port" }),
          memoryMb: Type.Number({ description: "Memory budget in MB" }),
        }),
        { description: "Docker services this plugin depends on" },
      )),
    }),

    async execute(_id, params) {
      // Validate plugin ID — alphanumeric, hyphens, underscores only
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(params.id)) {
        return {
          content: [{ type: "text" as const, text: `Error: plugin ID must be alphanumeric with hyphens/underscores only: "${params.id}"` }],
          details: { ok: false },
        };
      }

      const pluginDir = join(extensionsDir, params.id);

      // Verify the resolved path is actually inside extensionsDir (prevent traversal)
      const { resolve, normalize } = require("node:path") as typeof import("node:path");
      const resolvedDir = normalize(resolve(pluginDir));
      const resolvedBase = normalize(resolve(extensionsDir));
      if (!resolvedDir.startsWith(resolvedBase + "/")) {
        return {
          content: [{ type: "text" as const, text: `Error: plugin directory escapes extensions path` }],
          details: { ok: false },
        };
      }

      if (existsSync(pluginDir)) {
        return {
          content: [{ type: "text" as const, text: `Error: directory already exists: ${pluginDir}` }],
          details: { ok: false },
        };
      }

      try {
        // Create directories
        mkdirSync(pluginDir, { recursive: true });
        if ((params.tools ?? []).length > 0) {
          mkdirSync(join(pluginDir, "tools"), { recursive: true });
        }

        // Write files
        writeFileSync(join(pluginDir, "index.ts"), generateIndexTs(params.id, params.tools ?? []), "utf-8");
        writeFileSync(join(pluginDir, "openclaw.plugin.json"), generatePluginJson(params.id, params.name, params.description), "utf-8");
        writeFileSync(join(pluginDir, "package.json"), generatePackageJson(params.id, params.description), "utf-8");
        writeFileSync(join(pluginDir, "tsconfig.json"), generateTsconfig(), "utf-8");

        if ((params.tools ?? []).length > 0) {
          writeFileSync(join(pluginDir, "tools", "plugin-tools.ts"), generateToolsTs(params.tools!), "utf-8");
        }

        if ((params.services ?? []).length > 0) {
          writeFileSync(
            join(pluginDir, "service-manifest.json"),
            generateServiceManifest(params.id, params.services!),
            "utf-8",
          );
        }

        const files = [
          "index.ts",
          "openclaw.plugin.json",
          "package.json",
          "tsconfig.json",
          ...(params.tools?.length ? ["tools/plugin-tools.ts"] : []),
          ...(params.services?.length ? ["service-manifest.json"] : []),
        ];

        return {
          content: [{ type: "text" as const, text: `Plugin scaffolded at ${pluginDir}\n\nFiles:\n${files.map(f => `  ${f}`).join("\n")}\n\nNext steps:\n1. cd ${pluginDir} && npm install\n2. Implement tool logic in tools/plugin-tools.ts\n3. Add to openclaw.json plugins.entries and plugins.installs\n4. Restart gateway` }],
          details: { ok: true, path: pluginDir, files },
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `Error creating plugin: ${err}` }],
          details: { ok: false },
        };
      }
    },
  });
}
