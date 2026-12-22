import { createHash } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { ApprovalError } from "@praxis/approvals";
import { localOperatorGuard, readOperatorJson } from "@praxis/approvals/http";
import { workspaceIdSchema } from "@praxis/contracts";
import type { Session } from "@praxis/contracts";
import { HermesRuntime, HermesRuntimeError } from "@praxis/hermes-runtime";
import type { HermesAssignment, HermesOutputCursor, ReadHermesTurnReceipt } from "@praxis/hermes-runtime";
import { readSettings } from "@praxis/settings";
import { z } from "zod";
import { managerReadiness } from "./readiness.js";
import { ManagerHistoryChanged, managerHistoryError, readManagerHistory } from "./history.js";
import { ManagerConversation, confirmedManagerTurn } from "./conversation.js";
import type { WorkspaceInitReceipt } from "./models/conversation.model.js";
import { briefingConfirmation, type ManagerBriefing } from "./briefing.js";
import { ManagerInitError, ManagerOnboarding, readManagerInitSettings, workspaceInitSkill } from "./onboarding.js";
import type { ManagerInitDependencies } from "./models/onboarding.model.js";
import { splitManagerReferences, unavailableManagerResources } from "./resources.js";
import type { ReadManagerResources, ReadManagerWorkerCatalog } from "./models/resources.model.js";
import { parseManagerSkill, presentManagerPrompt, recordManagerSkillCommand } from "./skill-command.js";
import type { RenderManagerSkill } from "./models/skill-command.model.js";
import {
  foregroundResetScope, handoverText, ManagerHandoverUncertainError, ManagerResetScopeError, managerGenerationHeader, resetRequest, sendResetReceipt,
} from "./reset.js";
import type { ReadManagerResetScope } from "./models/reset.model.js";
import type { ReadManagerContext, ManagedManagerActivation } from "./models/foreground.model.js";
export type { ManagedManagerActivation } from "./models/foreground.model.js";

const unresolvedSubmission = "Native admission is unconfirmed. Use manager_turn_status with this turn ID to check again. Do not resubmit the prompt.";
const route = "/api/manager/turn";
const resetRoute = "/api/manager/reset";
const briefingRoute = "/api/manager/briefing";
const replaceRoute = "/api/manager/replace";
const briefingConfirmRoute = "/api/manager/briefing/confirm";
const skillCatalogRoute = "/api/manager/catalog/skills";
const toolCatalogRoute = "/api/manager/catalog/tools";
const turnIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const inspectSchema = z.strictObject({ kind: z.literal("inspect_turn"), turnId: turnIdSchema });
const requestSchema = z.strictObject({
  turnId: turnIdSchema,
  prompt: z.string().refine((prompt) => prompt.trim().length > 0),
  returnAfterAcceptance: z.literal(true).optional(),
  intent: z.enum(["initial", "refresh"]).optional(),
  workspaceId: workspaceIdSchema.optional(),
});
const tokenCount = z.int().min(1).max(0xFFFF_FFFF);
const contextSchema = z.object({
  usedTokens: tokenCount.optional(),
  capacityTokens: tokenCount.optional(),
  capacitySource: z.enum(["configured", "estimated"]).optional(),
  compacted: z.boolean().optional(),
});

async function readContext(runtime: HermesRuntime, session: Session, reader?: ReadManagerContext) {
  if (!reader) return;
  try {
    return contextSchema.safeParse(await runtime.readTurnSession(session, reader)).data;
  } catch { /* The turn remains available without context metadata. */ }
}

function sendError(response: ServerResponse, status: number, error: string, code?: string): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ error, code }));
}

