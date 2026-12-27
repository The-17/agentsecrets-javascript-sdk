/**
 * Management sub-clients.
 *
 * Local mode speaks the CLI's MCP bridge (`agentsecrets mcp <verb> <json>`),
 * which is the only structured local surface. Cloud mode speaks the control
 * plane's documented `/api/...` endpoints. Operations with no real surface on
 * the active mode fail closed instead of inventing argv or routes.
 * No method accepts or returns a credential value.
 */

import type { ResolvedConfig } from "./config.js";
import { AgentSecretsError } from "./types.js";
import { localRun } from "./local.js";
import { cloudRequest } from "./cloud.js";

export interface SecretMeta {
  key: string;
  project_id?: string;
  environment?: string;
}

export interface SecretsListOptions {
  /** Environment to list; defaults to config.environment, then the CLI's active env. */
  environment?: string;
  /** Read server keys instead of the local keyring (local MCP bridge only). */
  remote?: boolean;
  /** Project UUID or name; required in cloud mode, refused in local mode. */
  project?: string;
}

export interface WorkspaceMeta {
  id: string;
  name: string;
  type?: string;
  role?: string;
  selected?: boolean;
}

export interface AllowlistEntry {
  domain: string;
}

export interface RotationStatus {
  key?: string;
  environment?: string;
  policy?: Record<string, unknown>;
  versions?: unknown[];
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function bridge(verb: string, args: JsonRecord, config: ResolvedConfig): Promise<unknown> {
  const { data } = await localRun(["mcp", verb, JSON.stringify(args)], config);
  return data;
}

async function controlPlane(
  method: string,
  path: string,
  config: ResolvedConfig,
  body?: unknown
): Promise<unknown> {
  return (await cloudRequest(method, path, config, body)).data;
}

function asRecord(value: unknown, context: string): JsonRecord {
  if (!isRecord(value)) {
    throw new AgentSecretsError(`${context}: malformed response envelope (expected an object)`);
  }
  return value;
}

function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new AgentSecretsError(`${context}: malformed response envelope (expected an array)`);
  }
  return value;
}

function requireProject(config: ResolvedConfig, operation: string): string {
  if (!config.project) {
    throw new AgentSecretsError(`${operation} requires a project UUID. Set config.project or AGENTSECRETS_PROJECT.`, {
      fixHint: "agentsecrets project list",
    });
  }
  return config.project;
}

function requireDomain(domain: string, operation: string): string {
  if (typeof domain !== "string" || !domain.trim() || domain.includes("/") || /\s/.test(domain)) {
    throw new AgentSecretsError(`${operation} requires a single domain name (no path or whitespace).`);
  }
  return domain.trim();
}

export class SecretsClient {
  private readonly getConfig: () => ResolvedConfig;

  constructor(getConfig: () => ResolvedConfig) {
    this.getConfig = getConfig;
  }

  private get config(): ResolvedConfig {
    return this.getConfig();
  }

  async list(options: SecretsListOptions = {}): Promise<SecretMeta[]> {
    if (this.config.mode === "local") {
      if (options.project !== undefined) {
        throw new AgentSecretsError(
          "secrets.list({ project }) is not supported in local mode: mcp secrets.list has no project parameter. Set AGENTSECRETS_PROJECT or run `agentsecrets project use` first."
        );
      }
      const args: JsonRecord = {};
      const environment = options.environment ?? this.config.environment;
      if (environment !== undefined) args.environment = environment;
      if (options.remote !== undefined) args.remote = options.remote;
      const data = asRecord(await bridge("secrets.list", args, this.config), "secrets.list");
      return asArray(data.keys, "secrets.list").map((item) => {
        const entry = asRecord(item, "secrets.list keys");
        if (typeof entry.key !== "string") {
          throw new AgentSecretsError("secrets.list: bridge returned a key entry without a key name");
        }
        return {
          key: entry.key,
          ...(typeof data.project_id === "string" ? { project_id: data.project_id } : {}),
          ...(typeof data.environment === "string" ? { environment: data.environment } : {}),
        };
      });
    }

    const project = options.project ?? requireProject(this.config, "secrets.list in cloud mode");
    const environment = options.environment ?? this.config.environment ?? "development";
    const path = `/api/secrets/${encodeURIComponent(project)}/?environment=${encodeURIComponent(environment)}`;
    const data = asRecord(await controlPlane("GET", path, this.config), "secrets.list");
    return asArray(data.secrets, "secrets.list").map((item) => {
      const entry = asRecord(item, "secrets.list secrets");
      if (typeof entry.key !== "string") {
        throw new AgentSecretsError("secrets.list: control plane returned a secret without a key name");
      }
      // The control-plane list carries decrypted values. Project metadata only.
      return { key: entry.key, project_id: project, environment };
    });
  }

