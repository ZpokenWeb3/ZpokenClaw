/**
 * Docker management tools — container lifecycle, inspection, logs.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  listContainers, inspectContainer, getContainerLogs,
  createContainer, startContainer, stopContainer,
  removeContainer, pullImage, getContainerStats,
} from "../docker/docker-cli.js";

export function registerDockerTools(api: OpenClawPluginApi) {

  // ═══════════════════════════════════════════════════════════════
  // docker_ps — list containers
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_ps",
    label: "List Containers",
    description: "List Docker containers. Shows running containers by default, or all (including stopped) with all=true.",
    parameters: Type.Object({
      all: Type.Optional(Type.Boolean({ description: "Show all containers including stopped (default: false)" })),
    }),

    async execute(_id, params) {
      const containers = listContainers(params.all ?? false);
      if (containers.length === 0) {
        return {
          content: [{ type: "text" as const, text: params.all ? "No containers found." : "No running containers." }],
          details: { ok: true, count: 0 },
        };
      }

      const lines = containers.map(c =>
        `${c.name} (${c.id.slice(0, 12)}) — ${c.image} — ${c.status}`
      );
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { ok: true, count: containers.length },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_inspect — detailed container info
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_inspect",
    label: "Inspect Container",
    description: "Get detailed information about a container: state, config, ports, mounts, resource limits.",
    parameters: Type.Object({
      container: Type.String({ description: "Container name or ID" }),
    }),

    async execute(_id, params) {
      const info = inspectContainer(params.container);
      if (!info) {
        return {
          content: [{ type: "text" as const, text: `Container "${params.container}" not found.` }],
          details: { ok: false },
        };
      }

      const stats = getContainerStats(params.container);

      const lines = [
        `Name: ${info.name}`,
        `ID: ${info.id}`,
        `Image: ${info.image}`,
        `State: ${info.state.status} (running=${info.state.running}, exit=${info.state.exitCode})`,
        `Started: ${info.state.startedAt}`,
        info.state.finishedAt && info.state.finishedAt !== "0001-01-01T00:00:00Z"
          ? `Finished: ${info.state.finishedAt}` : null,
        `Memory: ${info.hostConfig.memory ? Math.round(info.hostConfig.memory / 1024 / 1024) + "MB" : "unlimited"}`,
        `Network: ${info.hostConfig.networkMode}`,
        `WorkDir: ${info.config.workingDir || "/"}`,
        `Cmd: ${info.config.cmd.join(" ")}`,
        info.mounts.length > 0
          ? `Mounts:\n${info.mounts.map(m => `  ${m.source} -> ${m.destination} (${m.mode})`).join("\n")}`
          : null,
        `Live stats: ${stats}`,
      ].filter(Boolean);

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { ok: true, state: info.state.status },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_logs — container logs
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_logs",
    label: "Container Logs",
    description: "Get the last N lines of a container's logs (stdout + stderr combined).",
    parameters: Type.Object({
      container: Type.String({ description: "Container name or ID" }),
      tail: Type.Optional(Type.Number({ description: "Number of lines from the end (default: 100)", maximum: 1000 })),
    }),

    async execute(_id, params) {
      const logs = getContainerLogs(params.container, params.tail ?? 100);
      if (!logs) {
        return {
          content: [{ type: "text" as const, text: "(no logs)" }],
          details: { ok: true },
        };
      }

      // Truncate if too large
      const maxBytes = 100 * 1024;
      let output = logs;
      let truncated = false;
      if (Buffer.byteLength(output, "utf-8") > maxBytes) {
        const buf = Buffer.from(output, "utf-8");
        output = "[... truncated ...]\n" + buf.subarray(buf.length - maxBytes + 100).toString("utf-8");
        truncated = true;
      }

      return {
        content: [{ type: "text" as const, text: output }],
        details: { ok: true, truncated },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_run — create and start a container
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_run",
    label: "Run Container",
    description: `Create and start a new Docker container. Runs detached (-d) by default.
Resource limits are recommended to stay within the server's 8GB RAM / 4 CPU budget.`,
    parameters: Type.Object({
      image: Type.String({ description: 'Docker image to run (e.g. "postgres:16-alpine", "redis:7")' }),
      name: Type.Optional(Type.String({ description: "Container name (auto-generated if omitted)" })),
      ports: Type.Optional(Type.Array(Type.String(), { description: 'Port mappings ["host:container", ...]' })),
      env: Type.Optional(Type.Array(Type.String(), { description: 'Environment variables ["KEY=value", ...]' })),
      volumes: Type.Optional(Type.Array(Type.String(), { description: 'Volume mounts ["/host:/container:ro", ...]' })),
      memory: Type.Optional(Type.String({ description: 'Memory limit (e.g. "512m", "1g"). Recommended.' })),
      cpus: Type.Optional(Type.String({ description: 'CPU limit (e.g. "0.5", "1.0"). Recommended.' })),
      network: Type.Optional(Type.String({ description: 'Network mode: "bridge" (default), "host", "none", or network name' })),
      command: Type.Optional(Type.String({ description: "Override container command" })),
      restart: Type.Optional(Type.String({ description: '"no" (default), "always", "unless-stopped"' })),
    }),

    async execute(_id, params) {
      // Pull image if not available locally
      const result = createContainer({
        image: params.image,
        name: params.name,
        ports: params.ports,
        env: params.env,
        volumes: params.volumes,
        memory: params.memory,
        cpus: params.cpus,
        network: params.network,
        command: params.command,
        restart: params.restart,
      });

      if (!result.ok) {
        // If image not found, try pulling
        if (result.error?.includes("Unable to find image") || result.error?.includes("No such image")) {
          api.logger.info?.(`docker-mgmt: pulling image ${params.image}`);
          const pullResult = pullImage(params.image);
          if (!pullResult.ok) {
            return {
              content: [{ type: "text" as const, text: `Failed to pull image "${params.image}": ${pullResult.error}` }],
              details: { ok: false },
            };
          }
          // Retry create after pull
          const retry = createContainer({
            image: params.image,
            name: params.name,
            ports: params.ports,
            env: params.env,
            volumes: params.volumes,
            memory: params.memory,
            cpus: params.cpus,
            network: params.network,
            command: params.command,
            restart: params.restart,
          });
          if (!retry.ok) {
            return {
              content: [{ type: "text" as const, text: `Failed to create container: ${retry.error}` }],
              details: { ok: false },
            };
          }
          return {
            content: [{ type: "text" as const, text: `Container started: ${params.name ?? retry.containerId} (image pulled + created)` }],
            details: { ok: true, containerId: retry.containerId },
          };
        }

        return {
          content: [{ type: "text" as const, text: `Failed to create container: ${result.error}` }],
          details: { ok: false },
        };
      }

      return {
        content: [{ type: "text" as const, text: `Container started: ${params.name ?? result.containerId}` }],
        details: { ok: true, containerId: result.containerId },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_stop — stop a running container
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_stop",
    label: "Stop Container",
    description: "Stop a running container gracefully (SIGTERM, then SIGKILL after timeout).",
    parameters: Type.Object({
      container: Type.String({ description: "Container name or ID" }),
      timeout: Type.Optional(Type.Number({ description: "Seconds to wait before force-killing (default: 10)" })),
    }),

    async execute(_id, params) {
      const result = stopContainer(params.container, params.timeout ?? 10);
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: `Failed to stop "${params.container}": ${result.error}` }],
          details: { ok: false },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Stopped: ${params.container}` }],
        details: { ok: true },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_start — start a stopped container
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_start",
    label: "Start Container",
    description: "Start a previously stopped container.",
    parameters: Type.Object({
      container: Type.String({ description: "Container name or ID" }),
    }),

    async execute(_id, params) {
      const result = startContainer(params.container);
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: `Failed to start "${params.container}": ${result.error}` }],
          details: { ok: false },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Started: ${params.container}` }],
        details: { ok: true },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_rm — remove a container
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_rm",
    label: "Remove Container",
    description: "Remove a stopped container. Use force=true to remove a running container (stops it first).",
    parameters: Type.Object({
      container: Type.String({ description: "Container name or ID" }),
      force: Type.Optional(Type.Boolean({ description: "Force remove (stop + remove) running container" })),
    }),

    async execute(_id, params) {
      const result = removeContainer(params.container, params.force ?? false);
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: `Failed to remove "${params.container}": ${result.error}` }],
          details: { ok: false },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Removed: ${params.container}` }],
        details: { ok: true },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // docker_pull — pull an image
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "docker_pull",
    label: "Pull Image",
    description: "Pull a Docker image from a registry. Timeout: 5 minutes.",
    parameters: Type.Object({
      image: Type.String({ description: 'Image to pull (e.g. "postgres:16-alpine")' }),
    }),

    async execute(_id, params) {
      api.logger.info?.(`docker-mgmt: pulling ${params.image}`);
      const result = pullImage(params.image);
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: `Failed to pull "${params.image}": ${result.error}` }],
          details: { ok: false },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Pulled: ${params.image}` }],
        details: { ok: true },
      };
    },
  });
}