async function streamTurn(
  response: ServerResponse, runtime: HermesRuntime, assignment: HermesAssignment, session: Session,
  readResources: ReadManagerResources, conversation: ManagerConversation, contextReader?: ReadManagerContext,
  init?: { verify(): void; finish(outcome: NonNullable<WorkspaceInitReceipt["outcome"]>): void },
): Promise<void> {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  response.once("close", disconnect);
  response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
  response.flushHeaders();

  let cursor: HermesOutputCursor | undefined;
  let previous: string | undefined;
  try {
    while (!controller.signal.aborted) {
      const current = await runtime.inspectLiveAssignment(assignment, cursor);
      const status = current.snapshot.status;
      const confirmed = confirmedManagerTurn(status);
      init?.verify();
      if (confirmed) {
        if (init) init.finish(status);
        else conversation.settleRun(assignment);
      }
      if (controller.signal.aborted) return;
      const context = confirmed ? await readContext(runtime, session, contextReader) : undefined;
      cursor = current.cursor;
      let { snapshot } = current;
      const { output } = snapshot;
      let resources;
      if (output.availability === "available") {
        const { text, references } = splitManagerReferences(output.text);
        snapshot = { ...snapshot, output: { ...output, text } };
        if (snapshot.status === "completed" && !output.truncated && references.length > 0) {
          resources = await readResources(references);
        }
      }
      if (controller.signal.aborted) return;
      const record = JSON.stringify({
        kind: "snapshot", runId: assignment.runId, snapshot, usage: current.usage, resources,
        actions: current.actions, context,
      });
      if (record !== previous) {
        if (!response.write(record + "\n")) await once(response, "drain", { signal: controller.signal });
        previous = record;
      }
      if (confirmed || current.snapshot.status === "unknown") break;
      await delay(100, undefined, { signal: controller.signal });
    }
  } catch {
    if (!controller.signal.aborted) {
      response.end(JSON.stringify({ kind: "error", message: "The native manager output is unavailable." }) + "\n");
    }
  } finally {
    response.off("close", disconnect);
    if (!response.writableEnded && !response.destroyed) response.end();
  }
}

async function settlePending(runtime: HermesRuntime, conversation: ManagerConversation): Promise<boolean> {
  const pending = conversation.pending();
  if (!pending) return true;
  if (!pending.assignment) return false;
  try {
    const snapshot = await runtime.inspectAssignment(pending.assignment);
    if (!confirmedManagerTurn(snapshot.status)) return false;
  } catch {
    return false;
  }
  conversation.settleRun(pending.assignment);
  return true;
}

function definiteRefusal(error: unknown): boolean {
  return error instanceof HermesRuntimeError
    && (error.code === "native_refused" || error.code === "unauthorized" || error.code === "not_found");
}

