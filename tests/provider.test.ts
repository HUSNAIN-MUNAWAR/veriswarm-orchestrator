import test from "node:test";
import assert from "node:assert/strict";
import { MockAgentProvider, providerFromEnvironment } from "../packages/codex-adapter/src/index.ts";

function withEnvironment<T>(values: Record<string, string | undefined>, action: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("provider selection is explicit in production and rejects typos", () => {
  withEnvironment({ VERISWARM_PROVIDER: undefined, NODE_ENV: "production", VERISWARM_ENV: undefined }, () => assert.throws(() => providerFromEnvironment(), /must be explicitly set/));
  withEnvironment({ VERISWARM_PROVIDER: "not-a-provider", NODE_ENV: undefined, VERISWARM_ENV: undefined }, () => assert.throws(() => providerFromEnvironment(), /Unsupported VERISWARM_PROVIDER/));
  withEnvironment({ VERISWARM_PROVIDER: "mock", NODE_ENV: undefined, VERISWARM_ENV: undefined }, () => assert.ok(providerFromEnvironment() instanceof MockAgentProvider));
  withEnvironment({ VERISWARM_PROVIDER: "mock", NODE_ENV: "production", VERISWARM_ENV: undefined }, () => assert.throws(() => providerFromEnvironment(), /Unsupported VERISWARM_PROVIDER/));
});
