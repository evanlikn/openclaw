import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { WebSocket } from "ws";
import { agentCommand } from "../agents/agent-command.js";
import { buildAgentSummaries } from "../commands/agents.config.js";
import {
  DEFAULT_GATEWAY_DAEMON_RUNTIME,
  isGatewayDaemonRuntime,
} from "../commands/daemon-runtime.js";
import { loadConfig, resolveGatewayPort } from "../config/config.js";
import { resolveProviderProgramArguments } from "../daemon/program-args.js";
import { buildServiceEnvironment } from "../daemon/service-env.js";
import type { GatewayService } from "../daemon/service.js";
import { resolveGatewayService } from "../daemon/service.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  runServiceRestart,
  runServiceStart,
  runServiceStop,
  runServiceUninstall,
} from "./daemon-cli/lifecycle-core.js";
import { createDaemonActionContext, installDaemonServiceAndEmit } from "./daemon-cli/response.js";
import { createDefaultDeps } from "./deps.js";

type PublishAgentOptions = {
  accessToken?: string;
  marketBaseUrl?: string;
  displayName?: string;
  description?: string;
  version?: string;
  visibility?: "private" | "unlisted" | "public";
  maxConcurrency?: number;
  timeoutMs?: number;
  unitPrice?: number;
  currency?: string;
};

type ProviderStartOptions = {
  listing?: string;
  agent?: string;
  all?: boolean;
  accessToken?: string;
  marketBaseUrl?: string;
  maxConcurrency?: number;
  heartbeatMs?: number;
};

type ProviderDaemonInstallOptions = ProviderStartOptions & {
  runtime?: string;
  force?: boolean;
  json?: boolean;
};

type ProviderDaemonLifecycleOptions = {
  json?: boolean;
};

type AuthLoginOptions = {
  marketBaseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  autoApproveSubject?: string;
};

type RemoteAgentAuthMode = "login_token" | "api_key";

type RemoteAgentRecord = {
  name: string;
  canonical_id: string;
  auth_mode: RemoteAgentAuthMode;
  api_key_env?: string;
  created_at: string;
  updated_at: string;
};

type RemoteAgentStore = {
  agents: RemoteAgentRecord[];
};

type RemoteAgentAddOptions = {
  canonicalId: string;
  authMode?: RemoteAgentAuthMode;
  apiKeyEnv?: string;
};

type RemoteAgentInvokeOptions = {
  input: string;
  marketBaseUrl?: string;
  accessToken?: string;
  stream?: boolean;
  json?: boolean;
};

export type RemoteInvokeResult = {
  name: string;
  canonical_id: string;
  request_id: string;
  output: string;
};

type PublishResponse = {
  listing_id: string;
  canonical_agent_id: string;
  status: string;
};

type ProviderOpenResponse = {
  session_id: string;
  session_token: string;
  tunnel_url: string;
};

type ProviderOpenByAgentResponse = ProviderOpenResponse & {
  listing_id: string;
  agent_id: string;
};

type PublisherListingsResponse = {
  publisher_id: string;
  items: Array<{
    listing_id: string;
    publisher_id: string;
    agent_id: string;
    display_name: string;
    visibility: "public" | "unlisted" | "private";
    updated_at: string;
  }>;
};

type DeviceCodeResponse = {
  device_code: string;
  user_code: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  interval?: number;
  expires_in?: number;
};

type DeviceTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  message?: string;
};

type InvokeStartMessage = {
  type: "invoke.start";
  request_id: string;
  listing_id: string;
  input: unknown;
};

const DEFAULT_MARKET_BASE_URL = "http://localhost:8080";
const CREDENTIAL_PATH = path.join(os.homedir(), ".openclaw", "marketplace-credentials.json");
const REMOTE_AGENT_STORE_PATH = path.join(
  os.homedir(),
  ".openclaw",
  "marketplace-remote-agents.json",
);
const REMOTE_AGENT_CONVERSATION_DIR = path.join(
  os.homedir(),
  ".openclaw",
  "marketplace-conversations",
);
const REMOTE_AGENT_LOG_PATH = path.join(os.homedir(), ".openclaw", "marketplace-invocations.jsonl");
const PROVIDER_LAUNCHD_LABEL = "ai.openclaw.provider";
const PROVIDER_SYSTEMD_UNIT = "openclaw-provider.service";
const PROVIDER_WINDOWS_TASK_NAME = "OpenClaw Provider";
const PROVIDER_TASK_SCRIPT_NAME = "provider.cmd";
const PROVIDER_LOG_PREFIX = "provider";

type PublisherCredential = {
  access_token: string;
  refresh_token?: string;
  expires_at: string;
  client_id: string;
  scope: string;
};

type StoredCredential = {
  market_base_url: string;
  publisher?: PublisherCredential;
};

function getMarketBaseUrl(override?: string): string {
  return (
    override ??
    process.env.MARKET_BASE_URL ??
    process.env.GATEWAY_BASE_URL ??
    process.env.OPENCLAW_MARKET_BASE_URL ??
    DEFAULT_MARKET_BASE_URL
  );
}

function buildProviderServiceEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = baseEnv ?? process.env;
  return {
    ...env,
    OPENCLAW_LAUNCHD_LABEL: PROVIDER_LAUNCHD_LABEL,
    OPENCLAW_SYSTEMD_UNIT: PROVIDER_SYSTEMD_UNIT,
    OPENCLAW_WINDOWS_TASK_NAME: PROVIDER_WINDOWS_TASK_NAME,
    OPENCLAW_TASK_SCRIPT_NAME: PROVIDER_TASK_SCRIPT_NAME,
    OPENCLAW_LOG_PREFIX: PROVIDER_LOG_PREFIX,
    OPENCLAW_SERVICE_KIND: "provider",
  };
}

