import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildCallArgs } from "../../dist/local.js";
import { resolveConfig } from "../../dist/config.js";
import { credential } from "../../dist/credential.js";

const config = resolveConfig({ mode: "local", token: "agt_test", workspace: "ws1", project: "p1", environment: "production" });

describe("local CLI argv", () => {
  it("uses the structured envelope and explicit mode", () => {
    const args = buildCallArgs({ url: "https://api.stripe.com/v1/charges" }, config);
    assert.ok(args.includes("--output"));
    assert.ok(args.includes("json"));
    assert.ok(args.includes("--mode"));
    assert.ok(args.includes("local"));
    assert.ok(args.includes("--token"));
    assert.ok(args.includes("agt_test"));
  });

  it("forwards plain headers and key names without exposing values", () => {
    const args = buildCallArgs({
      url: "https://api.stripe.com/v1/charges",
      bearer: credential.STRIPE_KEY,
      setHeaders: { "X-Trace-Id": "abc123" },
    }, config);
    assert.ok(args.includes("--set-header"));
    assert.ok(args.includes("X-Trace-Id=abc123"));
    assert.ok(args.includes("--bearer"));
    assert.ok(args.includes("AS_SECRET_STRIPE_KEY"));
    assert.ok(!args.some((a) => a.startsWith("sk_live_")));
  });

  it("passes context assertions", () => {
    const args = buildCallArgs({ url: "https://example.com" }, config);
    assert.ok(args.includes("--expect-workspace"));
    assert.ok(args.includes("ws1"));
    assert.ok(args.includes("--expect-project"));
    assert.ok(args.includes("--expect-env"));
  });

  it("forwards public headers as --set-header alongside setHeaders", () => {
    const args = buildCallArgs({
      url: "https://api.stripe.com/v1/charges",
      headers: { "Content-Type": "application/json", "X-Trace-Id": "abc123" },
      setHeaders: { "X-Trace-Id": "override" },
    }, config);
    const setHeaders: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--set-header" && args[i + 1] !== undefined) setHeaders.push(args[i + 1]!);
    }
    assert.deepEqual(setHeaders, ["Content-Type=application/json", "X-Trace-Id=override"]);
  });
});
