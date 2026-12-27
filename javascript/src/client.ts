/**
 * AgentSecrets client.
 *
 * One object for calls, process injection, and management. Mode is explicit;
 * a workload token alone does not change a local workflow into a cloud one.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type {
  CallOptions,
  SpawnOptions,
  SpawnResult,
  ProxyStatus,
  AgentSecretsResponse,
} from "./types.js";
import { AgentSecretsError } from "./types.js";
import { resolveConfig, type SdkConfig, type SdkMode, type ResolvedConfig } from "./config.js";
import { cloudCall, cloudRequest } from "./cloud.js";
import { localCall, localSpawn, localRun } from "./local.js";
import { DEFAULT_PORT } from "./proxy.js";
import {
  AllowlistClient,
  RotationClient,
  SecretsClient,
  WorkspacesClient,
} from "./management.js";

type ContextOverrides = Partial<Pick<ResolvedConfig, "workspace" | "project" | "environment">>;

export class AgentSecrets {
  readonly config: ResolvedConfig;
  readonly secrets: SecretsClient;
  readonly workspaces: WorkspacesClient;
  readonly allowlist: AllowlistClient;
  readonly rotation: RotationClient;
  private readonly _context = new AsyncLocalStorage<ContextOverrides>();

  constructor(config: SdkConfig = {}) {
    this.config = resolveConfig(config);
    const configForCalls = () => this.effectiveConfig();
    this.secrets = new SecretsClient(configForCalls);
    this.workspaces = new WorkspacesClient(configForCalls);
    this.allowlist = new AllowlistClient(configForCalls);
    this.rotation = new RotationClient(configForCalls);
  }

  get mode(): SdkMode { return this.config.mode; }

  /**
   * Resolve the effective config for the current async context. Scoped
   * helpers use AsyncLocalStorage rather than mutating the shared config, so
   * concurrent calls on one client never inherit another call's scope.
   */
  private effectiveConfig(): ResolvedConfig {
    const override = this._context.getStore();
    return override ? { ...this.config, ...override } : this.config;
  }

  async call<T = unknown>(opts: CallOptions): Promise<AgentSecretsResponse<T>> {
    const config = this.effectiveConfig();
    const merged: CallOptions = {
      ...opts,
      ...(opts.workspace === undefined && config.workspace !== undefined ? { workspace: config.workspace } : {}),
      ...(opts.project === undefined && config.project !== undefined ? { project: config.project } : {}),
      ...(opts.environment === undefined && config.environment !== undefined ? { environment: config.environment } : {}),
    };
    const mode = opts.mode ?? config.mode;
    const callConfig = mode === config.mode ? config : { ...config, mode };
    const response = mode === "cloud"
      ? await cloudCall(merged, callConfig)
      : await localCall(merged, callConfig);
    return response as AgentSecretsResponse<T>;
  }

  asyncCall<T = unknown>(opts: CallOptions): Promise<AgentSecretsResponse<T>> {
    return this.call<T>(opts);
  }

  async spawn(opts: SpawnOptions): Promise<SpawnResult> {
    const config = this.effectiveConfig();
    if (config.mode === "cloud") {
      // Cloud process injection requires the CLI to hold the sealed envelope.
      // Without it, fail loudly rather than leaking values into this process.
      throw new AgentSecretsError(
        "Cloud-mode spawn requires the agentsecrets binary. Use client.call() for headless credentialed HTTP."
      );
    }
    return localSpawn(opts, config);
  }

  async isProxyRunning(): Promise<boolean> {
    const config = this.effectiveConfig();
    if (config.mode === "cloud") return true;
    try {
      await localRun(["proxy", "status"], config, false);
      return true;
    } catch {
      return false;
    }
  }

  async proxyStatus(): Promise<ProxyStatus> {
    const config = this.effectiveConfig();
    if (config.mode === "cloud") return { running: true, port: config.port };
    return { running: await this.isProxyRunning(), port: config.port ?? DEFAULT_PORT };
  }

  /**
   * Scope SDK calls to a workspace for the lifetime of fn. Local mode uses the
   * CLI's per-process AGENTSECRETS_WORKSPACE override instead of mutating the
   * shared global workspace selection.
   */
  async withWorkspace<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const config = this.effectiveConfig();
    if (config.mode === "local") {
      const workspaces = await this.workspaces.list();
      const found = workspaces.some((ws) =>
        ws.name === name || ws.id === name || (name === "personal" && ws.type?.toLowerCase() === "personal")
      );
      if (!found) throw new AgentSecretsError(`workspace "${name}" not found`);
    }
    return this._context.run({ ...this._context.getStore(), workspace: name }, fn);
  }

  withProject<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return this._context.run({ ...this._context.getStore(), project: name }, fn);
  }

  /** Generic control-plane access for advanced callers in cloud mode. */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const config = this.effectiveConfig();
    if (config.mode !== "cloud") {
      throw new AgentSecretsError(
        "Generic control-plane requests are not supported in local mode: the CLI has no generic HTTP path verb.",
        { fixHint: "Use mode: 'cloud' with a workload token, or call a specific management client or documented agentsecrets CLI command." }
      );
    }
    if (!path.startsWith("/api/") || /[\r\n]/.test(path)) {
      throw new AgentSecretsError("request() path must start with '/api/' and stay on the configured control plane.");
    }
    return (await cloudRequest(method, path, config, body)).data;
  }

  close(): void {
    // No long-lived handles. Kept for parity with the Python SDK.
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