function createProviderService(): GatewayService {
  const base = resolveGatewayService();
  return {
    ...base,
    stage: (args) => base.stage({ ...args, env: buildProviderServiceEnv(args.env) }),
    install: (args) => base.install({ ...args, env: buildProviderServiceEnv(args.env) }),
    uninstall: (args) => base.uninstall({ ...args, env: buildProviderServiceEnv(args.env) }),
    stop: (args) => base.stop({ ...args, env: buildProviderServiceEnv(args.env) }),
    restart: (args) => base.restart({ ...args, env: buildProviderServiceEnv(args.env) }),
    isLoaded: (args) =>
      base.isLoaded({ ...args, env: buildProviderServiceEnv(args.env ?? process.env) }),
    readCommand: (env) => base.readCommand(buildProviderServiceEnv(env)),
    readRuntime: (env) => base.readRuntime(buildProviderServiceEnv(env)),
  };
}

function assertCanonicalId(raw: string): string {
  const value = raw.trim();
  const parts = value.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("canonical id must be in format <publisher_id>/<agent_id>");
  }
  return value;
}

function sanitizeRemoteName(raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new Error("remote agent name is required");
  }
  const normalized = normalizeAgentId(value);
  if (normalized !== value.toLowerCase()) {
    throw new Error("remote agent name must use agent id format [a-z0-9_-], max length 64");
  }
  return normalized;
}

async function readCredential(): Promise<StoredCredential | null> {
  try {
    const raw = await fs.readFile(CREDENTIAL_PATH, "utf8");
    return JSON.parse(raw) as StoredCredential;
  } catch {
    return null;
  }
}

async function writeCredential(next: StoredCredential): Promise<void> {
  await fs.mkdir(path.dirname(CREDENTIAL_PATH), { recursive: true });
  await fs.writeFile(CREDENTIAL_PATH, JSON.stringify(next, null, 2), "utf8");
}

async function deleteCredential(): Promise<void> {
  await fs.rm(CREDENTIAL_PATH, { force: true });
}

async function readRemoteAgentStore(): Promise<RemoteAgentStore> {
  try {
    const raw = await fs.readFile(REMOTE_AGENT_STORE_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<RemoteAgentStore>;
    return {
      agents: Array.isArray(parsed.agents) ? parsed.agents : [],
    };
  } catch {
    return { agents: [] };
  }
}

function findRemoteAgentByNameOrNull(
  store: RemoteAgentStore,
  nameInput: string,
): RemoteAgentRecord | null {
  const normalized = normalizeAgentId(nameInput);
  const byName = store.agents.find((item) => item.name === normalized);
  if (byName) {
    return byName;
  }
  return null;
}

async function writeRemoteAgentStore(next: RemoteAgentStore): Promise<void> {
  await fs.mkdir(path.dirname(REMOTE_AGENT_STORE_PATH), { recursive: true });
  await fs.writeFile(REMOTE_AGENT_STORE_PATH, JSON.stringify(next, null, 2), "utf8");
}

async function appendInvocationLog(entry: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(REMOTE_AGENT_LOG_PATH), { recursive: true });
  await fs.appendFile(REMOTE_AGENT_LOG_PATH, `${JSON.stringify(entry)}\n`, "utf8");
}

async function appendConversationTurn(params: {
  name: string;
  canonicalId: string;
  requestId: string;
  input: string;
  output: string;
  startedAt: string;
  finishedAt: string;
  status: "succeeded" | "failed";
  error?: string;
}): Promise<void> {
  await fs.mkdir(REMOTE_AGENT_CONVERSATION_DIR, { recursive: true });
  const file = path.join(REMOTE_AGENT_CONVERSATION_DIR, `${params.name}.jsonl`);
  const userTurn = {
    ts: params.startedAt,
    role: "user",
    canonical_id: params.canonicalId,
    request_id: params.requestId,
    content: params.input,
  };
  const agentTurn = {
    ts: params.finishedAt,
    role: "agent",
    canonical_id: params.canonicalId,
    request_id: params.requestId,
    content: params.output,
    status: params.status,
    error: params.error,
  };
  await fs.appendFile(file, `${JSON.stringify(userTurn)}\n${JSON.stringify(agentTurn)}\n`, "utf8");
}

