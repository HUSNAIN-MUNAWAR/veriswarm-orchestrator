import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentEvent, Artifact, ApprovalRequest, EvaluationRecord, PromptVersion, Run, StoreData, Task } from "../../contracts/src/index.ts";
import { AgentRoleValues, EventSchema, RunSchema, RunStatusValues, StrategyValues, TaskSchema, TaskStatusValues } from "../../contracts/src/index.ts";

const empty: StoreData = { runs: [], tasks: [], events: [], artifacts: [], approvals: [], promptVersions: [], evaluations: [] };

export class FileStore {
  private data: StoreData = structuredClone(empty);
  private loaded = false;
  private persistQueue: Promise<void> = Promise.resolve();
  constructor(private readonly filePath = join(process.cwd(), "data", "veriswarm.json")) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (!isStoreData(parsed)) throw new Error("Persisted store is missing one or more collection arrays");
      this.data = parsed;
    } catch (error) {
      if (isFileNotFound(error)) {
        await this.persist();
      } else {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Unable to load persisted store ${this.filePath}: ${message}`);
      }
    }
    this.loaded = true;
  }
  snapshot(): StoreData { return structuredClone(this.data); }
  async persist(): Promise<void> {
    const payload = JSON.stringify(this.data, null, 2);
    this.persistQueue = this.persistQueue.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(temporaryPath, "wx", 0o600);
        await handle.writeFile(payload, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporaryPath, this.filePath);
      } finally {
        if (handle) await handle.close().catch(() => undefined);
        await unlink(temporaryPath).catch(() => undefined);
      }
    });
    await this.persistQueue;
  }
  async createRun(input: Omit<Run, "id" | "version" | "createdAt" | "updatedAt">): Promise<Run> {
    const now = new Date().toISOString(); const run = RunSchema.parse({ ...input, id: randomUUID(), version: 0, createdAt: now, updatedAt: now });
    this.data.runs.push(run); await this.persist(); return run;
  }
  async updateRun(id: string, patch: Partial<Run>, expectedVersion?: number): Promise<Run> {
    const index = this.data.runs.findIndex((r) => r.id === id); if (index < 0) throw new Error("Run not found");
    const current = this.data.runs[index]; if (expectedVersion !== undefined && current.version !== expectedVersion) throw new Error("Optimistic lock conflict");
    const next = RunSchema.parse({ ...current, ...patch, version: current.version + 1, updatedAt: new Date().toISOString() }); this.data.runs[index] = next; await this.persist(); return next;
  }
  async addTask(input: Omit<Task, "createdAt" | "updatedAt">): Promise<Task> { const now = new Date().toISOString(); const task = TaskSchema.parse({ ...input, createdAt: now, updatedAt: now }); this.data.tasks.push(task); await this.persist(); return task; }
  async updateTask(id: string, patch: Partial<Task>): Promise<Task> { const index = this.data.tasks.findIndex((t) => t.id === id); if (index < 0) throw new Error("Task not found"); const task = TaskSchema.parse({ ...this.data.tasks[index], ...patch, updatedAt: new Date().toISOString() }); this.data.tasks[index] = task; await this.persist(); return task; }
  async addEvent(input: Omit<AgentEvent, "id" | "timestamp" | "hash">): Promise<AgentEvent> {
    if (input.dedupeKey) { const existing = this.data.events.find((event) => event.runId === input.runId && event.dedupeKey === input.dedupeKey); if (existing) return existing; }
    const timestamp = new Date().toISOString(); const body = JSON.stringify({ ...input, timestamp }); const event: AgentEvent = { ...input, id: randomUUID(), timestamp, hash: createHash("sha256").update(body).digest("hex") }; this.data.events.push(event); await this.persist(); return event;
  }
  async addArtifact(input: Omit<Artifact, "id" | "createdAt">): Promise<Artifact> { const artifact = { ...input, id: randomUUID(), createdAt: new Date().toISOString() }; this.data.artifacts.push(artifact); await this.persist(); return artifact; }
  async addApproval(input: Omit<ApprovalRequest, "id">): Promise<ApprovalRequest> { const approval = { ...input, id: randomUUID() }; this.data.approvals.push(approval); await this.persist(); return approval; }
  async decideApproval(id: string, status: "approved" | "rejected", decidedBy: string): Promise<ApprovalRequest> { const approval = this.data.approvals.find((a) => a.id === id); if (!approval) throw new Error("Approval not found"); if (approval.status !== "pending") throw new Error("Approval has already been decided"); approval.status = status; approval.decidedBy = decidedBy; approval.decidedAt = new Date().toISOString(); await this.persist(); return approval; }
  async cancelRun(id: string, reason = "Cancelled by operator"): Promise<Run> { const run = this.data.runs.find((item) => item.id === id); if (!run) throw new Error("Run not found"); if (["completed", "failed", "rejected", "cancelled"].includes(run.status)) return run; const updated = await this.updateRun(id, { status: "cancelled", error: reason }); for (const task of this.data.tasks.filter((item) => item.runId === id && !["completed", "failed", "cancelled", "skipped"].includes(item.status))) await this.updateTask(task.id, { status: "cancelled", error: reason }); await this.addEvent({ runId: id, type: "run.cancelled", payload: { reason }, dedupeKey: "run.cancelled" }); return updated; }
  async addPromptVersion(input: Omit<PromptVersion, "id" | "createdAt">): Promise<PromptVersion> { const version = { ...input, id: randomUUID(), createdAt: new Date().toISOString() }; this.data.promptVersions.push(version); await this.persist(); return version; }
  async addEvaluation(input: Omit<EvaluationRecord, "id" | "createdAt">): Promise<EvaluationRecord> { const evaluation = { ...input, id: randomUUID(), createdAt: new Date().toISOString() }; this.data.evaluations.push(evaluation); await this.persist(); return evaluation; }
}

function isFileNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function isStoreData(value: unknown): value is StoreData {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (!["runs", "tasks", "events", "artifacts", "approvals", "promptVersions", "evaluations"].every((key) => Array.isArray(candidate[key]))) return false;
  const runs = candidate.runs as unknown[];
  const runIds = new Set(runs.filter(isRecord).map((run) => run.id).filter((id): id is string => typeof id === "string"));
  const tasks = candidate.tasks as unknown[];
  const taskIds = new Set(tasks.filter(isRecord).map((task) => task.id).filter((id): id is string => typeof id === "string"));
  return runIds.size === runs.length && taskIds.size === tasks.length && runs.every(isRunRecord)
    && tasks.every((task) => isTaskRecord(task, runIds, taskIds))
    && (candidate.events as unknown[]).every((event) => isEventRecord(event, runIds, taskIds))
    && (candidate.artifacts as unknown[]).every((artifact) => isArtifactRecord(artifact, runIds, taskIds))
    && (candidate.approvals as unknown[]).every((approval) => isApprovalRecord(approval, runIds, taskIds))
    && (candidate.promptVersions as unknown[]).every(isPromptVersionRecord)
    && (candidate.evaluations as unknown[]).every(isEvaluationRecord);
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isString(value: unknown): value is string { return typeof value === "string"; }
function isStringArray(value: unknown): value is string[] { return Array.isArray(value) && value.every(isString); }
function isNonNegativeInteger(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value >= 0; }
function isPositiveInteger(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value > 0; }
function isRunRecord(value: unknown): boolean {
  return isRecord(value) && isString(value.id) && isString(value.projectId) && isString(value.goal) && isString(value.workspace) && RunStatusValues.includes(value.status as Run["status"]) && StrategyValues.includes(value.strategy as Run["strategy"]) && typeof value.riskScore === "number" && Number.isFinite(value.riskScore) && value.riskScore >= 0 && value.riskScore <= 1 && typeof value.requiresApproval === "boolean" && isNonNegativeInteger(value.version) && isString(value.createdAt) && isString(value.updatedAt);
}
function isTaskRecord(value: unknown, runIds: Set<string>, taskIds: Set<string>): boolean {
  return isRecord(value) && isString(value.id) && isString(value.runId) && runIds.has(value.runId) && isString(value.title) && isString(value.description) && AgentRoleValues.includes(value.role as Task["role"]) && TaskStatusValues.includes(value.status as Task["status"]) && isStringArray(value.dependsOn) && value.dependsOn.every((dependency) => taskIds.has(dependency)) && isNonNegativeInteger(value.attempts) && isPositiveInteger(value.maxAttempts) && isString(value.workspace) && typeof value.requiresApproval === "boolean" && isString(value.createdAt) && isString(value.updatedAt);
}
function isEventRecord(value: unknown, runIds: Set<string>, taskIds: Set<string>): boolean {
  return isRecord(value) && isString(value.id) && isString(value.runId) && runIds.has(value.runId) && (value.taskId === undefined || (isString(value.taskId) && taskIds.has(value.taskId))) && isString(value.type) && isString(value.timestamp) && isRecord(value.payload) && isString(value.hash) && (value.dedupeKey === undefined || isString(value.dedupeKey));
}
function isArtifactRecord(value: unknown, runIds: Set<string>, taskIds: Set<string>): boolean {
  return isRecord(value) && isString(value.id) && isString(value.runId) && runIds.has(value.runId) && (value.taskId === undefined || (isString(value.taskId) && taskIds.has(value.taskId))) && isString(value.kind) && isString(value.path) && isString(value.sha256) && isNonNegativeInteger(value.bytes) && isString(value.createdAt);
}
function isApprovalRecord(value: unknown, runIds: Set<string>, taskIds: Set<string>): boolean {
  return isRecord(value) && isString(value.id) && isString(value.runId) && runIds.has(value.runId) && isString(value.taskId) && taskIds.has(value.taskId) && (value.status === "pending" || value.status === "approved" || value.status === "rejected") && isString(value.reason) && (value.decidedBy === undefined || isString(value.decidedBy)) && (value.decidedAt === undefined || isString(value.decidedAt));
}
function isPromptVersionRecord(value: unknown): boolean {
  return isRecord(value) && isString(value.id) && AgentRoleValues.includes(value.role as PromptVersion["role"]) && isPositiveInteger(value.version) && isString(value.content) && (value.parentId === undefined || isString(value.parentId)) && (value.status === "draft" || value.status === "candidate" || value.status === "frozen" || value.status === "rejected") && isStringArray(value.evidence) && isString(value.createdAt);
}
function isEvaluationRecord(value: unknown): boolean {
  return isRecord(value) && isString(value.id) && StrategyValues.includes(value.strategy as EvaluationRecord["strategy"]) && (value.split === "development" || value.split === "held-out") && Array.isArray(value.outcomes) && value.outcomes.every((outcome) => isRecord(outcome) && isString(outcome.caseId) && typeof outcome.success === "boolean" && typeof outcome.reviewed === "boolean" && typeof outcome.costUsd === "number" && Number.isFinite(outcome.costUsd) && typeof outcome.toolCalls === "number" && Number.isFinite(outcome.toolCalls) && typeof outcome.recovered === "boolean") && isString(value.createdAt);
}
