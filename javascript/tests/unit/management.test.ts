import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSecrets } from "../../dist/client.js";
import { AgentSecretsError } from "../../dist/types.js";

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeBridgeCli(responseFor: (argv: string[]) => unknown): {
  binaryPath: string;
  argvLog: () => string[][];
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "as-sdk-mgmt-"));
  const binaryPath = join(dir, "agentsecrets");
  const responder = join(dir, "responder.cjs");
  writeFileSync(responder, `module.exports = (${responseFor.toString()});`);
  writeFileSync(
    binaryPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "argv.log"), JSON.stringify(argv) + "\\n");
const responseFor = require(path.join(__dirname, "responder.cjs"));
process.stdout.write(JSON.stringify(responseFor(argv)) + "\\n");
`
  );
  chmodSync(binaryPath, 0o755);
  writeFileSync(join(dir, "argv.log"), "");
  return {
    binaryPath,
    argvLog: () => readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function realBridgeResponses(argv: string[]): unknown {
  const verb = argv[1];
  if (argv[0] !== "mcp") return { ok: false, error: `unknown command: ${argv.join(" ")}` };
  switch (verb) {
    case "workspace.list":
      return { ok: true, data: { workspaces: [
        { id: "ws-1", name: "personal", type: "personal", role: "owner", selected: true },
        { id: "ws-2", name: "team", type: "team", role: "member", selected: false },
      ] } };
    case "secrets.list": {
      const args = JSON.parse(argv[2] ?? "{}") as { environment?: string; remote?: boolean };
      return { ok: true, data: {
        environment: args.environment ?? "development",
        project_id: "proj-1",
        keys: [{ key: "STRIPE_KEY", updated_at: "2026-01-01T00:00:00Z" }],
        count: 1,
        source: args.remote ? "api" : "local_keyring",
      } };
    }
    case "secrets.rotation_status": {
      const args = JSON.parse(argv[2] ?? "{}") as { key: string; environment?: string };
      return { ok: true, data: {
        key: args.key,
        environment: args.environment ?? "development",
        rotation: { key: args.key, environment: "development", policy: { rotation_type: "value_client", enabled: true }, versions: [] },
        note: "To rotate, a human runs `agentsecrets secrets rotate KEY`.",
      } };
    }
    case "workspace.switch": {
      const args = JSON.parse(argv[2] ?? "{}") as { name: string };
      return { ok: true, data: { status: "success", workspace_id: "ws-1", name: args.name } };
    }
    case "status":
      return { ok: true, data: { workspace: { name: "personal" } } };
    default:
      return { ok: false, error: `unknown bridge verb ${JSON.stringify(verb)}` };
  }
}

function mockFetch(responder: (call: RecordedCall) => unknown): {
  calls: () => RecordedCall[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: RecordedCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) as unknown } : {}),
    };
    calls.push(call);
    const { status, body } = responder(call) as { status?: number; body: unknown };
    return new Response(JSON.stringify(body), {
      status: status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { calls: () => calls, restore: () => { globalThis.fetch = original; } };
}

function withCleanEnv(fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const name of ["AGENTSECRETS_WORKSPACE", "AGENTSECRETS_PROJECT", "AGENTSECRETS_ENV", "AGENTSECRETS_API_URL"]) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  return fn().finally(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const CONTROLLER = "https://controller.test";

describe("local management contract (mcp bridge)", () => {
  it("workspace.list uses mcp workspace.list and returns data.workspaces", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.deepEqual(await client.workspaces.list(), [
        { id: "ws-1", name: "personal", type: "personal", role: "owner", selected: true },
        { id: "ws-2", name: "team", type: "team", role: "member", selected: false },
      ]);
      assert.deepEqual(cli.argvLog(), [["mcp", "workspace.list", "{}"]]);
    } finally {
      cli.cleanup();
    }
  }));

  it("secrets.list uses mcp secrets.list with environment and remote, never --output or --project", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.deepEqual(await client.secrets.list(), [
        { key: "STRIPE_KEY", project_id: "proj-1", environment: "development" },
      ]);
      assert.deepEqual(await client.secrets.list({ environment: "production", remote: true }), [
        { key: "STRIPE_KEY", project_id: "proj-1", environment: "production" },
      ]);
      assert.deepEqual(cli.argvLog(), [
        ["mcp", "secrets.list", "{}"],
        ["mcp", "secrets.list", '{"environment":"production","remote":true}'],
      ]);
    } finally {
      cli.cleanup();
    }
  }));

  it("secrets.status and rotation.status use mcp secrets.rotation_status and return data.rotation", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.deepEqual(await client.secrets.status("STRIPE_KEY"), {
        key: "STRIPE_KEY",
        environment: "development",
        policy: { rotation_type: "value_client", enabled: true },
        versions: [],
      });
      assert.deepEqual(await client.rotation.status("OPENAI_KEY"), {
        key: "OPENAI_KEY",
        environment: "development",
        policy: { rotation_type: "value_client", enabled: true },
        versions: [],
      });
      assert.deepEqual(cli.argvLog(), [
        ["mcp", "secrets.rotation_status", '{"key":"STRIPE_KEY"}'],
        ["mcp", "secrets.rotation_status", '{"key":"OPENAI_KEY"}'],
      ]);
    } finally {
      cli.cleanup();
    }
  }));

  it("preserves workspace.switch and workspace.current bridge behavior", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.equal(await client.workspaces.current(), "personal");
      await client.workspaces.switch("team");
      assert.deepEqual(cli.argvLog(), [
        ["mcp", "status", "{}"],
        ["mcp", "workspace.switch", '{"name":"team"}'],
      ]);
    } finally {
      cli.cleanup();
    }
  }));

  it("allowlist operations fail closed locally without invoking the CLI", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath, workspace: "personal" });
      await assert.rejects(() => client.allowlist.list(), (error: unknown) =>
        error instanceof AgentSecretsError && /no allowlist verb/.test(error.message) && /agentsecrets workspace allowlist list/.test(error.message)
      );
      await assert.rejects(() => client.allowlist.add("api.stripe.com"), (error: unknown) =>
        error instanceof AgentSecretsError && /agentsecrets workspace allowlist add api.stripe.com/.test(error.message)
      );
      await assert.rejects(() => client.allowlist.remove("api.stripe.com"), (error: unknown) =>
        error instanceof AgentSecretsError && /agentsecrets workspace allowlist remove api.stripe.com/.test(error.message)
      );
      assert.deepEqual(cli.argvLog(), []);
    } finally {
      cli.cleanup();
    }
  }));

  it("rotation.rotate and generic request fail closed locally without invoking the CLI", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(() => client.rotation.rotate("STRIPE_KEY"), (error: unknown) =>
        error instanceof AgentSecretsError && /not supported/.test(error.message) && /AGENTSECRETS_MCP_ALLOW_WRITES=true/.test(error.message)
      );
      await assert.rejects(() => client.request("GET", "/api/workspaces/"), (error: unknown) =>
        error instanceof AgentSecretsError && /no generic HTTP path verb/.test(error.message)
      );
      assert.deepEqual(cli.argvLog(), []);
    } finally {
      cli.cleanup();
    }
  }));

  it("refuses a project option in local secrets.list instead of silently ignoring it", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(realBridgeResponses);
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(() => client.secrets.list({ project: "proj-1" }), /no project parameter/);
      assert.deepEqual(cli.argvLog(), []);
    } finally {
      cli.cleanup();
    }
  }));

  it("rejects a malformed bridge envelope instead of returning undefined", async () => withCleanEnv(async () => {
    const cli = fakeBridgeCli(() => ({ ok: true, data: { count: 0 } }));
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(() => client.secrets.list(), (error: unknown) =>
        error instanceof AgentSecretsError && /malformed response envelope/.test(error.message)
      );
    } finally {
      cli.cleanup();
    }
  }));
});

describe("cloud management contract (control plane)", () => {
  it("workspace.list calls GET /api/workspaces/", async () => withCleanEnv(async () => {
    const http = mockFetch(() => ({ body: { data: [{ id: "ws-1", name: "personal", type: "personal", role: "owner" }] } }));
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER });
      assert.deepEqual(await client.workspaces.list(), [{ id: "ws-1", name: "personal", type: "personal", role: "owner" }]);
      assert.deepEqual(http.calls(), [{
        method: "GET",
        url: `${CONTROLLER}/api/workspaces/`,
        headers: { "Content-Type": "application/json", Authorization: "Bearer agt_test" },
      }]);
    } finally {
      http.restore();
    }
  }));

  it("secrets.list calls the project-scoped endpoint and drops decrypted values", async () => withCleanEnv(async () => {
    const http = mockFetch(() => ({ body: { data: {
      project_id: "proj-1",
      secrets: [{ id: "s1", key: "STRIPE_KEY", value: "sk_live_MUST_NOT_LEAK", policy: {} }],
    } } }));
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER, project: "proj-1" });
      assert.deepEqual(await client.secrets.list(), [{ key: "STRIPE_KEY", project_id: "proj-1", environment: "development" }]);
      assert.equal(http.calls().length, 1);
      assert.equal(http.calls()[0]?.url, `${CONTROLLER}/api/secrets/proj-1/?environment=development`);
    } finally {
      http.restore();
    }
  }));

  it("secrets.status calls the environment-scoped rotation endpoint", async () => withCleanEnv(async () => {
    const rotation = { key: "STRIPE_KEY", environment: "production", policy: { enabled: true }, versions: [] };
    const http = mockFetch(() => ({ body: { data: rotation } }));
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER, project: "proj-1", environment: "production" });
      assert.deepEqual(await client.secrets.status("STRIPE_KEY"), rotation);
      assert.equal(http.calls()[0]?.url, `${CONTROLLER}/api/secrets/proj-1/production/STRIPE_KEY/rotation/`);
    } finally {
      http.restore();
    }
  }));

  it("allowlist resolves the workspace UUID and calls GET/POST/DELETE allowlist routes", async () => withCleanEnv(async () => {
    const http = mockFetch((call) => {
      if (call.url === `${CONTROLLER}/api/workspaces/`) {
        return { body: { data: [{ id: "ws-uuid-1", name: "personal", type: "personal", role: "owner" }] } };
      }
      if (call.method === "GET") return { body: { data: [{ id: "al-1", domain: "api.stripe.com" }] } };
      return { status: 201, body: { data: [{ id: "al-2", domain: "api.openai.com" }] } };
    });
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER, workspace: "personal" });
      assert.deepEqual(await client.allowlist.list(), [{ domain: "api.stripe.com" }]);
      await client.allowlist.add("api.openai.com");
      await client.allowlist.remove("api.stripe.com");
      assert.deepEqual(http.calls().map((call) => [call.method, call.url, call.body]), [
        ["GET", `${CONTROLLER}/api/workspaces/`, undefined],
        ["GET", `${CONTROLLER}/api/workspaces/ws-uuid-1/allowlist/`, undefined],
        ["GET", `${CONTROLLER}/api/workspaces/`, undefined],
        ["POST", `${CONTROLLER}/api/workspaces/ws-uuid-1/allowlist/`, { domains: ["api.openai.com"] }],
        ["GET", `${CONTROLLER}/api/workspaces/`, undefined],
        ["DELETE", `${CONTROLLER}/api/workspaces/ws-uuid-1/allowlist/api.stripe.com/`, undefined],
      ]);
    } finally {
      http.restore();
    }
  }));

  it("allowlist refuses invalid input and missing or unknown workspaces before mutating", async () => withCleanEnv(async () => {
    const http = mockFetch(() => ({ body: { data: [{ id: "ws-uuid-1", name: "personal", type: "personal" }] } }));
    try {
      const noWorkspace = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER });
      await assert.rejects(() => noWorkspace.allowlist.add("api.stripe.com"), /workspace is required/);
      assert.equal(http.calls().length, 0);

      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER, workspace: "personal" });
      await assert.rejects(() => client.allowlist.add("api.stripe.com/path"), /single domain name/);
      assert.equal(http.calls().length, 0);

      const missing = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER, workspace: "ghost" });
      await assert.rejects(() => missing.allowlist.remove("api.stripe.com"), /was not found on the control plane/);
      assert.equal(http.calls().length, 1);
    } finally {
      http.restore();
    }
  }));

  it("rotation.rotate, workspaces.switch and off-origin request fail closed in cloud mode", async () => withCleanEnv(async () => {
    const http = mockFetch(() => ({ body: { data: {} } }));
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER });
      await assert.rejects(() => client.rotation.rotate("STRIPE_KEY"), AgentSecretsError);
      await assert.rejects(() => client.workspaces.switch("personal"), /not supported in cloud mode/);
      await assert.rejects(() => client.request("GET", "https://evil.test/api/workspaces/"), /must start with '\/api\/'/);
      assert.equal(http.calls().length, 0);
      assert.deepEqual(await client.request("GET", "/api/workspaces/"), {});
      assert.equal(http.calls().length, 1);
    } finally {
      http.restore();
    }
  }));

  it("cloud management requires a project UUID where the control plane is project-scoped", async () => withCleanEnv(async () => {
    const http = mockFetch(() => ({ body: { data: {} } }));
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", controlPlaneUrl: CONTROLLER });
      await assert.rejects(() => client.secrets.list(), /requires a project UUID/);
      await assert.rejects(() => client.secrets.status("STRIPE_KEY"), /requires a project UUID/);
      assert.equal(http.calls().length, 0);
    } finally {
      http.restore();
    }
  }));
});