async function refreshPublisherTokenIfNeeded(params: {
  marketBaseUrl: string;
  publisher: PublisherCredential;
}): Promise<PublisherCredential> {
  const expireTs = new Date(params.publisher.expires_at).getTime();
  if (expireTs - Date.now() > 60_000) {
    return params.publisher;
  }
  if (!params.publisher.refresh_token) {
    throw new Error(
      "Marketplace token expired and no refresh token available. Run: openclaw auth login",
    );
  }
  const response = await fetch(`${params.marketBaseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: params.publisher.refresh_token,
    }),
  });
  const data = (await response.json()) as DeviceTokenResponse;
  if (!response.ok || !data.access_token) {
    throw new Error(
      `${data.error ?? "refresh_failed"}: ${data.message ?? "unable to refresh publisher token"}`,
    );
  }
  return {
    ...params.publisher,
    access_token: String(data.access_token),
    expires_at: new Date(Date.now() + Number(data.expires_in ?? 3600) * 1000).toISOString(),
  };
}

async function getPublisherAccessToken(params: {
  override?: string;
  marketBaseUrl: string;
}): Promise<string> {
  if (params.override) {
    return params.override;
  }
  if (process.env.OPENCLAW_MARKET_ACCESS_TOKEN) {
    return process.env.OPENCLAW_MARKET_ACCESS_TOKEN;
  }
  const stored = await readCredential();
  if (!stored?.publisher) {
    throw new Error(
      "Missing market access token. Use --access-token, OPENCLAW_MARKET_ACCESS_TOKEN, or run: openclaw auth login",
    );
  }
  const refreshed = await refreshPublisherTokenIfNeeded({
    marketBaseUrl: params.marketBaseUrl,
    publisher: stored.publisher,
  });
  if (
    refreshed.access_token !== stored.publisher.access_token ||
    refreshed.expires_at !== stored.publisher.expires_at
  ) {
    await writeCredential({
      ...stored,
      market_base_url: params.marketBaseUrl,
      publisher: refreshed,
    });
  }
  return refreshed.access_token;
}

async function getCallerAccessToken(params: {
  override?: string;
  marketBaseUrl: string;
}): Promise<string> {
  return await getPublisherAccessToken(params);
}

function buildManifest(params: {
  agentId: string;
  displayName: string;
  description: string;
  version: string;
  visibility: "private" | "unlisted" | "public";
  maxConcurrency: number;
  timeoutMs: number;
  unitPrice: number;
  currency: string;
  model?: string;
}) {
  const skillId = `${params.agentId}.chat`;
  return {
    schema_version: "1.0.0",
    agent_id: params.agentId,
    display_name: params.displayName,
    description: params.description,
    version: params.version,
    skills: [
      {
        id: skillId,
        name: `${params.displayName} Chat`,
        description: `Chat with local OpenClaw agent "${params.agentId}".`,
        tags: ["openclaw", "marketplace", "local-agent"],
      },
    ],
    capabilities: {
      supports_streaming: true,
      supports_network: true,
      model_families: params.model ? [params.model] : [],
      tool_types: [],
      extensions: [],
    },
    runtime_requirements: {
      min_memory_mb: 512,
      max_concurrency: params.maxConcurrency,
    },
    routing_hints: {
      timeout_ms: params.timeoutMs,
    },
    visibility: params.visibility,
    pricing: {
      billing_mode: "per_request",
      currency: params.currency,
      unit_price: params.unitPrice,
    },
    a2a: {
      protocol_version: "0.2.6",
      default_input_modes: ["text"],
      default_output_modes: ["text"],
    },
  };
}

async function publishAgentCommand(agentId: string, options: PublishAgentOptions): Promise<void> {
  const cfg = loadConfig();
  const normalized = normalizeAgentId(agentId);
  const remoteStore = await readRemoteAgentStore();
  const mappedRemote = findRemoteAgentByNameOrNull(remoteStore, normalized);
  if (mappedRemote) {
    throw new Error(
      [
        `Agent "${normalized}" is configured as a remote-agent (${mappedRemote.canonical_id}) and cannot be published.`,
        `Remove the remote mapping first: openclaw remote-agent remove ${normalized}`,
      ].join(" "),
    );
  }
  const summary = buildAgentSummaries(cfg).find((item) => item.id === normalized);
  if (!summary) {
    throw new Error(`Unknown agent "${agentId}". Run: openclaw agents list`);
  }

  const displayName = options.displayName ?? summary.name ?? summary.identityName ?? summary.id;
  const description =
    options.description ??
    `Published from local OpenClaw agent "${summary.id}" at workspace ${summary.workspace}.`;
  const manifest = buildManifest({
    agentId: summary.id,
    displayName,
    description,
    version: options.version ?? "0.1.0",
    visibility: options.visibility ?? "public",
    maxConcurrency: Math.max(1, Number(options.maxConcurrency ?? 3)),
    timeoutMs: Math.max(1000, Number(options.timeoutMs ?? 30_000)),
    unitPrice: Math.max(0, Number(options.unitPrice ?? 0)),
    currency: String(options.currency ?? "USD").toUpperCase(),
    model: summary.model,
  });

  const marketBaseUrl = getMarketBaseUrl(options.marketBaseUrl);
  const accessToken = await getPublisherAccessToken({
    override: options.accessToken,
    marketBaseUrl,
  });
  const response = await fetch(`${marketBaseUrl}/v1/agents/publish`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ manifest }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`publish failed ${response.status}: ${text}`);
  }
  const data = JSON.parse(text) as PublishResponse;
  console.log(JSON.stringify(data, null, 2));
  console.log(`next: openclaw provider start --listing ${data.listing_id} --agent ${summary.id}`);
}

function parseInputToMessage(input: unknown): string {
  if (typeof input === "string") {
    return input;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function extractAgentOutput(result: unknown): string {
  if (!result || typeof result !== "object") {
    return "";
  }
  const payloads = Reflect.get(result, "payloads");
  if (!Array.isArray(payloads)) {
    return "";
  }
  const lines: string[] = [];
  for (const payload of payloads) {
    if (!payload || typeof payload !== "object") {
      continue;
    }
    const text = Reflect.get(payload, "text");
    if (typeof text === "string" && text.trim()) {
      lines.push(text.trim());
    }
  }
  return lines.join("\n");
}

async function executeLocalAgent(
  agentId: string,
  input: unknown,
): Promise<{
  output: string;
  token_usage: { input_tokens: number; output_tokens: number };
}> {
  const message = parseInputToMessage(input);
  const result = await agentCommand(
    {
      message,
      agentId,
      deliver: false,
      json: false,
    },
    undefined,
    createDefaultDeps(),
  );
  const output = extractAgentOutput(result) || `[agent:${agentId}] ${message}`;
  return {
    output,
    token_usage: {
      input_tokens: Math.ceil(message.length / 4),
      output_tokens: Math.ceil(output.length / 4),
    },
  };
}

function signSessionTokenFingerprint(sessionToken: string): string {
  return createHash("sha256").update(sessionToken).digest("hex").slice(0, 12);
}

async function runProviderTunnel(params: {
  sessionToken: string;
  tunnelUrl: string;
  agentId: string;
  heartbeatMs: number;
}): Promise<void> {
  const wsUrl = new URL(params.tunnelUrl);
  wsUrl.searchParams.set("session_token", params.sessionToken);
  const ws = new WebSocket(wsUrl.toString());
  let currentConcurrency = 0;
  let completed = 0;
  let failed = 0;
  let avgLatency = 120;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let shuttingDown = false;

  ws.on("open", () => {
    console.log(
      `provider connected: ${wsUrl.origin} (session=${signSessionTokenFingerprint(params.sessionToken)})`,
    );
    heartbeat = setInterval(() => {
      const total = completed + failed;
      const successRate = total === 0 ? 1 : completed / total;
      ws.send(
        JSON.stringify({
          type: "heartbeat",
          current_concurrency: currentConcurrency,
          latency_ms: avgLatency,
          success_rate_1m: successRate,
        }),
      );
    }, params.heartbeatMs);
  });

  ws.on("message", async (raw) => {
    let msg: InvokeStartMessage | null = null;
    try {
      const rawText =
        typeof raw === "string"
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : raw instanceof ArrayBuffer
              ? Buffer.from(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8");
      msg = JSON.parse(rawText) as InvokeStartMessage;
    } catch {
      msg = null;
    }
    if (!msg || msg.type !== "invoke.start") {
      return;
    }
    currentConcurrency += 1;
    const startedAt = Date.now();
    try {
      const result = await executeLocalAgent(params.agentId, msg.input);
      completed += 1;
      const words = result.output.split(" ");
      for (const word of words) {
        ws.send(
          JSON.stringify({
            type: "invoke.chunk",
            request_id: msg.request_id,
            chunk: `${word} `,
          }),
        );
      }
      avgLatency = (avgLatency + (Date.now() - startedAt)) / 2;
      ws.send(
        JSON.stringify({
          type: "invoke.result",
          request_id: msg.request_id,
          output: result.output,
          token_usage: result.token_usage,
        }),
      );
    } catch (err) {
      failed += 1;
      ws.send(
        JSON.stringify({
          type: "invoke.error",
          request_id: msg.request_id,
          error: String(err),
        }),
      );
    } finally {
      currentConcurrency = Math.max(0, currentConcurrency - 1);
    }
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanupSignals = () => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    };
    const complete = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupSignals();
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      resolve();
    };
    const fail = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupSignals();
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      reject(new Error(message));
    };
    ws.on("close", () => {
      if (shuttingDown) {
        complete();
        return;
      }
      fail("provider tunnel closed unexpectedly");
    });
    ws.on("error", (err) => {
      if (shuttingDown) {
        complete();
        return;
      }
      fail(`provider tunnel error: ${String(err)}`);
    });
    function onSignal() {
      shuttingDown = true;
      try {
        ws.close();
      } finally {
        complete();
      }
    }
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

async function openProviderSession(params: {
  listingId: string;
  maxConcurrency: number;
  marketBaseUrl: string;
  accessToken: string;
}): Promise<ProviderOpenResponse> {
  const response = await fetch(`${params.marketBaseUrl}/v1/providers/session/open`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.accessToken}`,
    },
    body: JSON.stringify({
      listing_id: params.listingId,
      max_concurrency: params.maxConcurrency,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`provider start failed ${response.status}: ${text}`);
  }
  return JSON.parse(text) as ProviderOpenResponse;
}

