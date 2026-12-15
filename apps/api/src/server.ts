import { createServer } from "node:http";
import { cp, mkdir, readFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { FileStore } from "../../../packages/orchestration/src/store.ts";
import { executeRun } from "../../../packages/orchestration/src/scheduler.ts";
import { chooseStrategy } from "../../../packages/orchestration/src/planner.ts";
import { providerFromEnvironment } from "../../../packages/codex-adapter/src/index.ts";
import { seedPromptVersions } from "../../../packages/prompt-lab/src/index.ts";
import { corsHeaders, createApiSecurityConfig, isAuthorizedApiRequest, MAX_JSON_BODY_BYTES } from "./security.ts";

const port = Number(process.env.PORT ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535");
const security = createApiSecurityConfig();
const dataDir = resolve(process.env.VERISWARM_DATA_DIR ?? "./data");
const webRoot = resolve("apps/web");
const store = new FileStore(join(dataDir, "veriswarm.json"));
const provider = providerFromEnvironment();
await store.load();
await seedPromptVersions(store);

const json = (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, status: number, value: unknown) => { response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...corsHeaders(request, security) }); response.end(JSON.stringify(value)); };
const body = async (request: import("node:http").IncomingMessage): Promise<unknown> => {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) throw new RequestError(413, "Request body is too large");
  let raw = "";
  let bytes = 0;
  for await (const chunk of request) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_JSON_BODY_BYTES) throw new RequestError(413, "Request body is too large");
    raw += chunk;
  }
  if (!raw.trim()) return {};
  try { return JSON.parse(raw) as unknown; } catch { throw new RequestError(400, "Request body must be valid JSON"); }
};
const route = (request: import("node:http").IncomingMessage) => new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringInput(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) throw new RequestError(400, `${field} must be a non-empty string of at most ${maxLength} characters`);
  return value.trim();
}

function safeStaticPath(pathname: string): string | undefined {
  let relativePath: string;
  try { relativePath = decodeURIComponent(pathname === "/" ? "index.html" : pathname.slice(1)); } catch { return undefined; }
  if (!relativePath || relativePath.includes("\0")) return undefined;
  const filePath = resolve(webRoot, relativePath);
  const fromRoot = relative(webRoot, filePath);
  return fromRoot && !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ? filePath : undefined;
}

