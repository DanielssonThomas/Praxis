import { readFileSync } from "node:fs";
import type { WorkspaceId } from "@praxis/contracts";
import { HermesRuntimeError } from "@praxis/hermes-runtime";
import type { HermesRuntime } from "@praxis/hermes-runtime";
import { defaultSettings, parseSettings } from "@praxis/settings";
import { ManagerConversation } from "./manager-conversation.js";
import type { WorkspaceInitIntent, WorkspaceInitReceipt } from "./manager-conversation.js";

const initialTurnId = "workspace-init-initial";
export const workspaceInitSkill = "praxis-workspace-init";
const uncertain = () => new ManagerInitError(409,
  "Hermes may already have accepted workspace /init. Praxis kept the attempt and will not send it again.", "uncertain");

export type ManagerInitScope = {
  workspaceId: WorkspaceId;
  available: boolean;
  initialAllowed: boolean;
  refreshAllowed: boolean;
  skipped: boolean;
  verify(): void;
  briefing(signal: AbortSignal, batch: number, verify: () => void): Promise<{ data: unknown; verify(): void }>;
  complete(outcome: NonNullable<WorkspaceInitReceipt["outcome"]>): void;
};

export type ManagerInitDependencies = { load(): Promise<ManagerInitScope | undefined> };

export class ManagerInitError extends Error {
  constructor(readonly status: number, message: string, readonly code?: "uncertain" | "scope_changed" | "not_ready" | "retryable") {
    super(message);
  }
}

export function readManagerInitSettings(path: string) {
  try {
    return parseSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return defaultSettings();
    throw error;
  }
}

export class ManagerOnboarding {
  constructor(private readonly settingsFile: string, private readonly dependencies: ManagerInitDependencies,
    private readonly gateway: string) {}

  private scopeVerifier(profile: string, scope: ManagerInitScope) {
    return () => {
      scope.verify();
      if (readManagerInitSettings(this.settingsFile).manager.profile !== profile) {
        throw new ManagerInitError(409, "The selected Manager profile changed. Reopen Manager before using /init.", "scope_changed");
      }
    };
  }

  async entry(profile: string) {
    const scope = await this.dependencies.load();
    if (!scope) return null;
    const conversation = new ManagerConversation(this.settingsFile + ".manager.sqlite", profile, scope.workspaceId);
    const initial = conversation.workspaceInit(initialTurnId);
    const latest = conversation.workspaceInit();
    const verify = this.scopeVerifier(profile, scope);
    verify();
    if (scope.available && initial?.outcome && initial.gateway === this.gateway) scope.complete(initial.outcome);
    const receipt = latest ?? initial;
    const state = !scope.available ? "unavailable" : !receipt
      ? (scope.initialAllowed ? "eligible" : scope.skipped ? "skipped" : "waiting")
      : receipt.outcome === "completed" ? "ready"
      : receipt.outcome ? "failed"
      : receipt.gateway !== this.gateway ? "uncertain"
      : receipt.assignment ? "running"
      : receipt.preparation_failed ? "retryable"
      : receipt.sent_at === null ? "preparing" : "uncertain";
    return {
      view: {
        workspaceId: scope.workspaceId, state,
        canRefresh: scope.refreshAllowed && (!receipt || (Boolean(receipt.outcome) && state !== "uncertain")),
        ...(["running", "preparing", "retryable"].includes(state) ? { turnId: receipt?.turn_id, intent: receipt?.intent } : {}),
      },
      session: scope.available && conversation.hasCompletedWorkspaceInit(this.gateway) ? conversation.current() : undefined,
      verify,
    };
  }