async function openProviderSessionByAgent(params: {
  agentId: string;
  maxConcurrency: number;
  marketBaseUrl: string;
  accessToken: string;
}): Promise<ProviderOpenByAgentResponse> {
  const response = await fetch(
    `${params.marketBaseUrl}/v1/providers/session/open/by-agent/${encodeURIComponent(params.agentId)}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        max_concurrency: params.maxConcurrency,
      }),
    },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`provider start by-agent failed ${response.status}: ${text}`);
  }
  return JSON.parse(text) as ProviderOpenByAgentResponse;
}

async function listOwnPublisherListings(params: {
  marketBaseUrl: string;
  accessToken: string;
}): Promise<PublisherListingsResponse["items"]> {
  const response = await fetch(`${params.marketBaseUrl}/v1/providers/listings/mine`, {
    headers: {
      authorization: `Bearer ${params.accessToken}`,
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`list own listings failed ${response.status}: ${text}`);
  }
  return (JSON.parse(text) as PublisherListingsResponse).items;
}

async function providerRunOnceCommand(options: ProviderStartOptions): Promise<void> {
  const marketBaseUrl = getMarketBaseUrl(options.marketBaseUrl);
  const accessToken = await getPublisherAccessToken({
    override: options.accessToken,
    marketBaseUrl,
  });
  const maxConcurrency = Math.max(1, Number(options.maxConcurrency ?? 1));
  const heartbeatMs = Math.max(1000, Number(options.heartbeatMs ?? 5000));

  if (options.all) {
    if (options.listing || options.agent) {
      throw new Error("Do not combine --all with --listing/--agent");
    }
    const cfg = loadConfig();
    const localAgentSet = new Set(
      buildAgentSummaries(cfg).map((item) => normalizeAgentId(item.id)),
    );
    const items = await listOwnPublisherListings({ marketBaseUrl, accessToken });
    const targets = items
      .map((item) => ({
        listingId: item.listing_id,
        agentId: normalizeAgentId(item.agent_id),
      }))
      .filter((item) => {
        if (localAgentSet.has(item.agentId)) {
          return true;
        }
        console.warn(
          `skip listing ${item.listingId}: local agent "${item.agentId}" not found in current OpenClaw config`,
        );
        return false;
      });
    if (targets.length === 0) {
      throw new Error(
        "No local published agents available for --all. Ensure listings exist and local agent ids match.",
      );
    }

    const sessions = await Promise.all(
      targets.map(async (target) => ({
        listingId: target.listingId,
        agentId: target.agentId,
        opened: await openProviderSession({
          listingId: target.listingId,
          maxConcurrency,
          marketBaseUrl,
          accessToken,
        }),
      })),
    );

    console.log(
      JSON.stringify(
        {
          mode: "all",
          count: sessions.length,
          sessions: sessions.map((item) => ({
            listing_id: item.listingId,
            agent_id: item.agentId,
            session_id: item.opened.session_id,
            tunnel_url: item.opened.tunnel_url,
          })),
        },
        null,
        2,
      ),
    );

    await Promise.all(
      sessions.map((session) =>
        runProviderTunnel({
          sessionToken: session.opened.session_token,
          tunnelUrl: session.opened.tunnel_url,
          agentId: session.agentId,
          heartbeatMs,
        }),
      ),
    );
    return;
  }

  if (!options.listing || !options.agent) {
    if (!options.agent) {
      throw new Error("provider start requires --agent (or use --all)");
    }
    const openedByAgent = await openProviderSessionByAgent({
      agentId: normalizeAgentId(options.agent),
      maxConcurrency,
      marketBaseUrl,
      accessToken,
    });
    console.log(
      JSON.stringify(
        {
          listing_id: openedByAgent.listing_id,
          agent_id: openedByAgent.agent_id,
          session_id: openedByAgent.session_id,
          tunnel_url: openedByAgent.tunnel_url,
        },
        null,
        2,
      ),
    );
    await runProviderTunnel({
      sessionToken: openedByAgent.session_token,
      tunnelUrl: openedByAgent.tunnel_url,
      agentId: normalizeAgentId(openedByAgent.agent_id),
      heartbeatMs,
    });
    return;
  }

  const opened = await openProviderSession({
    listingId: options.listing,
    maxConcurrency,
    marketBaseUrl,
    accessToken,
  });
  console.log(JSON.stringify(opened, null, 2));
  await runProviderTunnel({
    sessionToken: opened.session_token,
    tunnelUrl: opened.tunnel_url,
    agentId: normalizeAgentId(options.agent),
    heartbeatMs,
  });
}

async function providerRunCommand(options: ProviderStartOptions): Promise<void> {
  let stopping = false;
  const onSignal = () => {
    stopping = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let retries = 0;
  while (!stopping) {
    try {
      await providerRunOnceCommand(options);
      if (!stopping) {
        throw new Error("provider tunnel exited unexpectedly");
      }
    } catch (err) {
      if (stopping) {
        break;
      }
      const backoffMs = Math.min(30_000, 1_000 * 2 ** Math.min(retries, 5));
      retries += 1;
      console.warn(`provider run error: ${String(err)}; retrying in ${backoffMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      continue;
    }
    retries = 0;
  }
}

