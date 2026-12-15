import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function freePort(): Promise<number> {
  const { createServer } = await import("node:http");
  const probe = createServer();
  await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", () => resolve()); });
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a test port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => { probe.close((error) => error ? reject(error) : resolve()); });
  return port;
}

async function stop(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null) return;
  process.kill();
  await Promise.race([once(process, "exit"), new Promise((resolve) => setTimeout(resolve, 1000))]);
}

test("run endpoints return 404 for an unknown run instead of accepting or fabricating it", async () => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "veriswarm-api-"));
  const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "apps/api/src/server.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), VERISWARM_PROVIDER: "mock", VERISWARM_DATA_DIR: dataDir },
    stdio: "ignore"
  });
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* wait for startup */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (attempt === 49) throw new Error("API did not start");
    }
    for (const request of [
      new Request(`${url}/api/runs/missing`),
      new Request(`${url}/api/runs/missing/events`),
      new Request(`${url}/api/runs/missing/start`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
      new Request(`${url}/api/runs/missing/cancel`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })
    ]) {
      const response = await fetch(request);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "Run not found" });
    }
  } finally {
    await stop(child);
  }
});