const server = createServer(async (request, response) => {
  try {
    const url = route(request); const method = request.method ?? "GET";
    if (method === "OPTIONS") { response.writeHead(204, corsHeaders(request, security)); return response.end(); }
    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/health" && !isAuthorizedApiRequest(request, security)) return json(request, response, 401, { error: "Unauthorized" });
    if (method === "GET" && !url.pathname.startsWith("/api/")) {
      const filePath = safeStaticPath(url.pathname);
      if (filePath) {
        try { const content = await readFile(filePath); const type = extname(filePath) === ".html" ? "text/html; charset=utf-8" : extname(filePath) === ".css" ? "text/css; charset=utf-8" : extname(filePath) === ".js" ? "text/javascript; charset=utf-8" : "application/octet-stream"; response.writeHead(200, { "content-type": type }); response.end(content); return; } catch { /* continue to JSON 404 */ }
      }
    }
    if (url.pathname === "/api/health") return json(request, response, 200, { ok: true, provider: provider.constructor.name, now: new Date().toISOString() });
    if (url.pathname === "/api/overview") { const data = store.snapshot(); const strategyDistribution = Object.fromEntries(data.runs.reduce((counts, run) => counts.set(run.strategy, (counts.get(run.strategy) ?? 0) + 1), new Map<string, number>())); const verificationOutcomes = { passed: data.events.filter((event) => event.type === "verification.completed" && event.payload.passed === true).length, failed: data.events.filter((event) => event.type === "verification.completed" && event.payload.passed === false).length }; return json(request, response, 200, { runs: data.runs.length, active: data.runs.filter((run) => ["running", "queued", "verifying", "awaiting_approval"].includes(run.status)).length, completed: data.runs.filter((run) => run.status === "completed").length, failures: data.runs.filter((run) => ["failed", "rejected", "cancelled"].includes(run.status)).length, pendingApprovals: data.approvals.filter((approval) => approval.status === "pending").length, costUsd: data.runs.reduce((sum, run) => sum + (run.metrics?.estimatedCostUsd ?? 0), 0), events: data.events.length, strategyDistribution, verificationOutcomes, provider: provider.constructor.name, demoMode: provider.constructor.name === "MockAgentProvider" }); }
    if (url.pathname === "/api/runs" && method === "GET") return json(request, response, 200, store.snapshot().runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    if (url.pathname === "/api/runs" && method === "POST") {
      const input = await body(request); if (!isRecord(input)) throw new RequestError(400, "Request body must be a JSON object");
      const goal = input.goal === undefined ? "Fix the seeded idempotency regression and verify the repository." : stringInput(input.goal, "goal", 4000);
      const riskScore = input.riskScore === undefined ? 0.35 : Number(input.riskScore);
      if (!Number.isFinite(riskScore) || riskScore < 0 || riskScore > 1) throw new RequestError(400, "riskScore must be a finite number between 0 and 1");
      if (input.requiresApproval !== undefined && typeof input.requiresApproval !== "boolean") throw new RequestError(400, "requiresApproval must be a boolean");
      const run = await store.createRun({ projectId: "veriswarm-demo", goal, workspace: "", status: "created", strategy: chooseStrategy(goal, riskScore, true), riskScore, requiresApproval: input.requiresApproval === true });
      const workspace = join(dataDir, "workspaces", run.id); await mkdir(join(dataDir, "workspaces"), { recursive: true }); await cp(resolve("fixtures/order-service"), workspace, { recursive: true }); const saved = await store.updateRun(run.id, { workspace });
      await store.addEvent({ runId: run.id, type: "run.created", payload: { goal: saved.goal, strategy: saved.strategy, riskScore: saved.riskScore, workspace: "scoped" } }); return json(request, response, 201, saved);
    }
    const match = url.pathname.match(/^\/api\/runs\/([^/]+)(?:\/(events|start|cancel))?$/);
    if (match) {
      const id = match[1]; const data = store.snapshot();
      if (!data.runs.some((run) => run.id === id)) return json(request, response, 404, { error: "Run not found" });
      if (match[2] === "events" && method === "GET") return json(request, response, 200, data.events.filter((event) => event.runId === id));
      if (match[2] === "start" && method === "POST") { void executeRun(store, id, provider).catch(async (error) => { const current = store.snapshot().runs.find((run) => run.id === id); if (current && !["completed", "failed", "rejected", "cancelled"].includes(current.status)) await store.updateRun(id, { status: "failed", error: error instanceof Error ? error.message : String(error) }); }); return json(request, response, 202, { accepted: true, runId: id }); }
      if (match[2] === "cancel" && method === "POST") return json(request, response, 200, await store.cancelRun(id));
      if (match[2]) return json(request, response, 405, { error: "Method not allowed" });
      return json(request, response, 200, { run: data.runs.find((run) => run.id === id), tasks: data.tasks.filter((task) => task.runId === id), events: data.events.filter((event) => event.runId === id), approvals: data.approvals.filter((approval) => approval.runId === id), artifacts: data.artifacts.filter((artifact) => artifact.runId === id) });
    }
    if (url.pathname === "/api/approvals" && method === "GET") return json(request, response, 200, url.searchParams.get("all") === "true" ? store.snapshot().approvals : store.snapshot().approvals.filter((approval) => approval.status === "pending"));
    const approvalMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)$/); if (approvalMatch && method === "POST") { const input = await body(request); if (!isRecord(input) || (input.status !== "approved" && input.status !== "rejected")) throw new RequestError(400, "status must be approved or rejected"); const decidedBy = input.decidedBy === undefined ? "operator" : stringInput(input.decidedBy, "decidedBy", 200); const existing = store.snapshot().approvals.find((item) => item.id === approvalMatch[1]); if (!existing) return json(request, response, 404, { error: "Approval not found" }); if (existing.status !== "pending") return json(request, response, 409, { error: "Approval has already been decided" }); const approval = await store.decideApproval(approvalMatch[1], input.status, decidedBy); await store.addEvent({ runId: approval.runId, taskId: approval.taskId, type: "approval.decided", payload: { approvalId: approval.id, status: approval.status, decidedBy: approval.decidedBy }, dedupeKey: `approval.decided:${approval.id}` }); if (approval.status === "approved") { await store.updateTask(approval.taskId, { status: "pending", requiresApproval: false }); await store.updateRun(approval.runId, { status: "running" }); void executeRun(store, approval.runId, provider).catch(async (error) => { const current = store.snapshot().runs.find((run) => run.id === approval.runId); if (current && !["completed", "failed", "rejected", "cancelled"].includes(current.status)) await store.updateRun(approval.runId, { status: "failed", error: error instanceof Error ? error.message : String(error) }); }); } else { await store.updateTask(approval.taskId, { status: "cancelled" }); await store.updateRun(approval.runId, { status: "rejected" }); } return json(request, response, 200, approval); }
    if (url.pathname === "/api/prompts" && method === "GET") return json(request, response, 200, store.snapshot().promptVersions);
    if (url.pathname === "/api/evaluation" && method === "GET") { try { return json(request, response, 200, JSON.parse(await readFile(resolve("BENCHMARK_REPORT.json"), "utf8"))); } catch { return json(request, response, 200, { dataset: "repository-owned fixtures", comparison: [], qualification: { decision: "inconclusive", reason: "No benchmark report has been generated yet." } }); } }
    if (url.pathname === "/api/showcase/seed" && method === "POST") { if (provider.constructor.name !== "MockAgentProvider") return json(request, response, 409, { error: "Showcase seeding is restricted to the deterministic mock provider." }); const input = await body(request); if (!isRecord(input)) throw new RequestError(400, "Request body must be a JSON object"); const goal = input.goal === undefined ? "Fix the seeded idempotency regression and verify the final repository state." : stringInput(input.goal, "goal", 4000); const riskScore = input.riskScore === undefined ? 0.6 : Number(input.riskScore); if (!Number.isFinite(riskScore) || riskScore < 0 || riskScore > 1) throw new RequestError(400, "riskScore must be a finite number between 0 and 1"); if (input.requiresApproval !== undefined && typeof input.requiresApproval !== "boolean") throw new RequestError(400, "requiresApproval must be a boolean"); const run = await store.createRun({ projectId: "veriswarm-showcase", goal, workspace: "", status: "created", strategy: chooseStrategy(goal, riskScore, true), riskScore, requiresApproval: input.requiresApproval === true }); const workspace = join(dataDir, "workspaces", run.id); await mkdir(join(dataDir, "workspaces"), { recursive: true }); await cp(resolve("fixtures/order-service"), workspace, { recursive: true }); const saved = await store.updateRun(run.id, { workspace }); await store.addEvent({ runId: run.id, type: "showcase.seeded", payload: { provider: "MockAgentProvider", label: "DEMO MODE — DETERMINISTIC MOCK PROVIDER" } }); void executeRun(store, run.id, provider); return json(request, response, 202, saved); }
    return json(request, response, 404, { error: "Not found" });
  } catch (error) { if (error instanceof RequestError) return json(request, response, error.status, { error: error.message }); return json(request, response, 500, { error: error instanceof Error ? error.message : String(error) }); }
});

server.listen(port, security.bindHost, () => console.log(`VeriSwarm API listening on http://${security.bindHost}:${port}`));