function resolveProviderInstallRunOptions(
  options: ProviderDaemonInstallOptions,
): ProviderStartOptions {
  const resolved: ProviderStartOptions = {
    listing: options.listing,
    agent: options.agent,
    all: options.all,
    accessToken: options.accessToken,
    marketBaseUrl: options.marketBaseUrl,
    maxConcurrency: options.maxConcurrency,
    heartbeatMs: options.heartbeatMs,
  };
  if (resolved.all && resolved.agent) {
    throw new Error("Do not combine --all with --agent");
  }
  if (!resolved.all && !resolved.agent) {
    throw new Error("provider daemon install requires --agent (or use --all)");
  }
  return resolved;
}

async function providerDaemonInstallCommand(options: ProviderDaemonInstallOptions): Promise<void> {
  const json = Boolean(options.json);
  const { stdout, warnings, emit, fail } = createDaemonActionContext({ action: "install", json });
  const runtimeRaw = options.runtime ? String(options.runtime) : DEFAULT_GATEWAY_DAEMON_RUNTIME;
  if (!isGatewayDaemonRuntime(runtimeRaw)) {
    fail('Invalid --runtime (use "node" or "bun")');
    return;
  }

  const runOptions = resolveProviderInstallRunOptions(options);
  const cfg = loadConfig();
  const { programArguments, workingDirectory } = await resolveProviderProgramArguments({
    options: {
      listing: runOptions.listing,
      agent: runOptions.agent,
      all: runOptions.all,
      accessToken: runOptions.accessToken,
      marketBaseUrl: runOptions.marketBaseUrl,
      maxConcurrency: runOptions.maxConcurrency,
      heartbeatMs: runOptions.heartbeatMs,
    },
    runtime: runtimeRaw,
  });

  const service = createProviderService();
  const loaded = await service.isLoaded({ env: process.env }).catch(() => false);
  if (loaded && !options.force) {
    emit({
      ok: true,
      result: "already-installed",
      message: `Provider service already ${service.loadedText}.`,
    });
    if (!json) {
      console.log(`Provider service already ${service.loadedText}.`);
      console.log("Reinstall with: openclaw provider daemon install --force");
    }
    return;
  }

  const serviceEnvironment = buildServiceEnvironment({
    env: process.env,
    port: resolveGatewayPort(cfg),
    launchdLabel: PROVIDER_LAUNCHD_LABEL,
  });
  const environment: Record<string, string | undefined> = {
    ...serviceEnvironment,
    OPENCLAW_LAUNCHD_LABEL: PROVIDER_LAUNCHD_LABEL,
    OPENCLAW_SYSTEMD_UNIT: PROVIDER_SYSTEMD_UNIT,
    OPENCLAW_WINDOWS_TASK_NAME: PROVIDER_WINDOWS_TASK_NAME,
    OPENCLAW_TASK_SCRIPT_NAME: PROVIDER_TASK_SCRIPT_NAME,
    OPENCLAW_LOG_PREFIX: PROVIDER_LOG_PREFIX,
    OPENCLAW_SERVICE_KIND: "provider",
  };

  await installDaemonServiceAndEmit({
    serviceNoun: "Provider",
    service,
    warnings,
    emit,
    fail,
    install: async () => {
      await service.install({
        env: process.env,
        stdout,
        programArguments,
        workingDirectory,
        environment,
        description: "OpenClaw Marketplace Provider",
      });
    },
  });
}

async function providerDaemonStatusCommand(options: ProviderDaemonLifecycleOptions): Promise<void> {
  const service = createProviderService();
  const loaded = await service.isLoaded({ env: process.env }).catch(() => false);
  const [command, runtime] = await Promise.all([
    service.readCommand(process.env).catch(() => null),
    service.readRuntime(process.env).catch((err) => ({ status: "unknown", detail: String(err) })),
  ]);
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          service: {
            label: service.label,
            loaded,
            loadedText: service.loadedText,
            notLoadedText: service.notLoadedText,
          },
          command,
          runtime,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`Provider service: ${loaded ? service.loadedText : service.notLoadedText}`);
  if (command?.programArguments?.length) {
    console.log(`Command: ${command.programArguments.join(" ")}`);
  }
  if (command?.sourcePath) {
    console.log(`Service file: ${command.sourcePath}`);
  }
  if (runtime?.status) {
    console.log(`Runtime: ${runtime.status}`);
  }
  if (runtime?.detail) {
    console.log(`Detail: ${runtime.detail}`);
  }
}