  async status(key: string): Promise<RotationStatus> {
    const environment = this.config.environment ?? "development";
    if (this.config.mode === "local") {
      const args: JsonRecord = { key };
      if (this.config.environment !== undefined) args.environment = environment;
      const data = asRecord(await bridge("secrets.rotation_status", args, this.config), "secrets.rotation_status");
      return asRecord(data.rotation, "secrets.rotation_status rotation") as RotationStatus;
    }
    const project = requireProject(this.config, "secrets.status in cloud mode");
    const path = `/api/secrets/${encodeURIComponent(project)}/${encodeURIComponent(environment)}/${encodeURIComponent(key)}/rotation/`;
    return asRecord(await controlPlane("GET", path, this.config), "secrets.status") as RotationStatus;
  }
}

export class WorkspacesClient {
  private readonly getConfig: () => ResolvedConfig;

  constructor(getConfig: () => ResolvedConfig) {
    this.getConfig = getConfig;
  }

  private get config(): ResolvedConfig {
    return this.getConfig();
  }

  async list(): Promise<WorkspaceMeta[]> {
    if (this.config.mode === "local") {
      const data = asRecord(await bridge("workspace.list", {}, this.config), "workspace.list");
      return asArray(data.workspaces, "workspace.list").map((item) => {
        const entry = asRecord(item, "workspace.list workspaces");
        if (typeof entry.id !== "string" || typeof entry.name !== "string") {
          throw new AgentSecretsError("workspace.list: bridge returned a workspace without an id or name");
        }
        return {
          id: entry.id,
          name: entry.name,
          ...(typeof entry.type === "string" ? { type: entry.type } : {}),
          ...(typeof entry.role === "string" ? { role: entry.role } : {}),
          ...(typeof entry.selected === "boolean" ? { selected: entry.selected } : {}),
        };
      });
    }
    return asArray(await controlPlane("GET", "/api/workspaces/", this.config), "workspaces.list").map((item) => {
      const entry = asRecord(item, "workspaces.list");
      if (typeof entry.id !== "string" || typeof entry.name !== "string") {
        throw new AgentSecretsError("workspace.list: control plane returned a workspace without an id or name");
      }
      return {
        id: entry.id,
        name: entry.name,
        ...(typeof entry.type === "string" ? { type: entry.type } : {}),
        ...(typeof entry.role === "string" ? { role: entry.role } : {}),
      };
    });
  }

  async switch(name: string): Promise<void> {
    if (this.config.mode !== "local") {
      throw new AgentSecretsError(
        "Workspace switching is not supported in cloud mode: the control plane has no switch endpoint. Use withWorkspace() to scope calls to a workspace."
      );
    }
    await bridge("workspace.switch", { name }, this.config);
  }

  /** Read the active workspace from the CLI/server rather than SDK config. */
  async current(): Promise<string | undefined> {
    if (this.config.mode === "local") {
      const { data } = await localRun(["mcp", "status", "{}"], this.config);
      const workspace = (data as { workspace?: { name?: string } } | undefined)?.workspace;
      const name = workspace?.name?.trim();
      return name ? name : undefined;
    }
    return this.config.workspace;
  }
}

