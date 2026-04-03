/**
 * ZpokenClaw — Evaluator-Optimizer Loop Plugin v2
 *
 * Architecture:
 * 1. task_eval + task_clear tools — phase-boundary evaluation gates
 * 2. before_prompt_build hook — context injection, side-conversation detection,
 *    blocked recovery, retry loop, service alerts
 * 3. message_sending hook — soft outbound gates (warn-only, no blocking)
 * 4. before_tool_call hook — model + criteria injection into sub-agent spawns
 * 5. llm_input hook — capture active model for sub-agent propagation
 * 6. after_tool_call hook — memory_search tracking, error loop detection
 * 7. tool_result_persist hook — annotate tool results with eval warnings
 * 8. subagent_ended hook — track sub-agent completion outcomes
 * 9. Commands: /loop, /stop, /retry, /skip
 * 10. Service: health-monitor (background, probes every 15min)
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerTaskEvalTools } from "./tools/task-eval.js";
import { registerTaskMgmtTools } from "./tools/task-mgmt.js";
import { registerPipelineTools } from "./tools/pipeline-tools.js";
import { registerSkillTools } from "./tools/skill-tools.js";
import { loadAllSkills } from "./services/skill-loader.js";
import { registerBeforePromptBuildHook } from "./hooks/before-prompt-build.js";
import { registerMessageSendingHook, type GateMode } from "./hooks/message-sending.js";
import { registerBeforeToolCallHook } from "./hooks/before-tool-call.js";
import { registerLlmInputHook } from "./hooks/llm-input.js";
import { registerAfterToolCallHook } from "./hooks/after-tool-call.js";
import { registerToolResultPersistHook } from "./hooks/tool-result-persist.js";
import { registerSubagentEndedHook } from "./hooks/subagent-ended.js";
import { registerSessionLifecycleHooks } from "./hooks/session-lifecycle.js";
import { registerCompactionCheckpointHook } from "./hooks/compaction-checkpoint.js";
import { registerLoopCommands } from "./commands/loop-commands.js";
import { registerHealthMonitor } from "./services/health-monitor.js";
import type { JudgeConfig, JudgeApiFormat } from "./llm-judge.js";
import { setCustomTypes, type AgentType } from "./agent-types.js";

interface PluginConfig {
  mode?: GateMode;
  maxIterations?: number;
  enableOutboundGate?: boolean;
  enableContextInjection?: boolean;
  enableDelegationGate?: boolean;
  enableToolResultGate?: boolean;
  enableHealthMonitor?: boolean;
  enableLlmJudge?: boolean;
  judgeProvider?: string;
  judgeModel?: string;
  judgeTimeoutMs?: number;
  judgeConfidenceThreshold?: number;
  agentTypes?: AgentType[];
}

export default function register(api: OpenClawPluginApi) {
  const cfg = (api.pluginConfig ?? {}) as PluginConfig;

  const mode: GateMode = cfg.mode ?? "strict";
  const maxIterations = cfg.maxIterations ?? 2;

  // ── Agent types ────────────────────────────────────────────────────
  if (cfg.agentTypes?.length) {
    setCustomTypes(cfg.agentTypes);
    api.logger.info?.(`zpokenclaw v2: loaded ${cfg.agentTypes.length} custom agent type(s)`);
  }

  // ── Resolve LLM Judge config from provider ────────────────────────
  const judgeProviderKey = cfg.judgeProvider ?? "qwen-9b";
  const providers = (api.config as Record<string, unknown>)?.models as Record<string, unknown> | undefined;
  const providerMap = providers?.providers as Record<string, Record<string, unknown>> | undefined;
  const judgeProvider = providerMap?.[judgeProviderKey];
  const judgeModels = judgeProvider?.models as Array<Record<string, unknown>> | undefined;

  const judgeApiFormat = String(judgeProvider?.api ?? "openai-completions") as JudgeApiFormat;

  // ── Validate judge configuration (loud) ────────────────────────
  const judgeWanted = cfg.enableLlmJudge !== false;
  if (judgeWanted && !judgeProvider) {
    api.logger.warn?.(
      `zpokenclaw: judgeProvider="${judgeProviderKey}" not found in models.providers — ` +
      `LLM judge DISABLED. Add a matching provider or set enableLlmJudge=false to silence this.`
    );
  } else if (judgeWanted && !judgeProvider?.baseUrl) {
    api.logger.warn?.(
      `zpokenclaw: judgeProvider="${judgeProviderKey}" has no baseUrl — LLM judge DISABLED.`
    );
  } else if (judgeWanted && judgeModels && cfg.judgeModel) {
    const modelMatch = judgeModels.find((m) => m.id === cfg.judgeModel);
    if (!modelMatch) {
      api.logger.warn?.(
        `zpokenclaw: judgeModel="${cfg.judgeModel}" not found in provider "${judgeProviderKey}" ` +
        `— falling back to first model "${judgeModels[0]?.id}".`
      );
    }
  }

  const judgeConfig: JudgeConfig = {
    enabled: judgeWanted && !!judgeProvider?.baseUrl,
    baseUrl: String(judgeProvider?.baseUrl ?? ""),
    apiKey: String(judgeProvider?.apiKey ?? ""),
    model: cfg.judgeModel ?? String(judgeModels?.[0]?.id ?? ""),
    apiFormat: judgeApiFormat,
    timeoutMs: cfg.judgeTimeoutMs ?? 30000,
    confidenceThreshold: cfg.judgeConfidenceThreshold ?? 0.7,
  };

  api.logger.info?.(`zpokenclaw v2: loaded (mode=${mode}, maxIter=${maxIterations}, judge=${judgeConfig.enabled ? judgeConfig.model : "disabled"})`);

  // ── Tools (always enabled) ──────────────────────────────────────
  registerTaskEvalTools(api, maxIterations, judgeConfig);
  registerTaskMgmtTools(api, maxIterations);
  registerPipelineTools(api);
  registerSkillTools(api);
  api.logger.info?.("zpokenclaw v2: task management + pipeline + skill tools registered");

  // ── Skills initialization ──────────────────────────────────────
  const pluginDir = api.resolvePath?.(".") ?? ".";
  const workspaceDir = (api.config as any)?.workspace?.path ?? process.cwd();
  const skills = loadAllSkills(workspaceDir, pluginDir);
  api.logger.info?.(`zpokenclaw v2: loaded ${skills.length} skill(s)`);

  // ── Hooks ───────────────────────────────────────────────────────

  // Context injection + auto-search + side-conversation + blocked recovery
  if (cfg.enableContextInjection !== false) {
    registerBeforePromptBuildHook(api);
    api.logger.info?.("zpokenclaw v2: before_prompt_build hook registered");
  }

  // Outbound gate (Gates 0-3)
  if (cfg.enableOutboundGate !== false) {
    registerMessageSendingHook(api, mode);
    api.logger.info?.(`zpokenclaw v2: message_sending hook registered (mode=${mode})`);
  }

  // Sub-agent model + criteria injection
  if (cfg.enableDelegationGate !== false) {
    registerBeforeToolCallHook(api);
    api.logger.info?.("zpokenclaw v2: before_tool_call hook registered");
  }

  // Model capture
  registerLlmInputHook(api);
  api.logger.info?.("zpokenclaw v2: llm_input hook registered");

  // Memory search tracking + error loop detection
  registerAfterToolCallHook(api);
  api.logger.info?.("zpokenclaw v2: after_tool_call hook registered");

  // Tool result annotation
  if (cfg.enableToolResultGate !== false) {
    registerToolResultPersistHook(api);
    api.logger.info?.("zpokenclaw v2: tool_result_persist hook registered");
  }

  // Sub-agent completion tracking
  registerSubagentEndedHook(api);
  api.logger.info?.("zpokenclaw v2: subagent_ended hook registered");

  // Session lifecycle (session_start + session_end)
  registerSessionLifecycleHooks(api);
  api.logger.info?.("zpokenclaw v2: session lifecycle hooks registered");

  // Compaction checkpoint (before_compaction + after_compaction)
  registerCompactionCheckpointHook(api);
  api.logger.info?.("zpokenclaw v2: compaction checkpoint hooks registered");

  // ── Commands ────────────────────────────────────────────────────
  registerLoopCommands(api);
  api.logger.info?.("zpokenclaw v2: commands registered (/loop, /stop, /retry, /skip)");

  // ── Services ────────────────────────────────────────────────────
  if (cfg.enableHealthMonitor !== false) {
    registerHealthMonitor(api);
    api.logger.info?.("zpokenclaw v2: health-monitor service registered");
  }
}