async function providerDaemonStartCommand(options: ProviderDaemonLifecycleOptions): Promise<void> {
  await runServiceStart({
    serviceNoun: "Provider",
    service: createProviderService(),
    renderStartHints: () => ["openclaw provider daemon install"],
    opts: options,
  });
}

async function providerDaemonStopCommand(options: ProviderDaemonLifecycleOptions): Promise<void> {
  await runServiceStop({
    serviceNoun: "Provider",
    service: createProviderService(),
    opts: options,
  });
}

async function providerDaemonRestartCommand(
  options: ProviderDaemonLifecycleOptions,
): Promise<void> {
  await runServiceRestart({
    serviceNoun: "Provider",
    service: createProviderService(),
    renderStartHints: () => ["openclaw provider daemon install"],
    opts: options,
  });
}

async function providerDaemonUninstallCommand(
  options: ProviderDaemonLifecycleOptions,
): Promise<void> {
  await runServiceUninstall({
    serviceNoun: "Provider",
    service: createProviderService(),
    opts: options,
    stopBeforeUninstall: true,
    assertNotLoadedAfterUninstall: true,
  });
}

async function authLoginCommand(options: AuthLoginOptions): Promise<void> {
  const marketBaseUrl = getMarketBaseUrl(options.marketBaseUrl);
  const clientId = options.clientId ?? "publisher-dev";
  const clientSecret = options.clientSecret ?? "publisher-dev-secret";
  const scope = options.scope ?? "publish";

  const startResponse = await fetch(`${marketBaseUrl}/oauth/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }),
  });
  const startData = (await startResponse.json()) as DeviceCodeResponse & {
    error?: string;
    message?: string;
  };
  if (!startResponse.ok) {
    throw new Error(
      `${startData.error ?? "device_code_failed"}: ${startData.message ?? "unable to start device code flow"}`,
    );
  }

  console.log(
    `Open this URL and approve login:\n${startData.verification_uri_complete ?? startData.verification_uri ?? ""}`,
  );
  console.log(`User code: ${startData.user_code}`);

  if (options.autoApproveSubject) {
    await fetch(`${marketBaseUrl}/oauth/device/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_code: startData.user_code,
        subject: options.autoApproveSubject,
      }),
    });
  }

  const intervalMs = Math.max(1000, Number(startData.interval ?? 5) * 1000);
  const deadline = Date.now() + Math.max(60_000, Number(startData.expires_in ?? 600) * 1000);
  while (Date.now() < deadline) {
    const tokenResp = await fetch(`${marketBaseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: clientId,
        device_code: startData.device_code,
      }),
    });
    const tokenData = (await tokenResp.json()) as DeviceTokenResponse;
    if (tokenResp.ok && tokenData.access_token) {
      await writeCredential({
        market_base_url: marketBaseUrl,
        publisher: {
          access_token: String(tokenData.access_token),
          refresh_token: tokenData.refresh_token ? String(tokenData.refresh_token) : undefined,
          expires_at: new Date(
            Date.now() + Number(tokenData.expires_in ?? 3600) * 1000,
          ).toISOString(),
          client_id: clientId,
          scope,
        },
      });
      console.log(`login success; credential saved: ${CREDENTIAL_PATH}`);
      return;
    }
    if (tokenData.error !== "authorization_pending") {
      throw new Error(
        `${tokenData.error ?? "device_login_failed"}: ${tokenData.message ?? "device login failed"}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("device login timeout; retry openclaw auth login");
}

async function authWhoamiCommand(options: { marketBaseUrl?: string }): Promise<void> {
  const stored = await readCredential();
  if (!stored?.publisher) {
    console.log("not logged in");
    console.log("hint: run `openclaw auth login`");
    return;
  }
  const marketBaseUrl = getMarketBaseUrl(options.marketBaseUrl ?? stored.market_base_url);
  const refreshed = await refreshPublisherTokenIfNeeded({
    marketBaseUrl,
    publisher: stored.publisher,
  });
  if (
    refreshed.access_token !== stored.publisher.access_token ||
    refreshed.expires_at !== stored.publisher.expires_at
  ) {
    await writeCredential({
      market_base_url: marketBaseUrl,
      publisher: refreshed,
    });
  }
  const expiresAt = new Date(refreshed.expires_at);
  console.log(
    JSON.stringify(
      {
        market_base_url: marketBaseUrl,
        credential_path: CREDENTIAL_PATH,
        publisher: {
          client_id: refreshed.client_id,
          scope: refreshed.scope,
          expires_at: refreshed.expires_at,
          expired: expiresAt.getTime() <= Date.now(),
          has_refresh_token: Boolean(refreshed.refresh_token),
        },
      },
      null,
      2,
    ),
  );
}

async function authLogoutCommand(): Promise<void> {
  const existed = Boolean(await readCredential());
  await deleteCredential();
  if (existed) {
    console.log("logged out; local marketplace credential removed");
  } else {
    console.log("no local marketplace credential found");
  }
}

async function remoteAgentAddCommand(
  nameInput: string,
  options: RemoteAgentAddOptions,
): Promise<void> {
  const name = sanitizeRemoteName(nameInput);
  const canonicalId = assertCanonicalId(options.canonicalId);
  const authMode = options.authMode ?? "api_key";
  const apiKeyEnv = options.apiKeyEnv ?? "OPENCLAW_REMOTE_API_KEY";
  if (authMode === "api_key" && !apiKeyEnv) {
    throw new Error("api_key mode requires --api-key-env");
  }
  const store = await readRemoteAgentStore();
  const now = new Date().toISOString();
  const existingIdx = store.agents.findIndex((agent) => agent.name === name);
  const record: RemoteAgentRecord = {
    name,
    canonical_id: canonicalId,
    auth_mode: authMode,
    api_key_env: authMode === "api_key" ? apiKeyEnv : undefined,
    created_at: existingIdx >= 0 ? store.agents[existingIdx].created_at : now,
    updated_at: now,
  };
  if (existingIdx >= 0) {
    store.agents[existingIdx] = record;
  } else {
    store.agents.push(record);
  }
  await writeRemoteAgentStore(store);
  console.log(JSON.stringify(record, null, 2));
}

async function remoteAgentListCommand(json = false): Promise<void> {
  const store = await readRemoteAgentStore();
  if (json) {
    console.log(JSON.stringify(store, null, 2));
    return;
  }
  if (store.agents.length === 0) {
    console.log(
      "No remote agents configured. Use: openclaw remote-agent add <name> --canonical-id <publisher/agent>",
    );
    return;
  }
  console.log("Remote agents:");
  for (const agent of store.agents) {
    console.log(
      `- ${agent.name}: ${agent.canonical_id} (${agent.auth_mode}${agent.api_key_env ? ` env:${agent.api_key_env}` : ""})`,
    );
  }
}

async function remoteAgentRemoveCommand(nameInput: string): Promise<void> {
  const name = sanitizeRemoteName(nameInput);
  const store = await readRemoteAgentStore();
  const next = store.agents.filter((agent) => agent.name !== name);
  if (next.length === store.agents.length) {
    throw new Error(`remote agent "${name}" not found`);
  }
  await writeRemoteAgentStore({ agents: next });
  console.log(`removed remote agent: ${name}`);
}

async function remoteAgentInvokeCommand(
  nameInput: string,
  options: RemoteAgentInvokeOptions,
): Promise<void> {
  console.warn(
    '[deprecated] "openclaw remote-agent invoke" is deprecated. Use: openclaw agent --agent <id> --message "<text>"',
  );
  const result = await invokeConfiguredRemoteAgent({
    name: nameInput,
    input: options.input,
    marketBaseUrl: options.marketBaseUrl,
    accessToken: options.accessToken,
    stream: options.stream,
  });
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          name: result.name,
          canonical_id: result.canonical_id,
          request_id: result.request_id,
          output: result.output,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(result.output);
}

export async function invokeConfiguredRemoteAgent(params: {
  name: string;
  input: string;
  marketBaseUrl?: string;
  accessToken?: string;
  stream?: boolean;
}): Promise<RemoteInvokeResult> {
  const name = sanitizeRemoteName(params.name);
  const input = String(params.input ?? "").trim();
  if (!input) {
    throw new Error("missing input");
  }
  const store = await readRemoteAgentStore();
  const remote = findRemoteAgentByNameOrNull(store, name);
  if (!remote) {
    throw new Error(
      `remote agent "${name}" not found; add it first with openclaw remote-agent add`,
    );
  }
  const marketBaseUrl = getMarketBaseUrl(params.marketBaseUrl);
  const [publisherId, agentId] = remote.canonical_id.split("/");
  const url = `${marketBaseUrl}/v1/invoke/by-agent/${encodeURIComponent(publisherId)}/${encodeURIComponent(agentId)}${params.stream ? "?stream=1" : ""}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (remote.auth_mode === "api_key") {
    const envName = remote.api_key_env ?? "OPENCLAW_REMOTE_API_KEY";
    const apiKey = process.env[envName];
    if (!apiKey) {
      throw new Error(`missing api key env ${envName}`);
    }
    headers["x-api-key"] = apiKey;
  } else {
    const token = await getCallerAccessToken({
      override: params.accessToken,
      marketBaseUrl,
    });
    headers.authorization = `Bearer ${token}`;
  }
  const startedAt = new Date().toISOString();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ input }),
  });
  const text = await response.text();
  if (!response.ok) {
    const finishedAt = new Date().toISOString();
    await appendInvocationLog({
      ts: finishedAt,
      name,
      canonical_id: remote.canonical_id,
      status: "failed",
      error: `${response.status}: ${text}`,
    });
    await appendConversationTurn({
      name,
      canonicalId: remote.canonical_id,
      requestId: "n/a",
      input,
      output: "",
      startedAt,
      finishedAt,
      status: "failed",
      error: `${response.status}: ${text}`,
    });
    throw new Error(`${response.status}: ${text}`);
  }

  let requestId = "n/a";
  let output = text;
  try {
    const json = JSON.parse(text) as {
      request_id?: string;
      output?: string;
    };
    requestId = String(json.request_id ?? "n/a");
    output = typeof json.output === "string" ? json.output : text;
  } catch {
    // keep raw text (e.g. stream)
  }
  const finishedAt = new Date().toISOString();
  await appendInvocationLog({
    ts: finishedAt,
    name,
    canonical_id: remote.canonical_id,
    request_id: requestId,
    status: "succeeded",
  });
  await appendConversationTurn({
    name,
    canonicalId: remote.canonical_id,
    requestId,
    input,
    output,
    startedAt,
    finishedAt,
    status: "succeeded",
  });

  return {
    name,
    canonical_id: remote.canonical_id,
    request_id: requestId,
    output,
  };
}

export function registerMarketplaceCli(program: Command): void {
  const auth = program.command("auth").description("Marketplace publisher authentication");
  auth
    .command("login")
    .description("Login to marketplace with OAuth device flow")
    .option("--market-base-url <url>", "Marketplace API base URL")
    .option("--client-id <id>", "OAuth client id", "publisher-dev")
    .option("--client-secret <secret>", "OAuth client secret", "publisher-dev-secret")
    .option("--scope <scope>", "OAuth scope", "publish")
    .option(
      "--auto-approve-subject <subject>",
      "Dev helper: auto approve user code via marketplace endpoint",
    )
    .action(async (options: AuthLoginOptions) => {
      await authLoginCommand(options);
    });
  auth
    .command("whoami")
    .description("Show current marketplace login state")
    .option("--market-base-url <url>", "Marketplace API base URL override")
    .action(async (options: { marketBaseUrl?: string }) => {
      await authWhoamiCommand(options);
    });
  auth
    .command("logout")
    .description("Remove local marketplace credentials")
    .action(async () => {
      await authLogoutCommand();
    });

  const remoteAgent = program
    .command("remote-agent")
    .description("Manage and invoke marketplace remote agents from local OpenClaw");
  remoteAgent
    .command("add <name>")
    .description("Add or update a remote marketplace agent mapping")
    .requiredOption("--canonical-id <publisher/agent>", "Remote canonical agent id")
    .option("--auth-mode <mode>", "Auth mode: login_token | api_key", "api_key")
    .option(
      "--api-key-env <name>",
      "API key env var name for api_key mode",
      "OPENCLAW_REMOTE_API_KEY",
    )
    .action(async (name: string, options: RemoteAgentAddOptions) => {
      await remoteAgentAddCommand(name, options);
    });
  remoteAgent
    .command("list")
    .description("List configured remote agents")
    .option("--json", "Output as json", false)
    .action(async (options: { json?: boolean }) => {
      await remoteAgentListCommand(Boolean(options.json));
    });
  remoteAgent
    .command("remove <name>")
    .description("Remove a configured remote agent")
    .action(async (name: string) => {
      await remoteAgentRemoveCommand(name);
    });
  remoteAgent
    .command("invoke <name>")
    .description(
      "[deprecated] Invoke a configured remote agent (prefer: openclaw agent --agent <id> --message <text>)",
    )
    .requiredOption("--input <text>", "Input message")
    .option("--market-base-url <url>", "Marketplace API base URL")
    .option("--access-token <token>", "Override caller token for login_token mode")
    .option("--stream", "Request streaming response", false)
    .option("--json", "Output as json envelope", false)
    .action(async (name: string, options: RemoteAgentInvokeOptions) => {
      await remoteAgentInvokeCommand(name, options);
    });

  program
    .command("publish-agent <agent_id>")
    .description("Publish a local OpenClaw agent to the marketplace")
    .option("--access-token <token>", "Marketplace publisher access token")
    .option("--market-base-url <url>", "Marketplace API base URL")
    .option("--display-name <name>", "Override display name")
    .option("--description <text>", "Override published description")
    .option("--version <semver>", "Published manifest version", "0.1.0")
    .option(
      "--visibility <visibility>",
      "Listing visibility: private | unlisted | public",
      "public",
    )
    .option("--max-concurrency <n>", "Runtime max concurrency", "3")
    .option("--timeout-ms <ms>", "Invocation timeout hint in ms", "30000")
    .option("--unit-price <price>", "Per-request price", "0")
    .option("--currency <code>", "Pricing currency (ISO 4217)", "USD")
    .action(async (agentId: string, options: PublishAgentOptions) => {
      await publishAgentCommand(agentId, options);
    });

  const provider = program
    .command("provider")
    .description("Marketplace provider controls (local daemon + tunnel)");
  provider
    .command("run")
    .description("Run long-running provider worker in the foreground with reconnects")
    .option("--listing <id>", "Marketplace listing id")
    .option("--agent <id>", "Local OpenClaw agent id to execute (single mode required)")
    .option(
      "--all",
      "Auto-connect all listings for this publisher that match local agent ids",
      false,
    )
    .option("--access-token <token>", "Marketplace publisher access token")
    .option("--market-base-url <url>", "Marketplace API base URL")
    .option("--max-concurrency <n>", "Advertised max concurrency", "1")
    .option("--heartbeat-ms <ms>", "Heartbeat interval in milliseconds", "5000")
    .action(async (options: ProviderStartOptions) => {
      await providerRunCommand(options);
    });
  provider
    .command("start")
    .description("[deprecated] Alias for `provider run`")
    .option("--listing <id>", "Marketplace listing id")
    .option("--agent <id>", "Local OpenClaw agent id to execute (single mode required)")
    .option(
      "--all",
      "Auto-connect all listings for this publisher that match local agent ids",
      false,
    )
    .option("--access-token <token>", "Marketplace publisher access token")
    .option("--market-base-url <url>", "Marketplace API base URL")
    .option("--max-concurrency <n>", "Advertised max concurrency", "1")
    .option("--heartbeat-ms <ms>", "Heartbeat interval in milliseconds", "5000")
    .action(async (options: ProviderStartOptions) => {
      await providerRunCommand(options);
    });
  const providerDaemon = provider
    .command("daemon")
    .description("Manage provider service (launchd/systemd/schtasks)");
  providerDaemon
    .command("status")
    .description("Show provider service status")
    .option("--json", "Output JSON", false)
    .action(async (options: ProviderDaemonLifecycleOptions) => {
      await providerDaemonStatusCommand(options);
    });
  providerDaemon
    .command("install")
    .description("Install provider service and enable auto-restart")
    .option("--listing <id>", "Marketplace listing id")
    .option("--agent <id>", "Local OpenClaw agent id to execute")
    .option(
      "--all",
      "Auto-connect all listings for this publisher that match local agent ids",
      false,
    )
    .option("--access-token <token>", "Marketplace publisher access token")
    .option("--market-base-url <url>", "Marketplace API base URL")
    .option("--max-concurrency <n>", "Advertised max concurrency", "1")
    .option("--heartbeat-ms <ms>", "Heartbeat interval in milliseconds", "5000")
    .option("--runtime <runtime>", "Daemon runtime (node|bun). Default: node")
    .option("--force", "Reinstall/overwrite if already installed", false)
    .option("--json", "Output JSON", false)
    .action(async (options: ProviderDaemonInstallOptions) => {
      await providerDaemonInstallCommand(options);
    });
  providerDaemon
    .command("uninstall")
    .description("Uninstall provider service")
    .option("--json", "Output JSON", false)
    .action(async (options: ProviderDaemonLifecycleOptions) => {
      await providerDaemonUninstallCommand(options);
    });
  providerDaemon
    .command("start")
    .description("Start provider service")
    .option("--json", "Output JSON", false)
    .action(async (options: ProviderDaemonLifecycleOptions) => {
      await providerDaemonStartCommand(options);
    });
  providerDaemon
    .command("stop")
    .description("Stop provider service")
    .option("--json", "Output JSON", false)
    .action(async (options: ProviderDaemonLifecycleOptions) => {
      await providerDaemonStopCommand(options);
    });
  providerDaemon
    .command("restart")
    .description("Restart provider service")
    .option("--json", "Output JSON", false)
    .action(async (options: ProviderDaemonLifecycleOptions) => {
      await providerDaemonRestartCommand(options);
    });
}