export class AllowlistClient {
  private readonly getConfig: () => ResolvedConfig;

  constructor(getConfig: () => ResolvedConfig) {
    this.getConfig = getConfig;
  }

  private get config(): ResolvedConfig {
    return this.getConfig();
  }

  private failLocal(verb: string, fixHint: string): never {
    throw new AgentSecretsError(
      `Allowlist ${verb} is not exposed by the local MCP bridge (no allowlist verb).`,
      { fixHint }
    );
  }

  /** The control-plane allowlist routes take a workspace UUID, not a name. */
  private async workspaceId(): Promise<string> {
    if (this.config.mode !== "cloud") {
      this.failLocal("lookup", "agentsecrets workspace allowlist list");
    }
    const ref = this.config.workspace;
    if (!ref) {
      throw new AgentSecretsError("workspace is required for allowlist operations");
    }
    const workspaces = asArray(await controlPlane("GET", "/api/workspaces/", this.config), "workspaces.list");
    const match = workspaces.map((item) => asRecord(item, "workspaces.list")).find((item) =>
      item.id === ref || item.name === ref || (ref === "personal" && item.type === "personal")
    );
    if (!match || typeof match.id !== "string") {
      throw new AgentSecretsError(`Workspace '${ref}' was not found on the control plane.`, {
        fixHint: "agentsecrets workspace list",
      });
    }
    return match.id;
  }

  async list(): Promise<AllowlistEntry[]> {
    if (this.config.mode !== "cloud") {
      this.failLocal("list", "agentsecrets workspace allowlist list");
    }
    const id = await this.workspaceId();
    const data = asArray(await controlPlane("GET", `/api/workspaces/${encodeURIComponent(id)}/allowlist/`, this.config), "allowlist.list");
    return data.map((item) => {
      const entry = asRecord(item, "allowlist.list");
      if (typeof entry.domain !== "string") {
        throw new AgentSecretsError("allowlist.list: control plane returned an entry without a domain");
      }
      return { domain: entry.domain };
    });
  }

  async add(domain: string): Promise<void> {
    if (this.config.mode !== "cloud") {
      this.failLocal("add", `agentsecrets workspace allowlist add ${domain}`);
    }
    const name = requireDomain(domain, "allowlist.add");
    const id = await this.workspaceId();
    await controlPlane("POST", `/api/workspaces/${encodeURIComponent(id)}/allowlist/`, this.config, { domains: [name] });
  }

  async remove(domain: string): Promise<void> {
    if (this.config.mode !== "cloud") {
      this.failLocal("remove", `agentsecrets workspace allowlist remove ${domain}`);
    }
    const name = requireDomain(domain, "allowlist.remove");
    const id = await this.workspaceId();
    await controlPlane("DELETE", `/api/workspaces/${encodeURIComponent(id)}/allowlist/${encodeURIComponent(name)}/`, this.config);
  }
}

export class RotationClient {
  private readonly getConfig: () => ResolvedConfig;

  constructor(getConfig: () => ResolvedConfig) {
    this.getConfig = getConfig;
  }

  async status(key: string): Promise<RotationStatus> {
    return new SecretsClient(this.getConfig).status(key);
  }

  /**
   * Staging a rotation needs a human terminal and a new value source
   * (generate, command, or value); promotion is CLI-only. The control plane's
   * version endpoint requires a client-encrypted ciphertext the SDK never holds.
   */
  async rotate(key: string): Promise<never> {
    throw new AgentSecretsError(
      `RotationClient.rotate('${key}') is not supported: staging requires a new value source and human password verification, and promotion stays with the CLI.`,
      {
        fixHint: "Run `agentsecrets secrets rotate KEY --generate --promote` in a human terminal. The MCP bridge verb requires AGENTSECRETS_MCP_ALLOW_WRITES=true, confirm:true and one of generate/command/value.",
      }
    );
  }
}
