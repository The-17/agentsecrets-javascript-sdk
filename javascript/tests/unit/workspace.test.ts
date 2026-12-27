import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSecrets } from "../../dist/client.js";

interface FakeWorkspace {
  id: string;
  name: string;
  type?: string;
}

interface FakeCliState {
  current: string | null;
  workspaces: FakeWorkspace[];
}

interface FakeCli {
  binaryPath: string;
  state: () => FakeCliState;
  argvLog: () => string[][];
  cleanup: () => void;
}

const cliScript = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const dir = __dirname;
const statePath = path.join(dir, "state.json");
const logPath = path.join(dir, "argv.log");
fs.appendFileSync(logPath, JSON.stringify(argv) + "\\n");
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
function out(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const envWorkspace = process.env.AGENTSECRETS_WORKSPACE ?? null;
const effectiveWorkspace = envWorkspace ?? state.current;

if (argv[0] === "mcp" && argv[1] === "status") {
  out({ ok: true, data: { workspace: effectiveWorkspace ? { name: effectiveWorkspace } : {} } });
} else if (argv[0] === "mcp" && argv[1] === "workspace.list") {
  out({ ok: true, data: { workspaces: state.workspaces.map((ws) => ({ ...ws, selected: ws.name === state.current })) } });
} else if (argv[0] === "mcp" && argv[1] === "workspace.switch") {
  const args = JSON.parse(argv[2] || "{}");
  state.current = args.name;
  fs.writeFileSync(statePath, JSON.stringify(state));
  out({ ok: true, data: { status: "success", workspace_id: "id-" + args.name, name: args.name } });
} else if (argv[0] === "call") {
  out({
    status_code: 200,
    headers: {},
    body: JSON.stringify({
      argv,
      effectiveWorkspace,
      globalWorkspace: state.current,
      envWorkspace,
      envEnvironment: process.env.AGENTSECRETS_ENV ?? null,
    }),
  });
} else {
  out({ ok: false, error: "unknown bridge verb: " + JSON.stringify(argv) });
}
`;

const defaultWorkspaces: FakeWorkspace[] = [
  { id: "id-home", name: "home", type: "team" },
  { id: "id-temp", name: "temp", type: "team" },
  { id: "id-personal", name: "personal", type: "personal" },
  { id: "id-ambient", name: "ambient", type: "team" },
];

function fakeCli(initial: Partial<FakeCliState> = {}): FakeCli {
  const dir = mkdtempSync(join(tmpdir(), "as-sdk-ws-"));
  const binaryPath = join(dir, "agentsecrets");
  writeFileSync(binaryPath, cliScript);
  chmodSync(binaryPath, 0o755);
  const state: FakeCliState = {
    current: initial.current === undefined ? "home" : initial.current,
    workspaces: initial.workspaces ?? defaultWorkspaces,
  };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "argv.log"), "");
  return {
    binaryPath,
    state: () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as FakeCliState,
    argvLog: () => readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function withCleanEnv(fn: () => Promise<void>): Promise<void> {
  const savedWorkspace = process.env.AGENTSECRETS_WORKSPACE;
  const savedEnv = process.env.AGENTSECRETS_ENV;
  delete process.env.AGENTSECRETS_WORKSPACE;
  delete process.env.AGENTSECRETS_ENV;
  return fn().finally(() => {
    if (savedWorkspace === undefined) delete process.env.AGENTSECRETS_WORKSPACE;
    else process.env.AGENTSECRETS_WORKSPACE = savedWorkspace;
    if (savedEnv === undefined) delete process.env.AGENTSECRETS_ENV;
    else process.env.AGENTSECRETS_ENV = savedEnv;
  });
}

interface CallBody {
  argv: string[];
  effectiveWorkspace: string | null;
  globalWorkspace: string | null;
  envWorkspace: string | null;
  envEnvironment: string | null;
}

describe("withWorkspace scoping", () => {
  it("scopes calls through the per-process env override without mutating global CLI state", () => withCleanEnv(async () => {
    const cli = fakeCli();
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.equal(client.config.workspace, undefined);

      const inside = await client.withWorkspace("temp", async () => {
        assert.equal(client.config.workspace, undefined);
        const response = await client.call<CallBody>({ url: "https://example.com" });
        return response.json();
      });

      assert.equal(inside.effectiveWorkspace, "temp");
      assert.equal(inside.globalWorkspace, "home");
      assert.ok(inside.argv.includes("--expect-workspace"));
      assert.ok(inside.argv.includes("temp"));
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, "home");

      const after = await client.withWorkspace("home", async () => {
        const response = await client.call<CallBody>({ url: "https://example.com" });
        return response.json();
      });
      assert.equal(after.effectiveWorkspace, "home");

      const noSwitch = cli.argvLog().some((args) => args[0] === "mcp" && args[1] === "workspace.switch");
      assert.equal(noSwitch, false);
    } finally {
      cli.cleanup();
    }
  }));

  it("does not let ambient AGENTSECRETS_WORKSPACE override an active withWorkspace scope", () => withCleanEnv(async () => {
    process.env.AGENTSECRETS_WORKSPACE = "ambient";
    const cli = fakeCli();
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.equal(client.config.workspace, "ambient");

      const outsideBefore = await client.call<CallBody>({ url: "https://example.com" });
      assert.equal(outsideBefore.json().effectiveWorkspace, "ambient");

      const inside = await client.withWorkspace("temp", async () => {
        const response = await client.call<CallBody>({ url: "https://example.com" });
        return response.json();
      });
      assert.equal(inside.effectiveWorkspace, "temp");
      assert.equal(inside.envWorkspace, "temp");

      const outsideAfter = await client.call<CallBody>({ url: "https://example.com" });
      assert.equal(outsideAfter.json().effectiveWorkspace, "ambient");
      assert.equal(cli.state().current, "home");
    } finally {
      cli.cleanup();
    }
  }));

  it("restores the outer scope when fn throws", () => withCleanEnv(async () => {
    const cli = fakeCli();
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(
        () => client.withWorkspace("temp", async () => { throw new Error("boom"); }),
        /boom/
      );
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, "home");
      const after = await client.call<CallBody>({ url: "https://example.com" });
      assert.equal(after.json().effectiveWorkspace, "home");
      assert.equal(after.json().envWorkspace, null);
    } finally {
      cli.cleanup();
    }
  }));

  it("fails closed on an unknown workspace before running fn", () => withCleanEnv(async () => {
    const cli = fakeCli();
    let ran = false;
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(
        () => client.withWorkspace("missing", async () => { ran = true; }),
        /workspace "missing" not found/
      );
      assert.equal(ran, false);
      assert.equal(cli.state().current, "home");
    } finally {
      cli.cleanup();
    }
  }));

  it("resolves the personal workspace by type", () => withCleanEnv(async () => {
    const cli = fakeCli();
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      const result = await client.withWorkspace("personal", async () => {
        const response = await client.call<CallBody>({ url: "https://example.com" });
        return response.json();
      });
      assert.equal(result.effectiveWorkspace, "personal");
    } finally {
      cli.cleanup();
    }
  }));

  it("isolates concurrent calls from a scoped call on the same client", () => withCleanEnv(async () => {
    const cli = fakeCli();
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });

      const insidePromise = client.withWorkspace("temp", async () => {
        entered();
        await gate;
        const response = await client.call<CallBody>({ url: "https://example.com" });
        return response.json();
      });

      await started;
      const outsidePromise = client.call<CallBody>({ url: "https://example.com", environment: "staging" });
      release();

      const [inside, outside] = await Promise.all([insidePromise, outsidePromise]);
      assert.equal(inside.effectiveWorkspace, "temp");
      assert.equal(outside.json().effectiveWorkspace, "home");
    } finally {
      cli.cleanup();
    }
  }));
});