  async start(
    runtime: HermesRuntime, profile: string, workspaceId: WorkspaceId, intent: WorkspaceInitIntent, requestedId: string,
    render: (session: ReturnType<ManagerConversation["current"]>, instruction: string) => Promise<string>,
    signal: AbortSignal,
  ) {
    if (intent === "refresh" && requestedId === initialTurnId) {
      throw new ManagerInitError(400, "Use a new turn ID for an explicit workspace refresh.");
    }
    const scope = await this.dependencies.load();
    if (!scope || scope.workspaceId !== workspaceId) {
      throw new ManagerInitError(409, "Select the workspace you want the Manager to initialize, then reopen Manager.", "scope_changed");
    }
    if (!scope.available) throw new ManagerInitError(409, "Restore the selected workspace folder before using /init.", "not_ready");
    const conversation = new ManagerConversation(this.settingsFile + ".manager.sqlite", profile, scope.workspaceId);
    const verify = this.scopeVerifier(profile, scope);
    const turnId = intent === "initial" ? initialTurnId : requestedId;
    const prior = conversation.workspaceInit(turnId);
    if (!prior && !(intent === "initial" ? scope.initialAllowed : scope.refreshAllowed)) {
      throw new ManagerInitError(409, "Finish repository registration before starting workspace /init.", "not_ready");
    }
    if (intent === "refresh" && !scope.refreshAllowed) {
      throw new ManagerInitError(409, "Finish repository registration before refreshing workspace knowledge.", "not_ready");
    }
    const caps = await runtime.capabilities(AbortSignal.timeout(2_000));
    if (!caps.submission.available || !caps.inspection.available) {
      throw new ManagerInitError(503, "The named Hermes Manager is unavailable.");
    }
    signal.throwIfAborted();
    verify();
    const receipt = conversation.beginWorkspaceInit(turnId, intent, this.gateway);
    if (!receipt) throw new ManagerInitError(423, "The current workspace /init is unresolved. Reopen Manager to check its status.");
    if (receipt.gateway !== this.gateway || (!receipt.assignment && receipt.sent_at !== null)) {
      throw uncertain();
    }
    if (receipt.outcome === "completed" && intent === "initial") scope.complete(receipt.outcome);
    const session = conversation.current();
    let assignment = receipt.assignment;
    if (!assignment) {
      if (receipt.outcome) throw new ManagerInitError(409, "Hermes refused workspace /init. Use /init to refresh after checking the connection.");
      const turn = conversation.beginTurn(session.id, turnId, "/init");
      if (turn.kind !== "ready") throw new ManagerInitError(423, "Wait for the current workspace /init to settle.");
      assignment = turn.assignment;
      if (!assignment) {
        let claimed = false;
        try {
          const briefing = await scope.briefing(signal, receipt.batch, verify);
          const prompt = await render(session, JSON.stringify(briefing.data));
          assignment = await runtime.submitTurn(session, prompt, turnId, () => {
            signal.throwIfAborted();
            verify();
            briefing.verify();
            // Once this reservation is durable the request may have reached Hermes, even if its reply is lost.
            if (!conversation.claimWorkspaceInitSend(turnId, this.gateway)) {
              throw new ManagerInitError(423, "Workspace /init is already being submitted. Reopen Manager to check its status.");
            }
            claimed = true;
          });
        } catch (error) {
          if (claimed && error instanceof HermesRuntimeError && ["native_refused", "unauthorized", "not_found"].includes(error.code)) {
            conversation.finishWorkspaceInit(turnId, "failed");
            if (intent === "initial") scope.complete("failed");
            throw new ManagerInitError(409, "Hermes refused workspace /init. Use /init to refresh after checking the connection.");
          }
          if (claimed) throw uncertain();
          if (!signal.aborted && !(error instanceof ManagerInitError) && conversation.failWorkspaceInitPreparation(turnId)) {
            throw new ManagerInitError(409, "Workspace /init could not start. Use /init to retry preparation or continue with Manager chat.", "retryable");
          }
          throw error;
        }
        conversation.recordRun(turnId, assignment);
      }
    }
    const finish = (outcome: NonNullable<WorkspaceInitReceipt["outcome"]>) => {
      conversation.finishWorkspaceInit(turnId, outcome);
      if (intent === "initial" || outcome === "completed") scope.complete(outcome);
    };
    return { assignment, session, conversation, verify, finish };
  }
}
