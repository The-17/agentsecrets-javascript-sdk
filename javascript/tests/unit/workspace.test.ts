import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSecrets } from "../../dist/client.js";

interface FakeCliState {
  current: string | null;
  failRestoreTo?: string;
  refuseWrites?: boolean;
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

if (argv[0] === "mcp" && argv[1] === "status") {
  out({ ok: true, data: { workspace: state.current ? { name: state.current } : {} } });
} else if (argv[0] === "mcp" && argv[1] === "workspace.switch") {
  const args = JSON.parse(argv[2] || "{}");
  if (state.refuseWrites) {
    out({ ok: false, error: 'refused: "workspace.switch" mutates state and writes are disabled for agent surfaces' });
  } else if (state.failRestoreTo === args.name) {
    out({ ok: false, error: "workspace " + JSON.stringify(args.name) + " not found" });
  } else {
    state.current = args.name;
    fs.writeFileSync(statePath, JSON.stringify(state));
    out({ ok: true, data: { status: "success", workspace_id: "id-" + args.name, name: args.name } });
  }
} else if (argv[0] === "call") {
  out({ status_code: 200, headers: {}, body: JSON.stringify({ argv, current: state.current }) });
} else {
  out({ ok: false, error: "unknown bridge verb: " + JSON.stringify(argv) });
}
`;

function fakeCli(initial: FakeCliState): FakeCli {
  const dir = mkdtempSync(join(tmpdir(), "as-sdk-ws-"));
  const binaryPath = join(dir, "agentsecrets");
  writeFileSync(binaryPath, cliScript);
  chmodSync(binaryPath, 0o755);
  writeFileSync(join(dir, "state.json"), JSON.stringify(initial));
  writeFileSync(join(dir, "argv.log"), "");
  return {
    binaryPath,
    state: () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as FakeCliState,
    argvLog: () => readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function withCleanWorkspaceEnv(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.AGENTSECRETS_WORKSPACE;
  delete process.env.AGENTSECRETS_WORKSPACE;
  return fn().finally(() => {
    if (saved === undefined) delete process.env.AGENTSECRETS_WORKSPACE;
    else process.env.AGENTSECRETS_WORKSPACE = saved;
  });
}

describe("withWorkspace CLI state", () => {
  it("restores the real pre-existing CLI workspace when config.workspace is unset", () => withCleanWorkspaceEnv(async () => {
    const cli = fakeCli({ current: "home" });
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      assert.equal(client.config.workspace, undefined);

      const result = await client.withWorkspace("temp", async () => {
        assert.equal(client.config.workspace, "temp");
        const response = await client.call<{ argv: string[]; current: string }>({ url: "https://example.com" });
        return response.json();
      });

      assert.equal(result.current, "temp");
      assert.ok(result.argv.includes("--expect-workspace"));
      assert.ok(result.argv.includes("temp"));
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, "home");

      const after = await client.call<{ argv: string[]; current: string }>({ url: "https://example.com" });
      assert.equal(after.json().current, "home");
      assert.ok(!after.json().argv.includes("--expect-workspace"));

      assert.deepEqual(cli.argvLog(), [
        ["mcp", "status", "{}"],
        ["mcp", "workspace.switch", '{"name":"temp"}'],
        ["call", "--url", "https://example.com", "--method", "GET", "--output", "json", "--mode", "local", "--expect-workspace", "temp"],
        ["mcp", "workspace.switch", '{"name":"home"}'],
        ["call", "--url", "https://example.com", "--method", "GET", "--output", "json", "--mode", "local"],
      ]);
    } finally {
      cli.cleanup();
    }
  }));

  it("restores the real pre-existing CLI workspace when fn throws", () => withCleanWorkspaceEnv(async () => {
    const cli = fakeCli({ current: "home" });
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(
        () => client.withWorkspace("temp", async () => { throw new Error("boom"); }),
        /boom/
      );
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, "home");
      assert.deepEqual(cli.argvLog().at(-1), ["mcp", "workspace.switch", '{"name":"home"}']);
    } finally {
      cli.cleanup();
    }
  }));

  it("fails closed when no prior CLI workspace exists", () => withCleanWorkspaceEnv(async () => {
    const cli = fakeCli({ current: null });
    let ran = false;
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(
        () => client.withWorkspace("temp", async () => { ran = true; }),
        /requires an active workspace to restore/
      );
      assert.equal(ran, false);
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, null);
      assert.deepEqual(cli.argvLog(), [["mcp", "status", "{}"]]);
    } finally {
      cli.cleanup();
    }
  }));

  it("reports a failed restore instead of silently leaving the CLI switched", () => withCleanWorkspaceEnv(async () => {
    const cli = fakeCli({ current: "home", failRestoreTo: "home" });
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(
        () => client.withWorkspace("temp", async () => "ok"),
        /failed to restore workspace "home"/
      );
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, "temp");
    } finally {
      cli.cleanup();
    }
  }));

  it("fails closed when the CLI bridge refuses writes", () => withCleanWorkspaceEnv(async () => {
    const cli = fakeCli({ current: "home", refuseWrites: true });
    let ran = false;
    try {
      const client = new AgentSecrets({ mode: "local", binaryPath: cli.binaryPath });
      await assert.rejects(
        () => client.withWorkspace("temp", async () => { ran = true; }),
        /refused: "workspace.switch" mutates state/
      );
      assert.equal(ran, false);
      assert.equal(client.config.workspace, undefined);
      assert.equal(cli.state().current, "home");
      assert.deepEqual(cli.argvLog(), [
        ["mcp", "status", "{}"],
        ["mcp", "workspace.switch", '{"name":"temp"}'],
      ]);
    } finally {
      cli.cleanup();
    }
  }));
});
