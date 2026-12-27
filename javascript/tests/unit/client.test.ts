import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSecrets } from "../../dist/client.js";
import { DEFAULT_RESOLVER_URL } from "../../dist/config.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fakeCli(): { binaryPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "as-sdk-cli-"));
  const binaryPath = join(dir, "agentsecrets");
  writeFileSync(
    binaryPath,
    '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ status_code: 200, headers: {}, body: JSON.stringify({ argv: process.argv.slice(2) }) }));\n'
  );
  chmodSync(binaryPath, 0o755);
  return { binaryPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function withCleanWorkspaceEnv(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.AGENTSECRETS_WORKSPACE;
  delete process.env.AGENTSECRETS_WORKSPACE;
  return fn().finally(() => {
    if (saved === undefined) delete process.env.AGENTSECRETS_WORKSPACE;
    else process.env.AGENTSECRETS_WORKSPACE = saved;
  });
}

describe("AgentSecrets client", () => {
  it("call honors a per-call cloud mode on a local client", async () => {
    const original = globalThis.fetch;
    let seenUrl = "";
    let seenBody = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenBody = String(init?.body ?? "");
      return jsonResponse(200, { status_code: 200, body: '{"ok":true}' });
    }) as typeof globalThis.fetch;
    try {
      const client = new AgentSecrets({ mode: "local", token: "agt_test" });
      const response = await client.call({
        url: "https://api.stripe.com/v1/charges",
        mode: "cloud",
        bearer: "STRIPE_KEY",
      });
      assert.equal(response.statusCode, 200);
      assert.equal(seenUrl, `${DEFAULT_RESOLVER_URL}/v1/resolve`);
      assert.ok(seenBody.includes("{{STRIPE_KEY}}"));
    } finally {
      globalThis.fetch = original;
    }
  });

  it("call honors a per-call local mode on a cloud client and forwards public headers", async () => {
    const cli = fakeCli();
    const original = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return jsonResponse(200, { status_code: 200 });
    }) as typeof globalThis.fetch;
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", binaryPath: cli.binaryPath });
      const response = await client.call<{ argv: string[] }>({
        url: "https://example.com",
        mode: "local",
        headers: { "Content-Type": "application/json" },
      });
      assert.equal(fetchCalls, 0);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().argv, [
        "call", "--url", "https://example.com", "--method", "GET", "--output", "json",
        "--set-header", "Content-Type=application/json", "--token", "agt_test", "--mode", "local",
      ]);
    } finally {
      globalThis.fetch = original;
      cli.cleanup();
    }
  });

  it("withWorkspace scopes cloud calls without calling a nonexistent switch endpoint", () => withCleanWorkspaceEnv(async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    const bodies: Array<{ scope?: { workspace_id?: string } }> = [];
    const headers: Array<Record<string, string>> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { scope?: { workspace_id?: string } });
      headers.push((init?.headers ?? {}) as Record<string, string>);
      return jsonResponse(200, { status_code: 200, body: '{"ok":true}' });
    }) as typeof globalThis.fetch;
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test" });
      const result = await client.withWorkspace("temp", async () => {
        assert.equal(client.config.workspace, undefined);
        await client.call({ url: "https://example.com" });
        return "ok";
      });
      assert.equal(result, "ok");
      assert.equal(client.config.workspace, undefined);
      assert.deepEqual(urls, [`${DEFAULT_RESOLVER_URL}/v1/resolve`]);
      assert.equal(bodies[0]?.scope?.workspace_id, "temp");
      assert.equal(headers[0]?.["X-AS-Workspace-ID"], "temp");
    } finally {
      globalThis.fetch = original;
    }
  }));

  it("withWorkspace restores the configured workspace in cloud mode even when fn throws", () => withCleanWorkspaceEnv(async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return jsonResponse(200, { status_code: 200, body: '{"ok":true}' });
    }) as typeof globalThis.fetch;
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", workspace: "home" });
      await assert.rejects(
        () => client.withWorkspace("temp", async () => {
          await client.call({ url: "https://example.com" });
          throw new Error("boom");
        }),
        /boom/
      );
      assert.equal(client.config.workspace, "home");
      assert.deepEqual(urls, [`${DEFAULT_RESOLVER_URL}/v1/resolve`]);
    } finally {
      globalThis.fetch = original;
    }
  }));

  it("isolates concurrent cloud calls from withWorkspace and withProject scopes", () => withCleanWorkspaceEnv(async () => {
    const original = globalThis.fetch;
    const scopes = new Map<string, { workspace?: string; project?: string }>();
    const headers = new Map<string, string | undefined>();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        target_url: string;
        scope?: { workspace_id?: string; project_id?: string };
      };
      scopes.set(body.target_url, { workspace: body.scope?.workspace_id, project: body.scope?.project_id });
      headers.set(body.target_url, (init?.headers as Record<string, string> | undefined)?.["X-AS-Workspace-ID"]);
      return jsonResponse(200, { status_code: 200, body: '{"ok":true}' });
    }) as typeof globalThis.fetch;
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", workspace: "home", project: "base-project" });
      const inside = client.withWorkspace("temp", async () => {
        entered();
        await gate;
        await client.call({ url: "https://inside.example" });
      });
      await started;
      const outside = client.call({ url: "https://outside.example" });
      release();
      await Promise.all([inside, outside]);

      assert.deepEqual(scopes.get("https://inside.example"), { workspace: "temp", project: "base-project" });
      assert.equal(headers.get("https://inside.example"), "temp");
      assert.deepEqual(scopes.get("https://outside.example"), { workspace: "home", project: "base-project" });
      assert.equal(headers.get("https://outside.example"), "home");

      const insideProject = client.withProject("scoped-project", async () => {
        await client.call({ url: "https://inside-project.example" });
      });
      const outsideProject = client.call({ url: "https://outside-project.example" });
      await Promise.all([insideProject, outsideProject]);
      assert.deepEqual(scopes.get("https://inside-project.example"), { workspace: "home", project: "scoped-project" });
      assert.deepEqual(scopes.get("https://outside-project.example"), { workspace: "home", project: "base-project" });
      assert.equal(client.config.workspace, "home");
      assert.equal(client.config.project, "base-project");
    } finally {
      globalThis.fetch = original;
    }
  }));

  it("workspaces.switch fails closed in cloud mode without contacting the control plane", () => withCleanWorkspaceEnv(async () => {
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return jsonResponse(200, { data: {} });
    }) as typeof globalThis.fetch;
    try {
      const client = new AgentSecrets({ mode: "cloud", token: "agt_test", workspace: "home" });
      await assert.rejects(
        () => client.workspaces.switch("temp"),
        /Workspace switching is not supported in cloud mode/
      );
      assert.equal(client.config.workspace, "home");
      assert.equal(requests, 0);
    } finally {
      globalThis.fetch = original;
    }
  }));
});
