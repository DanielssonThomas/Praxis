import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { ApprovalError } from "@praxis/approvals";
import type { TaskDelegation } from "@praxis/approvals";
import { contractVersion, sessionIdSchema, taskIdSchema, workspaceIdSchema } from "@praxis/contracts";
import type { RuntimeSessionSnapshot, SessionId, TaskId } from "@praxis/contracts";
import { HermesKanban } from "@praxis/kanban";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { parseSettings, readSettings, settingsPath, type ProjectPreparationMode, type Settings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { z } from "zod";
import { confirmedTaskApproval, delegationRequest } from "./task-approval.js";
import { prepareProject, stoppedReadiness } from "./project-preparation/index.js";
import { workerBrowserDirectory } from "./project-preparation/browser.js";
import { verifyWorkerApplication } from "./worker-application/index.js";
import {
  alreadyRemoved, inspectWorktreeRetention, prepareWorkerWorktree, removeWorkerWorktree,
  resolveWorkerBase, verifyWorkerPreparation, workerApplicationGitState, workerApplicationSource, workerRootFor,
} from "./worker-worktree-git.js";

const checkoutId = z.string().regex(/^checkout_[a-f0-9-]{36}$/);
const repositoryId = z.string().regex(/^repository_[a-f0-9-]{36}$/);
const portablePath = z.string().max(250).regex(/^[^\u0000-\u001f:\\/]+(?:\/[^\u0000-\u001f:\\/]+)*$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const enrollmentSchema = z.strictObject({
  taskId: taskIdSchema, sessionId: sessionIdSchema, workspaceId: workspaceIdSchema, repositoryId, checkoutId,
  base: z.string().min(1).max(256), assignee: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  brief: z.string().trim().min(1).max(12_000), ownedPaths: z.array(portablePath).min(1).max(32),
});
const configSchema = z.strictObject({ schemaVersion: z.literal(1), assignments: z.array(enrollmentSchema).max(64) })
  .refine(({ assignments }) => new Set(assignments.map(({ taskId }) => taskId)).size === assignments.length);
type Request = Parameters<TaskDelegation["preview"]>[0];
type Enrollment = z.infer<typeof enrollmentSchema>;
type Grants = z.infer<typeof mcpAuthoritySchema>["grants"];
type Allocation = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];
type Stored = NonNullable<ReturnType<OperationalStore["workerWorktrees"]["find"]>>;
type NativeEvidence = Awaited<ReturnType<HermesKanban["observePreparedWorktree"]>>;

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invalidated = () => new ApprovalError("invalidated", "The approved Hermes worktree scope changed. A new request is required.");
const uncertain = () => new Error("The transferred Hermes task could not be verified. See Overview for its retained worktree.");
function mayBeAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function scope(record: Allocation) {
  return { key: record.id, path: record.path, assignee: record.assignee, taskId: record.native?.taskId };
}

function snapshot(record: Allocation, evidence?: NativeEvidence): RuntimeSessionSnapshot {
  const status = record.retention === "unverified" && record.dispatch !== "settled"
    ? undefined : evidence?.status ?? record.native?.status;
  const native = evidence ?? record.native;
  return {
    schemaVersion: contractVersion, taskId: record.taskId, sessionId: record.sessionId,
    status: status === "running" ? "running" : status === "ready" || status === "todo" ? "queued"
      : status === "review" || status === "blocked" ? "waiting_for_approval"
      : native?.outcome === "completed" ? "completed" : native?.outcome === "failed" ? "failed" : "unknown",
    output: { availability: "unavailable", reason: "Open the native Hermes Kanban card for its output." },
  };
}

export class HermesWorktreeService implements TaskDelegation {
  private readonly store: OperationalStore;
  private readonly lifecycle: OperationalStore["workerWorktrees"];
  private scanning?: ReturnType<HermesWorktreeService["observe"]>;

  constructor(private readonly file: string, private readonly authorityFile: string, private readonly database: string,
    private readonly operatorDigest: string, private readonly board: HermesKanban) {
    this.store = new OperationalStore(database);
    this.lifecycle = this.store.workerWorktrees;
  }

  close() { this.store.close(); }

  private parseEnrollment(taskId: TaskId, content: string) {
    return configSchema.parse(JSON.parse(content)).assignments.find((item) => item.taskId === taskId);
  }

  private async enrollment(taskId: TaskId) {
    try {
      const info = await lstat(this.file);
      if (!info.isFile() || info.size > 64 * 1024) throw invalidated();
      return this.parseEnrollment(taskId, await readFile(this.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw invalidated();
    }
  }

  private readGrants(content: string) {
    const authority = mcpAuthoritySchema.parse(JSON.parse(content));
    if (resolve(authority.database) !== this.database || authority.grants.some(({ tokenDigest }) => tokenDigest === this.operatorDigest)) {
      throw invalidated();
    }
    return authority.grants;
  }

  private async grants() {
    return this.readGrants(await readFile(this.authorityFile, "utf8"));
  }

  private verifyGrant(request: Request, taskId: TaskId, sessionId: SessionId, grants: Grants) {
    if (!grants.some((grant) => grant.principalId === request.actorId &&
        grant.taskIds.includes(taskId) && grant.actionKinds.includes("task.delegate")) ||
        grants.some(({ sessions }) => sessions.some(({ assignment }) => assignment &&
          (assignment.taskId === taskId || assignment.sessionId === sessionId)))) throw invalidated();
  }

  private selectedCheckout({ workspaceId, repositoryId, checkoutId }: Enrollment) {
    const workspace = this.store.workspaces.requireSelected(workspaceId);
    const checkout = this.store.workspaces.registeredCheckout(workspaceId, repositoryId, checkoutId);
    if (!checkout?.repositoryAnchor || !checkout.checkoutAnchor) throw invalidated();
    return { workspaceRoot: workspace.root, identity: { path: checkout.path, repositoryAnchor: checkout.repositoryAnchor,
      checkoutAnchor: checkout.checkoutAnchor, checkoutRootAnchor: checkout.checkoutRootAnchor } };
  }

  async applies(request: Request): Promise<boolean> {
    return request.action.kind === "task.delegate" && request.action.target.kind === "task" &&
      await this.enrollment(request.action.target.id) !== undefined;
  }

  private admittedScope(request: Request, taskId: TaskId, enrollment: Enrollment | undefined, grants: Grants, settings: Settings | undefined) {
    const recorded = delegationRequest(this.store, request.requestId);
    const task = this.store.getTask(taskId);
    const session = enrollment && this.store.getSession(enrollment.sessionId);
    if (!recorded || fingerprint(recorded) !== fingerprint(request) ||
        !enrollment || !task || session?.taskId !== taskId) throw invalidated();
    this.verifyGrant(request, taskId, session.id, grants);
    const mode: ProjectPreparationMode = settings?.projectPreparation ?? "on_demand";
    return { enrollment, task, session, ...this.selectedCheckout(enrollment), mode,
      applicationCapacity: settings?.workerApplicationCapacity ?? 2 };
  }

  private async admit(request: Request) {
    if (request.action.kind !== "task.delegate" || request.action.target.kind !== "task") throw invalidated();
    const taskId = request.action.target.id;
    const [enrollment, grants, settings] = await Promise.all([
      this.enrollment(taskId), this.grants(), readSettings(settingsPath()).catch(() => undefined),
    ]);
    return this.admittedScope(request, taskId, enrollment, grants, settings);
  }

  private finalAdmission(request: Request, taskId: TaskId) {
    const entry = lstatSync(this.file);
    if (!entry.isFile() || entry.size > 64 * 1024) throw invalidated();
    const enrollment = this.parseEnrollment(taskId, readFileSync(this.file, "utf8"));
    const grants = this.readGrants(readFileSync(this.authorityFile, "utf8"));
    let settings;
    try { settings = parseSettings(JSON.parse(readFileSync(settingsPath(), "utf8"))); }
    catch { /* Match the admission defaults for missing or invalid optional settings. */ }
    return this.admittedScope(request, taskId, enrollment, grants, settings);
  }

  private async plan(request: Request) {
    const admission = await this.admit(request);
    const { enrollment, task, session, identity, workspaceRoot } = admission;
    const { workspaceId, repositoryId, checkoutId, base } = enrollment;
    const [revision, worktreeRoot, supported] = await Promise.all([
      resolveWorkerBase(identity, base), workerRootFor(workspaceRoot), this.board.supportsPreparedWorktrees(),
    ]);
    if (!supported) throw invalidated();
    const source = {
      workspaceId, repositoryId, checkoutId, ...identity, base, revision,
      workspaceRoot, worktreeRoot: worktreeRoot.path, worktreeRootAnchor: worktreeRoot.anchor,
    };
    const board = this.board.worktreeBoard;
    const scopeDigest = fingerprint(["hermes-worktree", request, enrollment, task, session, source, board,
      admission.mode, admission.applicationCapacity]);
    const id = "worker_" + fingerprint([request.requestId, session.id]);
    return { admission, enrollment, task, session, source, board, scopeDigest, id };
  }

  async preview(request: Request): Promise<string | undefined> {
    try { return (await this.plan(request)).scopeDigest; } catch { return undefined; }
  }

  private approval(request: Request, scopeDigest: string) {
    if (!confirmedTaskApproval(this.store, request.requestId, scopeDigest)) throw invalidated();
  }

  async execute(request: Request, expected: string): Promise<RuntimeSessionSnapshot> {
    const plan = await this.plan(request).catch(() => { throw invalidated(); });
    if (plan.scopeDigest !== expected) throw invalidated();
    this.approval(request, expected);
    const record: Allocation = {
      schemaVersion: 1, id: plan.id, requestId: request.requestId, taskId: plan.task.id, sessionId: plan.session.id,
      source: plan.source, scopeDigest: expected, board: plan.board, assignee: plan.enrollment.assignee,
      path: join(plan.source.worktreeRoot, plan.id), branch: "praxis/worker/" + plan.id.slice(7),
      ownerPid: process.pid, preparation: "preparing", dispatch: "unsubmitted", retention: "active",
    };
    if (!this.lifecycle.reserve(record)) throw invalidated();
    let state = this.lifecycle.find(record.id);
    if (!state) throw uncertain();
    try {
      const staged = await prepareWorkerWorktree(record);
      const allocated = this.lifecycle.advance(state, { staged });
      if (!allocated) throw uncertain();
      state = allocated;
      const reauthorize = async () => {
        const admitted = await this.admit(request).catch(() => { throw invalidated(); });
        if (fingerprint(admitted) !== fingerprint(plan.admission)) throw invalidated();
        this.approval(request, expected);
      };
      let checkedClean = false;
      const readiness = await prepareProject({
        checkout: record.path, workspace: record.source.workspaceRoot, revision: record.source.revision, mode: plan.admission.mode,
        runApplication: (authorize, budget, progress) => verifyWorkerApplication({
          lifecycle: this.lifecycle, workerId: record.id, capacity: plan.admission.applicationCapacity,
          stage: "pre_assignment", authorize, budget, progress,
        }),
      }, async () => {
        await verifyWorkerPreparation(allocated.record);
        if (!checkedClean) {
          if (await inspectWorktreeRetention(allocated.record) !== "clean") throw invalidated();
          checkedClean = true;
        }
        await reauthorize();
      }, (progress) => {
        if (!state) throw uncertain();
        const updated = this.lifecycle.advance(state, { projectReadiness: progress });
        if (!updated) throw uncertain();
        state = updated;
      });
      if (readiness.status === "failed" || readiness.status === "interrupted") {
        throw new Error("The declared project preparation failed.");
      }
      const prepared = this.lifecycle.advance(state, { preparation: "ready" });
      if (!prepared) throw uncertain();
      state = prepared;
      const current = await this.plan(request).catch(() => { throw invalidated(); });
      if (current.scopeDigest !== expected) throw invalidated();
      await reauthorize();
      const application = readiness.application;
      if (application) {
        try {
          if (application.status === "passed") {
            const latest = await workerApplicationSource(state.record, "pre_assignment");
            if (latest.fingerprint !== application.sourceIdentity) throw invalidated();
          } else {
            await workerApplicationGitState(state.record, "pre_assignment");
          }
        } catch {
          const detail = "The approved worker source changed before dispatch. The checkout and prior evidence were preserved.";
          const interrupted = this.lifecycle.advance(state, { projectReadiness: {
            ...readiness, status: "interrupted", detail, application: { ...application, status: "interrupted", detail },
            phases: readiness.phases.map((phase) => phase.id === "verification" ? { ...phase, status: "failed", detail } : phase),
          } });
          if (interrupted) state = interrupted;
          throw invalidated();
        }
      } else await verifyWorkerPreparation(state.record);
      try {
        if (fingerprint(this.finalAdmission(request, record.taskId)) !== fingerprint(plan.admission)) throw invalidated();
        this.approval(request, expected);
      } catch { throw invalidated(); }
      const submitting = this.lifecycle.advance(state, { dispatch: "submitting" });
      if (!submitting) throw invalidated();
      state = submitting;
      const brief = [
        plan.enrollment.brief, "Approved source revision: " + record.source.revision,
        ...(readiness.phases.some(({ id, status }) => id === "browser" && status === "completed")
          ? ["For Playwright commands, set PLAYWRIGHT_BROWSERS_PATH to " + join(record.path, workerBrowserDirectory)] : []),
        "Use the prepared checkout. Edit only the approved paths:",
        ...plan.enrollment.ownedPaths.map((path) => "- " + path),
      ].join("\n");
      const receipt = await this.board.submitPreparedWorktree(scope(record), plan.task.title, brief);
      const queued = this.lifecycle.advance(state, { dispatch: "queued", native: receipt });
      if (!queued) throw uncertain();
      return snapshot(queued.record);
    } catch (error) {
      if (state.record.dispatch === "submitting") {
        this.lifecycle.advance(state, { dispatch: "uncertain", retention: "unverified" });
        throw uncertain();
      }
      const projectReadiness = state.record.projectReadiness;
      this.lifecycle.advance(state, { preparation: "interrupted", retention: "unverified",
        ...(projectReadiness?.status === "preparing"
          ? { projectReadiness: stoppedReadiness(projectReadiness, "interrupted",
            "Project preparation was interrupted. Start a newly authorized worker session for a fresh checkout.") } : {}) });
      if (error instanceof ApprovalError) throw error;
      throw new Error("Praxis could not prepare the approved worktree. See Overview for the retained allocation.");
    }
  }

  list() {
    return this.scanning ??= this.observe().finally(() => { this.scanning = undefined; });
  }

  private async observe() {
    const grants = await this.grants();
    const rows = [];
    for (const initial of this.lifecycle.list()) {
      const prior = initial.record;
      const request = this.store.getEvent(prior.requestId);
      if (request?.details?.type !== "action_request") continue;
      const { actorId } = request.details;
      if (!grants.some((grant) => grant.principalId === actorId &&
            grant.taskIds.includes(prior.taskId) && grant.actionKinds.includes("task.delegate"))) continue;
      const observed = await this.reconcile(initial);
      const record = observed.record;
      rows.push({ taskId: record.taskId, sessionId: record.sessionId, snapshot: snapshot(record), worktree: {
        preparation: record.preparation, retention: record.retention, revision: record.source.revision, branch: record.branch,
        projectReadiness: record.projectReadiness,
      } });
    }
    return rows;
  }

  private async reconcile(initial: Stored): Promise<Stored> {
    let state = initial;
    const save = (change: Parameters<typeof this.lifecycle.advance>[1]) => {
      if (Object.entries(change).every(([key, value]) => JSON.stringify(state.record[key as keyof Allocation]) === JSON.stringify(value))) return true;
      const updated = this.lifecycle.advance(state, change);
      state = updated ?? this.lifecycle.find(state.record.id) ?? state;
      return updated !== undefined;
    };
    const record = initial.record;
    if (record.retention === "removed" || record.board !== this.board.worktreeBoard) return state;
    if (record.retention === "removing") {
      if (!mayBeAlive(record.ownerPid)) {
        save({ retention: await alreadyRemoved(record).catch(() => false) ? "removed" : "unverified" });
      }
      return state;
    }
    if (record.preparation === "preparing") {
      if (mayBeAlive(record.ownerPid)) return state;
      const staged = await verifyWorkerPreparation(record).catch(() => undefined);
      const projectReadiness = record.projectReadiness;
      save({ preparation: staged && !projectReadiness ? "ready" : "interrupted", retention: "unverified", staged,
        ...(projectReadiness?.status === "preparing"
          ? { projectReadiness: stoppedReadiness(projectReadiness, "interrupted",
            "The previous owner stopped during preparation. Start a newly authorized worker session for a fresh checkout.") } : {}) });
      return state;
    }
    if (record.dispatch === "unsubmitted") {
      if (!mayBeAlive(record.ownerPid)) save({ retention: "unverified" });
      return state;
    }
    if (record.dispatch === "submitting" && mayBeAlive(record.ownerPid)) return state;

    const observed = await this.board.observePreparedWorktree(scope(record));
    if (!observed) {
      save({ retention: "unverified" });
      return state;
    }
    const { release, ...native } = observed;
    const settled = ["done", "archived"].includes(native.status);
    const retention = native.status === "review" ? "review"
      : !settled ? "active" : record.retention === "active" ? "review" : record.retention;
    if (!save({ native, dispatch: settled ? "settled" : "queued", retention })) return state;
    if (!release || native.outcome !== "completed" || !record.staged || this.lifecycle.applications.preventsCleanup(record.id)) return state;
    try {
      const checkout = this.store.workspaces.registeredCheckout(record.source.workspaceId, record.source.repositoryId, record.source.checkoutId);
      if (checkout?.path !== record.source.path) throw new Error("The source checkout registration changed.");
      const retention = await inspectWorktreeRetention(record);
      if (retention !== "clean") {
        save({ retention });
        return state;
      }
      const cleanup = this.lifecycle.advance(state, { retention: "removing", ownerPid: process.pid });
      if (!cleanup) return this.lifecycle.find(state.record.id) ?? state;
      state = cleanup;
      await removeWorkerWorktree(state.record, async () => {
        const fresh = await this.board.observePreparedWorktree(scope(state.record));
        return Boolean(fresh?.release && fresh.taskId === observed.taskId && fresh.runId === observed.runId);
      });
      save({ retention: "removed" });
    } catch { save({ retention: "unverified" }); }
    return state;
  }
}

export async function hermesWorktreesFromEnv() {
  const { PRAXIS_HERMES_WORKTREES_FILE: file, PRAXIS_MCP_CONFIG_FILE: authorityFile, PRAXIS_OPERATOR_TOKEN_DIGEST: operatorDigest,
    PRAXIS_KANBAN_HERMES_HOME: home, PRAXIS_KANBAN_HERMES_RUNTIME_HOME: runtimeHome, PRAXIS_KANBAN_BOARD: board,
    PRAXIS_KANBAN_HERMES_RELEASE_ROOT: releaseRoot } = process.env;
  if (!file || !isAbsolute(file) || !authorityFile || !operatorDigest || !home) return;
  const { database } = mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  const kanban = new HermesKanban({ executable: process.env.PRAXIS_KANBAN_HERMES_BIN ?? "hermes", home, runtimeHome, board, releaseRoot });
  return new HermesWorktreeService(resolve(file), resolve(authorityFile), resolve(database), operatorDigest, kanban);
}
