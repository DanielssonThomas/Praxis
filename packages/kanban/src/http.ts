import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { z } from "zod";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { mcpAuthoritySchema } from "@praxis/mcp";
import { reviewedWorkerMessageText } from "@praxis/hermes-runtime";
import { OperationalStore } from "@praxis/state";
import { importTargetSchema, operatorForecastEditSchema, workspaceIdSchema, type ImportTarget, type WorkspaceId } from "@praxis/contracts";
import { githubIssueProviderFromEnv, HermesKanban, KanbanBoard, KanbanError, TicketIntake, type KanbanTask, type VerifyJiraImport } from "./index.js";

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
const recoverySchema = z.strictObject({action:z.literal('recover'), workspaceId:z.string().min(1).max(128), requestId:z.string().uuid(), digest:z.string().regex(/^[a-f0-9]{64}$/)});
const firstTicketRecoverySchema = z.strictObject({ action: z.literal("resume_first_ticket"), workspaceId: workspaceIdSchema });

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export type EstimateSection = { heading: string; rows: { label: string; value: string }[] };
export type EstimateReader = (store: OperationalStore, identity: { board: string; cardId: string }, bound: boolean,
  comparableCards: () => string[], attribution?: ReturnType<typeof nativeDimensions>) => EstimateSection[];
type ExecutionReader = (workspaceId: WorkspaceId, tasks: KanbanTask[]) => Promise<{ tasks: KanbanTask[]; views: Map<string, object> }>;

type BoardKeys = Pick<HermesKanban, 'intakeBoard' | 'worktreeBoard' | 'forecastBoard'>;

function nativeDimensions(store: OperationalStore, reader: BoardKeys, cardId: string, selected: WorkspaceId) {
  const intake = store.ticketIntake.confirmedSource(reader.intakeBoard, cardId, selected);
  if (intake) {
    const profile = store.managerDelegations.profile(selected);
    const repositories = store.workspaces.repositoriesFor(selected);
    const repository = intake.source?.provider === 'github' ? intake.source.repository : repositories.length === 1 ? repositories[0].id : undefined;
    if (!profile || !repository) return;
    return {dimensionBasis:'workspace_profile' as const, dimensions:{repository, ticketClass:intake.source?.provider ?? 'manual',
      executor:'hermes', model:profile.model}, basis:'Confirmed intake; repository from source or sole workspace registration. Selected Hermes profile is a planning assumption.'};
  }
  const records = store.workerWorktrees.list().map(r => r.record).filter(r => r.board === reader.worktreeBoard &&
    r.native?.taskId === cardId && r.source.workspaceId === selected);
  if (records.length !== 1) return;
  const record = records[0], delegation = store.managerDelegations.request(record.requestId);
  if (!delegation || delegation.workspaceId !== selected || delegation.repositoryId !== record.source.repositoryId ||
      delegation.taskId !== record.taskId || delegation.sessionId !== record.sessionId) return;
  return {dimensionBasis:'managed_delegation' as const, dimensions:{repository:delegation.repositoryId, ticketClass:'managed-worktree',
    executor:'hermes', model:delegation.profile.model}, basis:'Prepared Hermes delegation: registered repository and assigned worker model.'};
}

export function enrollNativeForecast(store: OperationalStore, reader: BoardKeys, cardId: string, selected?: WorkspaceId) {
  const ownership = store.ticketIntake.forecastScope(reader.intakeBoard, reader.worktreeBoard, cardId, selected);
  if (ownership === 'outside') return;
  const identity = { board: reader.forecastBoard, cardId }, bound = ownership === 'selected';
  store.ticketForecasts.enqueue(identity);
  const prior = store.ticketForecasts.history(identity).at(-1);
  const attribution = !prior?.dimensions && bound && selected ? nativeDimensions(store, reader, cardId, selected) : undefined;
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

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const path = request.url ?? "";
    if (path !== endpoint && path !== forecastEndpoint && path !== linkEndpoint && path !== intakeEndpoint &&
        path !== previewEndpoint && path !== recoveryEndpoint && path !== executionEndpoint) return false;
    const denied = guard(request);
    if (denied !== undefined) {
      send(response, denied.status, { error: denied.error });
      return true;
    }

    try {
      if (!await operatorScopeAvailable()) {
        send(response, 403, { error: "The configured local operator scope is unavailable for this board." });
      } else if (path === endpoint && request.method === "GET") {
        const view = await board.list();
        const readEstimate = await estimateReader?.();
        const selected = store.workspaces.snapshot().selected?.id;
        const execution = selected ? await ticketExecution?.(selected, view.tasks) : undefined;
        const tasks = execution?.tasks ?? view.tasks;
        const scoped = tasks.map(task => enroll(task.nativeId, selected));
        const completed = tasks.filter((task,i) => (task.status === 'done' || task.status === 'archived') && scoped[i]?.bound).map(task => task.nativeId);
        const selectedWorkspaceId = store.workspaces.snapshot().selected?.id;
        const firstTicket = selectedWorkspaceId && intake.firstTicket(selectedWorkspaceId);
        send(response, 200, { ...view, selectedWorkspaceId, ...(firstTicket && { firstTicket }), tasks: tasks.map((task,i) => {
          const entry = scoped[i];
          const currentExecution = execution?.views.get(task.nativeId);
          const displayed = { ...task, ...(currentExecution && { execution: currentExecution }) };
          if (!entry || !readEstimate) return displayed;
          const estimate = readEstimate(store, entry.identity, entry.bound, () => completed, entry.attribution);
          const current = entry.bound && selected && task.status !== "archived" ? store.ticketForecasts.history(entry.identity).at(-1) : undefined;
          return { ...displayed, estimate, ...(current?.comparableCount === 0 && {
            forecastEdit: { workspaceId: selected, board: entry.identity.board, expectedRevision: current.revision },
          }) };
        }) });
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
        response.setHeader("Allow", path === endpoint ? "GET" : "POST");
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
