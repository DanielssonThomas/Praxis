import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import type { ForecastSample, TicketForecast } from "@praxis/contracts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { z } from "zod";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { reviewedWorkerMessageText } from "@praxis/hermes-runtime";
import { OperationalStore } from "@praxis/state";
import {
  importTargetSchema, operatorForecastEditSchema, ticketIntakeRequestSchema, workspaceIdSchema,
  type ImportTarget, type WorkspaceId,
} from "@praxis/contracts";
import { githubIssueProviderFromEnv, HermesKanban, KanbanBoard, KanbanError, TicketIntake } from "./index.js";
import type { VerifyJiraImport } from "./models/kanban.model.js";
import type { EstimateSection, ExecutionReader, BoardKeys } from "./models/http.model.js";
export type { EstimateSection } from "./models/http.model.js";

const endpoint = "/api/kanban";
const forecastEndpoint = `${endpoint}/forecast`;
const linkEndpoint = `${endpoint}/link`;
const intakeEndpoint = `${endpoint}/intake`;
const previewEndpoint = `${endpoint}/import-preview`;
const recoveryEndpoint = `${endpoint}/intake-recovery`;
const executionEndpoint = `${endpoint}/execution`;
const ticketRun = { workspaceId: workspaceIdSchema, board: z.string().regex(/^[a-f0-9]{64}$/),
  nativeId: z.string().regex(/^t_[a-f0-9]{8,64}$/), runId: z.string().regex(/^[1-9][0-9]{0,18}$/) };
const executionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...ticketRun, kind: z.literal("preview"), attempt: z.int().positive() }),
  z.strictObject({ ...ticketRun, kind: z.literal("retry") }),
  z.strictObject({ ...ticketRun, kind: z.literal("open_preview") }),
  z.strictObject({ ...ticketRun, kind: z.literal("close_preview"), previewId: z.string().uuid() }),
  z.strictObject({ ...ticketRun, kind: z.literal("archive"), submissionId: z.string().uuid() }),
  z.strictObject({ ...ticketRun, kind: z.literal("release_merged"), submissionId: z.string().uuid(),
    mergeCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    destinationRef: z.string().max(255).regex(/^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]+$/) }),
  z.strictObject({ ...ticketRun, kind: z.literal("stop"), submissionId: z.string().uuid() }),
  z.strictObject({ ...ticketRun, kind: z.literal("message"), submissionId: z.string().uuid(), message: reviewedWorkerMessageText }),
]);
export type TicketExecutionRequest = z.infer<typeof executionSchema>;
const recoverySchema = z.strictObject({
  action: z.literal("recover"),
  workspaceId: workspaceIdSchema,
  requestId: ticketIntakeRequestSchema.shape.requestId,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const firstTicketRecoverySchema = z.strictObject({ action: z.literal("resume_first_ticket"), workspaceId: workspaceIdSchema });

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}
type Comparison = { forecast: TicketForecast | undefined; sample?: ForecastSample | null };
export type EstimateReader = (store: OperationalStore, identity: { board: string; cardId: string }, bound: boolean,
  comparableCards: () => string[], attribution?: ReturnType<typeof nativeDimensions>,
  comparisons?: Map<string, Comparison>) => EstimateSection[];

function managedCards(store: OperationalStore, board: string, selected?: WorkspaceId) {
  type Record = ReturnType<typeof store.workerWorktrees.list>[number]["record"];
  let byCard: Map<string, Record | null> | undefined;
  return (cardId: string) => {
    if (!byCard) {
      byCard = new Map();
      for (const { record } of store.workerWorktrees.list()) {
        if (record.board !== board || record.source.workspaceId !== selected || !record.native) continue;
        const id = record.native.taskId;
        // Ambiguous ownership cannot supply planning assumptions.
        byCard.set(id, byCard.has(id) ? null : record);
      }
    }
    return byCard.get(cardId);
  };
}

function nativeDimensions(store: OperationalStore, reader: BoardKeys, cardId: string, selected: WorkspaceId,
  lookup: ReturnType<typeof managedCards>) {
  const intake = store.ticketIntake.confirmedSource(reader.intakeBoard, cardId, selected);
  if (intake) {
    const profile = store.managerDelegations.profile(selected);
    const repositories = store.workspaces.repositoriesFor(selected);
    const repository = intake.source?.provider === 'github' ? intake.source.repository : repositories.length === 1 ? repositories[0].id : undefined;
    if (!profile || !repository) return;
    return {dimensionBasis:'workspace_profile' as const, dimensions:{repository, ticketClass:intake.source?.provider ?? 'manual',
      executor:'hermes', model:profile.model}, basis:'Confirmed intake; repository from source or sole workspace registration. Selected Hermes profile is a planning assumption.'};
  }
  const record = lookup(cardId);
  if (!record) return;
  const delegation = store.managerDelegations.request(record.requestId);
  if (!delegation || delegation.workspaceId !== selected || delegation.repositoryId !== record.source.repositoryId ||
      delegation.taskId !== record.taskId || delegation.sessionId !== record.sessionId) return;
  return {dimensionBasis:'managed_delegation' as const, dimensions:{repository:delegation.repositoryId, ticketClass:'managed-worktree',
    executor:'hermes', model:delegation.profile.model}, basis:'Prepared Hermes delegation: registered repository and assigned worker model.'};
}

export function enrollNativeForecast(store: OperationalStore, reader: BoardKeys, cardId: string, selected?: WorkspaceId) {
  const ownership = store.ticketIntake.forecastScope(reader.intakeBoard, reader.worktreeBoard, cardId, selected);
  return enrollForecast(store, reader, cardId, selected, ownership);
}

function enrollForecast(store: OperationalStore, reader: BoardKeys, cardId: string,
  selected: WorkspaceId | undefined, ownership: "unbound" | "selected" | "outside",
  lookup = managedCards(store, reader.worktreeBoard, selected)) {
  if (ownership === 'outside') return;
  const identity = { board: reader.forecastBoard, cardId }, bound = ownership === 'selected';
  store.ticketForecasts.enqueue(identity);
  const prior = store.ticketForecasts.history(identity).at(-1);
  const attribution = !prior?.dimensions && bound && selected ? nativeDimensions(store, reader, cardId, selected, lookup) : undefined;
  if (!prior || (attribution && !prior.operatorEdit)) {
    store.ticketForecasts.appendRevision({schemaVersion:1,identity,dimensions:null,ranges:{},comparableCount:0,
      confidence:'provisional', basis:bound ? 'No comparable measurements or supplied baseline.' : 'Workspace unbound; no supplied baseline.',
      createdAt:new Date().toISOString(), cost:{kind:'unknown_rate'}, ...attribution},prior?.revision ?? 0);
  }
  return { identity, bound, attribution };
}

export async function kanbanRoutesFromEnv(estimateReader?: () => Promise<EstimateReader>, ticketExecution?: ExecutionReader,
  ticketAction?: (request: TicketExecutionRequest) => Promise<object>,
  verifyJiraImport?: (store: OperationalStore, target: ImportTarget, confirm: boolean) => ReturnType<VerifyJiraImport>) {
  const home = process.env.PRAXIS_KANBAN_HERMES_HOME;
  if (home === undefined) return;
  const digest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  if (!digest) throw new Error("Configure the operator token digest for Kanban.");

  const authorityFile = process.env.PRAXIS_MCP_CONFIG_FILE;
  const loadAuthority = async () => authorityFile === undefined ? undefined
    : mcpAuthoritySchema.parse(JSON.parse(await readFile(authorityFile, "utf8")));
  const authority = await loadAuthority();
  const configured = process.env.PRAXIS_KANBAN_DATABASE ?? authority?.database;
  if (!configured) throw new Error("Configure the local operational database for Kanban.");

  const database = resolve(configured);
  const guard = localOperatorGuard(digest);
  const reader = new HermesKanban({
    executable: process.env.PRAXIS_KANBAN_HERMES_BIN ?? "hermes",
    home,
    runtimeHome: process.env.PRAXIS_KANBAN_HERMES_RUNTIME_HOME,
    releaseRoot: process.env.PRAXIS_KANBAN_HERMES_RELEASE_ROOT,
    board: process.env.PRAXIS_KANBAN_BOARD,
  });
  const provider = githubIssueProviderFromEnv();
  const store = new OperationalStore(database);
  const board = new KanbanBoard({ reader, store, provider });
  const operatorScopeAvailable = async () => {
    const current = await loadAuthority();
    return current === undefined || (resolve(current.database) === database &&
      !current.grants.some(({ tokenDigest }) => tokenDigest === digest));
  };
  const intake = new TicketIntake(store.ticketIntake, reader, verifyJiraImport && (async (target, confirm) => {
    if (!await operatorScopeAvailable()) return;
    const proof = await verifyJiraImport(store, target, confirm);
    return proof && await operatorScopeAvailable() ? proof : undefined;
  }));

  const enroll = (cardId: string, selected?: WorkspaceId) => enrollNativeForecast(store,reader,cardId,selected);

  type Page = { offset: number; limit: number };
  const pageFor = (path: string): Page | "counts" | undefined => {
    if (path === endpoint) return;
    if (path === endpoint + "?counts=1") return "counts";
    const match = /^offset=(\d{1,16})&limit=(\d{1,2})$/.exec(path.slice(endpoint.length + 1));
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[2]) < 1 || Number(match[2]) > 50) {
      throw new KanbanError("invalid_input", "Use a nonnegative offset and a limit from 1 to 50.");
    }
    return { offset: Number(match[1]), limit: Number(match[2]) };
  };

  async function checkBoard(revision: string) {
    if (!await operatorScopeAvailable() || revision !== store.workspaces.selectionRevision()) {
      throw new KanbanError("unauthorized", "The workspace or board access changed. Review the current selection and refresh.");
    }
  }

  async function readBoard(revision: string, page?: Page | "counts") {
    const view = await board.list();
    const readEstimate = page === "counts" ? undefined : await estimateReader?.();
    await checkBoard(revision);
    const selected = store.workspaces.snapshot().selected?.id;
    const execution = selected ? await ticketExecution?.(selected, view.tasks, page) : undefined;
    await checkBoard(revision);
    const tasks = execution?.tasks ?? view.tasks;
    const from = page && page !== "counts" ? page.offset : 0;
    const until = Math.min(tasks.length, from + (page && page !== "counts" ? page.limit : tasks.length));
    const visible = tasks.slice(from, until);
    // Forecasts compare against this board's completed cards, including those outside the page.
    const candidates = tasks.filter(task => task.status === "done" || task.status === "archived");
    const keys = new Set(visible.map(task => task.nativeId));
    if (visible.length) for (const task of candidates) keys.add(task.nativeId);
    const ids = [...keys];
    const currentOwners = () => store.ticketIntake.forecastScopes(reader.intakeBoard, reader.worktreeBoard, ids, selected);
    const owners = currentOwners();
    // A held intake or a newly observed worktree can change attribution without a workspace switch.
    const checkOwners = () => {
      const current = currentOwners();
      if (ids.some(id => current.get(id) !== owners.get(id))) {
        throw new KanbanError("unauthorized", "Ticket ownership changed while loading the board. Refresh the board.");
      }
    };
    if (page === "counts") {
      const counts: Record<string, number> = Object.create(null);
      for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
      return { data: { selectedWorkspaceId: selected, counts }, checkOwners };
    }
    const scoped = new Map<string, ReturnType<typeof enrollForecast>>();
    const lookup = managedCards(store, reader.worktreeBoard, selected);
    let slice = performance.now();
    const yieldToHost = async () => {
      await setImmediate();
      await checkBoard(revision);
      checkOwners();
      slice = performance.now();
    };
    for (const [id, owner] of owners) {
      if (performance.now() - slice > 20) await yieldToHost();
      scoped.set(id, enrollForecast(store, reader, id, selected, owner, lookup));
    }
    const completed = candidates.filter(t => scoped.get(t.nativeId)?.bound).map(t => t.nativeId);
    const comparisons = new Map<string, Comparison>();
    const items = [];
    for (const task of visible) {
      if (performance.now() - slice > 20) await yieldToHost();
      const entry = scoped.get(task.nativeId);
      const currentExecution = execution?.views.get(task.nativeId);
      const displayed = { ...task, ...(currentExecution && { execution: currentExecution }) };
      if (!entry || !readEstimate) { items.push(displayed); continue; }
      const estimate = readEstimate(store, entry.identity, entry.bound, () => completed, entry.attribution, comparisons);
      const current = entry.bound && selected && task.status !== "archived" ? store.ticketForecasts.history(entry.identity).at(-1) : undefined;
      items.push({ ...displayed, estimate, ...(current?.comparableCount === 0 && {
        forecastEdit: { workspaceId: selected, board: entry.identity.board, expectedRevision: current.revision },
      }) });
    }
    const firstTicket = selected && intake.firstTicket(selected);
    const data = { ...view, selectedWorkspaceId: selected, ...(firstTicket && { firstTicket }),
      tasks: page ? { offset: from, items, total: tasks.length, next: until < tasks.length ? until : null } : items };
    return { data, checkOwners };
  }

  // A concurrent refresh for the same view shares the work. Never retain a completed snapshot.
  const loading = new Map<string, ReturnType<typeof readBoard>>();
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const path = request.url ?? "";
    const boardPath = path === endpoint || path.startsWith(endpoint + "?");
    if (!boardPath && path !== forecastEndpoint && path !== linkEndpoint && path !== intakeEndpoint &&
        path !== previewEndpoint && path !== recoveryEndpoint && path !== executionEndpoint) return false;
    const denied = guard(request);
    if (denied !== undefined) {
      send(response, denied.status, { error: denied.error });
      return true;
    }

    try {
      const revision = boardPath ? store.workspaces.selectionRevision() : "";
      if (!await operatorScopeAvailable()) {
        send(response, 403, { error: "The configured local operator scope is unavailable for this board." });
      } else if (boardPath && request.method === "GET") {
        const page = pageFor(path);
        const key = JSON.stringify([revision, page]);
        let current = loading.get(key);
        if (!current) {
          current = readBoard(revision, page).finally(() => loading.delete(key));
          loading.set(key, current);
        }
        const { data, checkOwners } = await current;
        await checkBoard(revision);
        checkOwners();
        send(response, 200, data);
      } else if (path === forecastEndpoint && request.method === "POST") {
        const input = operatorForecastEditSchema.safeParse(await readOperatorJson(request));
        if (!input.success) throw new KanbanError("invalid_input", "Provide ordered minutes and whole token ranges with a basis.");
        const { board: boardSlug, cardId, workspaceId } = input.data;
        const canEdit = () => boardSlug === reader.forecastBoard && store.workspaces.snapshot().selected?.id === workspaceId &&
          store.ticketIntake.forecastScope(reader.intakeBoard, reader.worktreeBoard, cardId, workspaceId) === "selected";
        if (!canEdit()) throw new KanbanError("unauthorized", "The ticket is outside the selected workspace.");
        const native = await reader.inspect(cardId);
        if (!native || native.status === "archived") throw new KanbanError("not_found", "The ticket is unavailable for editing.");
        if (!await operatorScopeAvailable()) throw new KanbanError("unauthorized", "The configured local operator scope changed.");
        const result = store.ticketForecasts.saveOperatorBaseline(input.data, canEdit);
        if (result.status === "unauthorized") throw new KanbanError("unauthorized", "The ticket is outside the selected workspace.");
        if (result.status === "stale") send(response, 409, { error: "The forecast changed. Refresh the ticket before editing." });
        else send(response, 200, { nativeId: cardId, revision: result.forecast.revision });
      } else if (path === executionEndpoint && request.method === "POST") {
        const input = executionSchema.safeParse(await readOperatorJson(request));
        if (!input.success) throw new KanbanError("invalid_input", "Choose the exact ticket and recorded run.");
        if (!ticketAction) throw new KanbanError("unsupported", "The owned worker lifecycle is unavailable.");
        send(response, 200, await ticketAction(input.data));
      } else if (path === previewEndpoint && request.method === "POST") {
        const target = importTargetSchema.safeParse(await readOperatorJson(request));
        if (!target.success) throw new KanbanError("invalid_input", "Choose an observed provider issue.");
        const preview = await intake.preview(target.data);
        if (!preview) throw new KanbanError("unauthorized", "No approved, identified issue observation is available.");
        send(response, 200, preview);
      } else if (path === recoveryEndpoint && request.method === "POST") {
        const identity = z.discriminatedUnion("action", [recoverySchema, firstTicketRecoverySchema]).safeParse(await readOperatorJson(request));
        if (!identity.success) throw new KanbanError('invalid_input','Supply the approved pending identity.');
        const receipt = identity.data.action === "resume_first_ticket"
          ? await intake.resumeFirstTicket(identity.data.workspaceId) : await intake.recover(identity.data);
        send(response, receipt.status === 'pending' ? 202 : 200, receipt);
      } else if (path === intakeEndpoint && request.method === "POST") {
        const receipt = await intake.submit(await readOperatorJson(request, 160_000));
        if (receipt.status === 'saved') enroll(receipt.openTicket.nativeId, store.workspaces.snapshot().selected?.id);
        send(response, receipt.status === "pending" ? 202 : 200, receipt);
      } else if (path === linkEndpoint && request.method === "POST") {
        send(response, 200, await board.linkIssue(await readOperatorJson(request)));
      } else {
        response.setHeader("Allow", boardPath ? "GET" : "POST");
        send(response, 405, { error: "This Kanban route does not support that method." });
      }
    } catch (error) {
      if (error instanceof ApprovalError) {
        send(response, 400, { error: error.message });
      } else if (error instanceof KanbanError) {
        const status = {
          invalid_input: 400, not_found: 404, unauthorized: 403, unsupported: 503, unavailable: 503,
        }[error.code];
        send(response, status, { error: error.message, code: error.code });
      } else {
        send(response, 503, { error: "The local Kanban view is unavailable." });
      }
    }
    return true;
  }

  return { close: () => store.close(), serve };
}
