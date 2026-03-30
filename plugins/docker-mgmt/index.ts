/**
 * zpokenclaw-docker-mgmt — Docker Container Management Plugin
 *
 * Provides tools for managing arbitrary Docker containers:
 * - docker_ps: List containers
 * - docker_inspect: Detailed container info + live stats
 * - docker_logs: Container log output
 * - docker_run: Create and start containers (auto-pulls images)
 * - docker_start/docker_stop: Lifecycle control
 * - docker_rm: Remove containers
 * - docker_pull: Pull images
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerDockerTools } from "./tools/docker-tools.js";

export default function register(api: OpenClawPluginApi) {
  api.logger.info?.("docker-mgmt: loaded");
  registerDockerTools(api);
  api.logger.info?.("docker-mgmt: tools registered (docker_ps, docker_inspect, docker_logs, docker_run, docker_stop, docker_start, docker_rm, docker_pull)");
}