export function managerForegroundFromEnv(
  settingsFile: string, readManagerResources?: ReadManagerResources, contextReader?: ReadManagerContext,
  readManagedSkills?: () => Promise<unknown>, renderManagerSkill?: RenderManagerSkill, initDependencies?: ManagerInitDependencies,
  readResetWorkspace?: ReadManagerResetScope, activation?: ManagedManagerActivation,
  briefing?: ManagerBriefing,
  readWorkerCatalog?: ReadManagerWorkerCatalog,
  readTurnReceipt?: ReadHermesTurnReceipt,
) {
  const origin = process.env.PRAXIS_HERMES_ORIGIN;
  const apiKey = process.env.PRAXIS_HERMES_API_KEY;
  const digest = process.env.PRAXIS_OPERATOR_TOKEN_DIGEST;
  const guard = digest ? localOperatorGuard(digest) : undefined;
  const pathname = origin && URL.parse(origin)?.pathname.replace(/\/$/, "");
  const gateway = origin && apiKey && guard ? new HermesRuntime({ origin, apiKey: activation?.apiKey ?? apiKey }) : undefined;
  const gatewayBinding = activation?.binding ?? (origin && apiKey
    ? createHash("sha256").update(origin).update("\0").update(apiKey).digest("hex") : "");
  const onboarding = gatewayBinding && initDependencies && renderManagerSkill
    ? new ManagerOnboarding(settingsFile, initDependencies, gatewayBinding)
    : undefined;
  const resetScope = (profile: string) => foregroundResetScope(settingsFile, profile, gatewayBinding, readResetWorkspace);
  const preparingSkills = new Map<string, Promise<string>>();
  const selectedRuntime = async () => {
    if (!gateway) return;
    const settings = await readSettings(settingsFile).catch(() => undefined);
    const profile = settings?.manager.profile;
    if (profile && profile !== "default" && pathname === `/p/${profile}`) return { runtime: gateway, profile };
  };

  const connection = (ownerReady: () => Promise<boolean | undefined>) =>
    managerReadiness(selectedRuntime, activation?.apiKey, ownerReady);
  const readResources: ReadManagerResources = async (references) => {
    const settings = await readSettings(settingsFile).catch(() => undefined);
    if (!settings?.display.autoPresent) return [];
    const unavailable = unavailableManagerResources(references);
    return readManagerResources === undefined ? unavailable : readManagerResources(references).catch(() => unavailable);
  };

  async function renderSkill(runtime: HermesRuntime, session: Session, name: string, instruction: string, prompt: string) {
    if (!renderManagerSkill) throw new Error("Native Manager skill commands are unavailable.");
    const toolsets = await runtime.readCatalog("tools");
    if (!toolsets.some(({ name, available }) => name === "skills" && available)) {
      throw new Error("Hermes skills are unavailable in this profile.");
    }
    const rendered = await runtime.readTurnSession(session,
      (nativeSessionId) => renderManagerSkill(name, instruction, nativeSessionId));
    if (!rendered) throw new Error("Hermes could not resolve this skill command.");
    return recordManagerSkillCommand(rendered, prompt);
  }

  async function prepareSkill(
    runtime: HermesRuntime, conversation: ManagerConversation, session: Session, turnId: string, prompt: string,
  ): Promise<string> {
    if (!renderManagerSkill && process.env.PRAXIS_DESKTOP_HOST !== "1") return prompt;
    const skill = parseManagerSkill(prompt);
    if (!skill) return prompt;
    const key = session.id + "\0" + turnId;
    const current = preparingSkills.get(key);
    if (current) return current;
    const preparation = (async () => {
      const rendered = await renderSkill(runtime, session, skill.name, skill.instruction, prompt);
      // Hermes requires the same payload on a keyed retry, including across a host restart.
      return conversation.stageSkillPrompt(session.id, turnId, rendered);
    })();
    preparingSkills.set(key, preparation);
    try {
      return await preparation;
    } finally {
      preparingSkills.delete(key);
    }
  }

  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const catalogKind = request.url === skillCatalogRoute ? "skills" : request.url === toolCatalogRoute ? "tools" : undefined;
    const replace = request.url === replaceRoute;
    if (request.url !== route && request.url !== resetRoute && !replace && request.url !== briefingRoute &&
        request.url !== briefingConfirmRoute && !catalogKind) return false;
    const selected = await selectedRuntime();
    if (!selected || !guard) {
      sendError(response, 503, "Configure the local operator and named Hermes manager.");
      return true;
    }
    const denied = guard(request);
    if (denied) {
      sendError(response, denied.status, denied.error);
      return true;
    }
    const { runtime, profile } = selected;
    if (catalogKind) {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendError(response, 405, "Read the Manager catalog with GET.");
        return true;
      }
      try {
        const probe = catalogKind === "tools" && readWorkerCatalog;
        const scope = probe && await readResetWorkspace?.().catch(() => undefined);
        // Hermes can outlive a service replacement. Check the owner after the native read.
        const native = await runtime.readCatalog(catalogKind, readManagedSkills);
        let workers: typeof native = [];
        if (probe) {
          try {
            if (!scope) throw new Error("Missing workspace scope.");
            scope.verify();
            workers = await probe(scope.handover?.workspaceId ?? null);
            scope.verify();
          } catch {
            workers = ["Praxis worker discovery", "Praxis worker questions"].map(name => ({
              name, available: false, description: "The workspace changed or is unavailable. Check the selection and run /tools again.",
            }));
          }
        }
        const reserved = new Set(workers.map(({ name }) => name.toLowerCase()));
        const catalog = [...workers, ...native.filter(({ name }) => !reserved.has(name.trim().toLowerCase()))];
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        }).end(JSON.stringify(catalog.filter(({ name }) => !isWorkspaceInitAlias(name))));
      } catch {
        sendError(response, 503, "Hermes could not report the current Manager catalog.");
      }
      return true;
    }
    const conversation = new ManagerConversation(settingsFile + ".manager.sqlite", profile);
    if (request.url === briefingConfirmRoute) {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        sendError(response, 405, "Confirm an exact Manager briefing proposal with POST.");
        return true;
      }
      try {
        const input = briefingConfirmation.safeParse(await readOperatorJson(request));
        if (!input.success) {
          sendError(response, 400, "Supply the exact Manager briefing proposal and generation.");
          return true;
        }
        const receipt = await briefing?.confirm(profile, conversation, await resetScope(profile), input.data);
        if (!receipt) throw new ManagerResetScopeError();
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        }).end(JSON.stringify(receipt));
      } catch {
        sendError(response, 409, "Review the current Manager briefing before confirming its proposal.");
      }
      return true;
    }
    if (request.url === briefingRoute) {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendError(response, 405, "Read the Manager briefing with GET.");
        return true;
      }
      try {
        const view = await briefing?.read(profile, conversation, () => resetScope(profile)) ?? { availability: "unconfigured" };
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        }).end(JSON.stringify(view));
      } catch {
        sendError(response, 503, "Manager briefing is unavailable. Recheck the selected workspace and policy.");
      }
      return true;
    }
    if (request.url === resetRoute || replace) {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        sendError(response, 405, "Reset the foreground conversation with POST.");
        return true;
      }
      try {
        if (replace && !activation) {
          sendError(response, 503, "Native Manager replacement is unavailable for this Hermes owner.", "replacement_unavailable");
          return true;
        }
        const scope = await resetScope(profile);
        if (replace && !scope.handover) throw new ManagerResetScopeError();
        const current = conversation.resetGeneration(scope.binding, conversation.current().id);
        const operation = resetRequest(request, current);
        if (!operation || (replace && (!request.headers["idempotency-key"] || !request.headers[managerGenerationHeader]))) {
          sendError(response, 400, "Supply a valid reset request ID and Manager generation.");
          return true;
        }
        let result = conversation.resetReceipt(operation, scope, replace);
        if (!result && operation.generation !== current) result = { kind: "conflict" };
        if (!result) {
          const resuming = replace && conversation.replacing(operation, scope);
          if (!resuming) {
            if (!await settlePending(runtime, conversation)) {
              sendError(response, 409, "Wait for the current Manager turn to settle before resetting.");
              return true;
            }
            if (replace && !await activation?.eligible()) {
              sendError(response, 503, "The native Manager cannot yet be replaced safely.", "replacement_unavailable");
              return true;
            }
            if (!(await runtime.capabilities()).submission.available) {
              sendError(response, 503, "The Manager conversation could not be reset.");
              return true;
            }
          }
          if (replace && activation) {
            const prepared = conversation.prepareReplacement(operation, scope);
            if (prepared === "reserved") await activation.activate({ ...operation, scope: scope.binding }, scope.verify);
            else result = { kind: prepared };
          }
          result ??= conversation.reset(operation, scope, replace);
        }
        if (result.kind === "completed") sendResetReceipt(response, result.generation);
        else if (result.kind === "busy") {
          sendError(response, 409, "Wait for the current Manager turn or workspace initialization to settle before resetting.");
        } else {
          sendError(response, 409, "The Manager conversation changed. Reopen Manager before resetting.", "reset_conflict");
        }
      } catch (error) {
        if (error instanceof ManagerResetScopeError) sendError(response, 409, error.message, "reset_conflict");
        else sendError(response, 503, "The Manager conversation could not be reset.");
      }
      return true;
    }
    if (request.method === "HEAD") {
      response.writeHead(204, { "Cache-Control": "no-store" }).end();
      return true;
    }
    if (request.method === "GET" && process.env.PRAXIS_DESKTOP_HOST === "1") {
      try {
        const session = conversation.current();
        const handover = conversation.resetHandover(session.id)?.handover;
        const suffix = handover ? handoverText(handover) : undefined;
        const credential = activation?.apiKey();
        const scope = await resetScope(profile).catch(() => undefined);
        const verify = (retry: boolean) => {
          try {
            // Keep a first read available during workspace repair, without a generation or a retry.
            if (scope) scope.verify();
            else if (retry || readManagerInitSettings(settingsFile).manager.profile !== profile) throw new ManagerHistoryChanged();
            if (credential === activation?.apiKey() && conversation.current().id === session.id) return;
          } catch { /* The original owner or conversation can no longer be confirmed. */ }
          throw new ManagerHistoryChanged();
        };
        const present = (text: string) => presentManagerPrompt(suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text);
        const [history, context, entry] = await Promise.all([
          readManagerHistory(runtime, session, present, verify),
          readContext(runtime, session, contextReader),
          onboarding?.entry(profile).catch(() => null),
        ]);
        const messages = history.map(({ role, text }) => ({
          role, text: role === "assistant" ? splitManagerReferences(text).text : text,
        }));
        const workspaceHistory = entry?.session
          ? await runtime.readTurnHistory(entry.session, presentManagerPrompt).then((items) => {
            entry.verify();
            return items;
          }).catch(() => []) : [];
        let workspaceInit = entry?.view ?? null;
        try { entry?.verify(); } catch { workspaceInit = null; }
        verify(false);
        const generation = scope && conversation.resetGeneration(scope.binding, session.id);
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
          ...(generation && { [managerGenerationHeader]: generation }),
        }).end(JSON.stringify({ messages, context, workspaceInit, workspaceHistory: workspaceInit ? workspaceHistory : [] }));
      } catch (error) {
        const { status, message } = managerHistoryError(error);
        sendError(response, status, message);
      }
      return true;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "HEAD, POST");
      sendError(response, 405, "Submit a foreground turn with POST.");
      return true;
    }

    let assignment: HermesAssignment;
    let session: Session;
    try {
      session = conversation.current();
      const body = await readOperatorJson(request);
      const reconcile = async (turnId: string, generation: string, verifyScope: () => void) => {
        const verify = () => {
          verifyScope();
          const expected = request.headers[managerGenerationHeader];
          if (expected !== undefined && expected !== generation) throw new ManagerResetScopeError();
          const receipt = conversation.inspectTurn(session.id, turnId, generation);
          if (!receipt) throw new ManagerResetScopeError();
          return receipt;
        };
        const receipt = verify();
        const recovered = readTurnReceipt && !receipt.assignment && !receipt.settled
          ? await runtime.recoverTurn(session, turnId, receipt, readTurnReceipt).catch(() => undefined) : undefined;
        if (recovered) {
          const context = await briefing?.capture(profile).catch(() => undefined);
          let activity;
          try {
            context?.scope.verify();
            activity = context?.scope;
          } catch { /* Do not update briefing activity without its original workspace. */ }
          const current = verify();
          if (!current.assignment && !current.settled && current.fingerprint === receipt.fingerprint &&
              current.promptDigest === receipt.promptDigest) {
            conversation.recordRun(turnId, recovered.assignment, activity, Date.now(), generation);
          }
        }
        return { verify, recovered };
      };
      const inspection = inspectSchema.safeParse(body);
      if (inspection.success) {
        const scope = await resetScope(profile);
        const generation = conversation.resetGeneration(scope.binding, session.id);
        const { turnId } = inspection.data;
        const { verify, recovered } = await reconcile(turnId, generation, () => scope.verify());
        const { assignment: recorded, settled } = verify();
        const snapshot = recorded && (recovered && recovered.assignment.runId === recorded.runId
          ? recovered.snapshot : await runtime.inspectAssignment(recorded).catch(() => undefined));
        if (verify().assignment?.runId !== recorded?.runId) throw new ManagerResetScopeError();
        const status = recorded ? snapshot?.status ?? "unavailable" : settled ? "refused" : "unconfirmed";
        const terminal = snapshot && confirmedManagerTurn(snapshot.status);
        if (terminal && recorded) conversation.settleRun(recorded);
        const output = snapshot?.output;
        const text = output?.availability === "available" ? splitManagerReferences(output.text).text : undefined;
        const nextAction = terminal ? "Review the final Manager result before starting another turn."
          : status === "refused" ? "Check the Manager connection and use a new turn ID."
          : status === "unconfirmed" ? unresolvedSubmission
          : "Inspect this turn again with its original turn ID. Do not resubmit the prompt.";
        response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify({ turnId, runId: recorded?.runId, status, nextAction,
            ...(terminal && output?.availability === "available" && text !== undefined && { output: {
              text: text.slice(0, 16000), truncated: output.truncated || text.length > 16000 } }) }));
        return true;
      }
      const input = requestSchema.safeParse(body);
      if (!input.success) {
        sendError(response, 400, "Supply a stable turn ID and prompt.");
        return true;
      }
      const { prompt, turnId, intent, workspaceId } = input.data;
      const skill = parseManagerSkill(prompt);
      const initCommand = skill && (skill.name.toLowerCase() === "init" || isWorkspaceInitAlias(skill.name));
      if (workspaceId && !intent && !initCommand) {
        sendError(response, 400, "For a regular prompt, remove input.workspaceId. Keep the outer workspaceId when using MCP.");
        return true;
      }
      if (intent || initCommand) {
        if (prompt.trim().toLowerCase() !== "/init") {
          throw new ManagerInitError(409, "To initialize a workspace, use the exact prompt /init. For regular prompts omit intent and input.workspaceId.");
        }
        if (!intent || !workspaceId || input.data.returnAfterAcceptance) {
          throw new ManagerInitError(409, "For /init, include workspaceId and intent (initial or refresh) in the input. Omit returnAfterAcceptance.");
        }
        if (!onboarding) throw new ManagerInitError(409, "Open a registered workspace in Manager to use /init.");
        const preparation = new AbortController();
        const cancel = () => preparation.abort();
        response.once("close", cancel);
        try {
          const init = await onboarding.start(runtime, profile, workspaceId, intent, turnId,
            (session, instruction) => renderSkill(runtime, session, workspaceInitSkill, instruction, "/init"), preparation.signal);
          if (!response.destroyed) {
            await streamTurn(response, runtime, init.assignment, init.session, async () => [], init.conversation, undefined, init);
          }
        } finally { response.off("close", cancel); }
        return true;
      }
      const pendingHandover = conversation.resetHandover(session.id, true);
      const handoverScope = await resetScope(profile).catch(() => undefined);
      const generation = handoverScope && conversation.resetGeneration(handoverScope.binding, session.id);
      const expected = request.headers[managerGenerationHeader];
      if ((expected !== undefined && expected !== generation) || (input.data.returnAfterAcceptance && !generation)) {
        throw new ManagerResetScopeError();
      }
      if (pendingHandover && handoverScope?.binding !== pendingHandover.binding) throw new ManagerResetScopeError();
      const briefingContext = await briefing?.capture(profile).catch(() => undefined);
      const verifiedBriefingActivity = () => {
        try {
          briefingContext?.scope.verify();
          return briefingContext?.scope;
        } catch { return; }
      };
      handoverScope?.verify();
      const requireReceipt = Boolean(readTurnReceipt);
      let turn = conversation.beginTurn(session.id, turnId, prompt, briefingContext?.scope, generation, requireReceipt);
      if (turn.kind === "busy" && await settlePending(runtime, conversation)) {
        handoverScope?.verify();
        turn = conversation.beginTurn(session.id, turnId, prompt, verifiedBriefingActivity(), generation, requireReceipt);
      }
      if (turn.kind === "busy") {
        sendError(response, 423, "Wait for the current Manager turn to settle.");
        return true;
      }
      if (turn.kind === "unconfirmed") {
        // A desktop reconnect carries the original message. Resolve its receipt without
        // asking the gateway to run that message again.
        const existing = handoverScope && generation &&
          await reconcile(turnId, generation, () => handoverScope.verify());
        const recorded = existing && existing.verify().assignment;
        if (!recorded) {
          sendError(response, 503, unresolvedSubmission, "uncertain");
          return true;
        }
        turn = { kind: "ready", assignment: recorded };
      }
      if (turn.kind !== "ready") {
        sendError(response, 409, "This turn does not belong to the current Manager conversation and prompt.");
        return true;
      }
      if (turn.assignment) {
        assignment = turn.assignment;
      } else {
        let submissionAttempted = false;
        try {
          const nativePrompt = turn.skillPrompt ?? await prepareSkill(runtime, conversation, session, turnId, prompt);
          const handover = turn.handover;
          if (handover && handoverScope?.binding !== handover.binding) throw new ManagerResetScopeError();
          const input = handover ? nativePrompt + handoverText(handover.handover) : nativePrompt;
          assignment = await runtime.submitTurn(session, input, turnId, fingerprint => {
            handoverScope?.verify();
            if (handover) {
              if (!conversation.claimHandoverSend(session.id, turnId)) throw new ManagerHandoverUncertainError();
            }
            if (requireReceipt && generation) conversation.stageSubmission(session.id, turnId, generation, fingerprint);
            submissionAttempted = true;
          });
        } catch (error) {
          if (error instanceof ManagerHandoverUncertainError) throw error;
          if (error instanceof ManagerResetScopeError) {
            conversation.refuseTurn(session.id, turnId);
            throw error;
          }
          if ((!submissionAttempted || definiteRefusal(error)) && conversation.refuseTurn(session.id, turnId)) {
            sendError(response, 409, "Hermes refused this turn. Check the Manager connection and send again.");
            return true;
          }
          if (submissionAttempted) {
            sendError(response, 503, unresolvedSubmission, "uncertain");
            return true;
          }
          throw error;
        }
        conversation.recordRun(turnId, assignment, verifiedBriefingActivity(), Date.now(), generation);
      }
      if (input.data.returnAfterAcceptance) {
        handoverScope?.verify();
        if (!generation || conversation.inspectTurn(session.id, turnId, generation)?.assignment?.runId !== assignment.runId) {
          throw new ManagerResetScopeError();
        }
        response.writeHead(202, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify({ turnId, runId: assignment.runId, status: "accepted",
            nextAction: "Use manager_turn_status with this turn ID to check progress and retrieve the final answer." }));
        return true;
      }
    } catch (error) {
      if (response.destroyed) return true;
      if (error instanceof ManagerResetScopeError) {
        sendError(response, 409, error.message, "reset_conflict");
      } else if (error instanceof ManagerHandoverUncertainError) {
        sendError(response, 409, error.message, "uncertain");
      } else if (error instanceof ManagerInitError) {
        sendError(response, error.status, error.message, error.code);
      } else if (error instanceof ApprovalError) {
        sendError(response, 400, error.message);
      } else {
        sendError(response, 503, "The native manager could not start this turn.");
      }
      return true;
    }
    if (!response.destroyed) {
      await streamTurn(response, runtime, assignment, session, readResources, conversation, contextReader);
    }
    return true;
  };
  return { available: async () => (await selectedRuntime()) !== undefined, connection, serve };
}

function isWorkspaceInitAlias(name: string) {
  return name.toLowerCase().replaceAll("_", "-") === workspaceInitSkill;
}
