import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { listRouteBindings } from "../config/bindings.js";
import type { AgentRouteBinding } from "../config/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { describeBinding } from "./agents.bindings.js";
import { requireValidConfig } from "./agents.command-shared.js";
import type { AgentSummary } from "./agents.config.js";
import { buildAgentSummaries } from "./agents.config.js";
import {
  buildProviderStatusIndex,
  listProvidersForAgent,
  summarizeBindings,
} from "./agents.providers.js";

type AgentsListOptions = {
  json?: boolean;
  bindings?: boolean;
  includeRemote?: boolean;
};

function formatSummary(summary: AgentSummary) {
  const defaultTag = summary.isDefault ? " (default)" : "";
  const header =
    summary.name && summary.name !== summary.id
      ? `${summary.id}${defaultTag} (${summary.name})`
      : `${summary.id}${defaultTag}`;

  const identityParts = [];
  if (summary.identityEmoji) {
    identityParts.push(summary.identityEmoji);
  }
  if (summary.identityName) {
    identityParts.push(summary.identityName);
  }
  const identityLine = identityParts.length > 0 ? identityParts.join(" ") : null;
  const identitySource =
    summary.identitySource === "identity"
      ? "IDENTITY.md"
      : summary.identitySource === "config"
        ? "config"
        : null;

  const lines = [`- ${header}`];
  if (identityLine) {
    lines.push(`  Identity: ${identityLine}${identitySource ? ` (${identitySource})` : ""}`);
  }
  lines.push(`  Workspace: ${shortenHomePath(summary.workspace)}`);
  lines.push(`  Agent dir: ${shortenHomePath(summary.agentDir)}`);
  if (summary.model) {
    lines.push(`  Model: ${summary.model}`);
  }
  lines.push(`  Routing rules: ${summary.bindings}`);

  if (summary.routes?.length) {
    lines.push(`  Routing: ${summary.routes.join(", ")}`);
  }
  if (summary.providers?.length) {
    lines.push("  Providers:");
    for (const provider of summary.providers) {
      lines.push(`    - ${provider}`);
    }
  }

  if (summary.bindingDetails?.length) {
    lines.push("  Routing rules:");
    for (const binding of summary.bindingDetails) {
      lines.push(`    - ${binding}`);
    }
  }
  return lines.join("\n");
}

type RemoteAgentSummary = {
  id: string;
  canonicalId: string;
  authMode: "login_token" | "api_key";
  apiKeyEnv?: string;
  updatedAt?: string;
};

const REMOTE_AGENT_STORE_PATH = path.join(
  os.homedir(),
  ".openclaw",
  "marketplace-remote-agents.json",
);

async function readRemoteAgentSummaries(): Promise<RemoteAgentSummary[]> {
  try {
    const raw = await fs.readFile(REMOTE_AGENT_STORE_PATH, "utf8");
    const parsed = JSON.parse(raw) as {
      agents?: Array<{
        name?: string;
        canonical_id?: string;
        auth_mode?: "login_token" | "api_key";
        api_key_env?: string;
        updated_at?: string;
      }>;
    };
    if (!Array.isArray(parsed.agents)) {
      return [];
    }
    return parsed.agents
      .map((item): RemoteAgentSummary => {
        const authMode: RemoteAgentSummary["authMode"] =
          item.auth_mode === "login_token" ? "login_token" : "api_key";
        return {
          id: normalizeAgentId(item.name),
          canonicalId: String(item.canonical_id ?? "").trim(),
          authMode,
          apiKeyEnv: item.api_key_env,
          updatedAt: item.updated_at,
        };
      })
      .filter((item) => Boolean(item.id && item.canonicalId));
  } catch {
    return [];
  }
}

function formatRemoteSummary(summary: RemoteAgentSummary) {
  const lines = [`- ${summary.id} (remote)`];
  lines.push(`  Canonical ID: ${summary.canonicalId}`);
  const authLine =
    summary.authMode === "api_key"
      ? `api_key${summary.apiKeyEnv ? ` (env: ${summary.apiKeyEnv})` : ""}`
      : "login_token";
  lines.push(`  Auth: ${authLine}`);
  if (summary.updatedAt) {
    lines.push(`  Updated: ${summary.updatedAt}`);
  }
  return lines.join("\n");
}

export async function agentsListCommand(
  opts: AgentsListOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }

  const summaries = buildAgentSummaries(cfg);
  const bindingMap = new Map<string, AgentRouteBinding[]>();
  for (const binding of listRouteBindings(cfg)) {
    const agentId = normalizeAgentId(binding.agentId);
    const list = bindingMap.get(agentId) ?? [];
    list.push(binding);
    bindingMap.set(agentId, list);
  }

  if (opts.bindings) {
    for (const summary of summaries) {
      const bindings = bindingMap.get(summary.id) ?? [];
      if (bindings.length > 0) {
        summary.bindingDetails = bindings.map((binding) => describeBinding(binding));
      }
    }
  }

  const providerStatus = await buildProviderStatusIndex(cfg);

  for (const summary of summaries) {
    const bindings = bindingMap.get(summary.id) ?? [];
    const routes = summarizeBindings(cfg, bindings);
    if (routes.length > 0) {
      summary.routes = routes;
    } else if (summary.isDefault) {
      summary.routes = ["default (no explicit rules)"];
    }

    const providerLines = listProvidersForAgent({
      summaryIsDefault: summary.isDefault,
      cfg,
      bindings,
      providerStatus,
    });
    if (providerLines.length > 0) {
      summary.providers = providerLines;
    }
  }

  const remoteSummaries = opts.includeRemote ? await readRemoteAgentSummaries() : [];

  if (opts.json) {
    if (!opts.includeRemote) {
      writeRuntimeJson(runtime, summaries);
      return;
    }
    const merged = [
      ...summaries.map((summary) => ({
        source: "local" as const,
        ...summary,
      })),
      ...remoteSummaries.map((summary) => ({
        source: "remote" as const,
        id: summary.id,
        canonicalId: summary.canonicalId,
        authMode: summary.authMode,
        apiKeyEnv: summary.apiKeyEnv,
        updatedAt: summary.updatedAt,
      })),
    ];
    writeRuntimeJson(runtime, merged);
    return;
  }

  const lines = ["Agents:", ...summaries.map(formatSummary)];
  if (opts.includeRemote) {
    if (remoteSummaries.length > 0) {
      lines.push("Remote marketplace agents:");
      lines.push(...remoteSummaries.map(formatRemoteSummary));
    } else {
      lines.push("Remote marketplace agents: none");
    }
  }
  lines.push("Routing rules map channel/account/peer to an agent. Use --bindings for full rules.");
  lines.push(
    `Channel status reflects local config/creds. For live health: ${formatCliCommand("openclaw channels status --probe")}.`,
  );
  runtime.log(lines.join("\n"));
}
