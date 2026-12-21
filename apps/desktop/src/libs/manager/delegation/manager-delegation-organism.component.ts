import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from "@angular/core";
import type { HeldTicketSelection, ManagerDelegationRequest_Deserialize, ManagerDelegationView_Serialize } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../app/native/desktop-bridge.service";
import { ButtonAtom } from "../../ui/button";
import { activityOperation, type OperationStatus, OperationStatusAtom } from "../../ui/operation-card";
import { ActivityNavigation } from "../../../app/native/activity-navigation.service";
import { ManagerCollaborationMolecule } from "./manager-collaboration-molecule.component";
import { ManagerResumeMolecule } from "./manager-resume-molecule.component";
import type { ResumeInput } from "./models/manager-resume.model";

const availability = {
  workspace_required: "Select a workspace in Settings.",
  runtime_unavailable: "The managed Hermes dispatcher is unavailable for prepared delegation.",
  profile_required: "Select a qualified prepared worker profile in Settings.",
  checkout_required: "Register a Git checkout in the selected workspace.",
  ready: "",
};

const stageMessages: Record<string, string> = {
  pending_approval: "Pending Activity approval",
  denied: "Activity approval denied",
  expired: "Activity approval expired",
  invalidated: "Activity approval scope changed",
  refused: "Activity approval unavailable",
  uncertain: "Activity outcome needs review",
  unverified: "Native worker ownership needs verification",
};

@Component({
  selector: "praxis-manager-delegation",
  host: { "[class.panel-open]": "open()" },
  imports: [ButtonAtom, ManagerCollaborationMolecule, ManagerResumeMolecule, OperationStatusAtom],
  templateUrl: "./manager-delegation-organism.component.html",
  styleUrl: "./manager-delegation-organism.component.css",
})
export class ManagerDelegationOrganism {
  private readonly bridge = inject(DesktopBridge);
  protected readonly activity = inject(ActivityNavigation);
  private readonly saved = signal<ManagerDelegationView_Serialize | null>(null);
  private generation = 0;
  private submitted?: { digest: string; key: string };
  readonly workspaceId = input<string>();
  readonly heldTicket = input<HeldTicketSelection>();
  protected readonly open = signal(false);
  protected readonly busy = signal(false);
  protected readonly notice = signal("");
  protected readonly error = signal("");
  protected readonly data = computed(() => {
    const saved = this.saved();
    const scope = this.workspaceId();
    return saved && (!scope || saved.workspaceId === scope) ? saved : null;
  });
  protected readonly unavailable = computed(() => {
    const data = this.data();
    if (data?.availability === "profile_required" && data.profile) {
      if (data.profileIssue === "reporting_reserved") {
        return "Another assignment has reserved this worker. Wait and refresh task results, or choose another qualified worker in Settings.";
      }
      if (data.profileIssue === "reporter_unavailable") {
        return "Praxis cannot confirm worker reporting. Check the worker connection in Settings and refresh task results.";
      }
    }
    return data && availability[data.availability];
  });
  protected readonly individualRequests = computed(() => this.data()?.requests.filter(({ collaboration }) => !collaboration) ?? []);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.generation++);
    effect(() => {
      if (this.heldTicket() && this.workspaceId()) {
        untracked(() => {
          this.generation++;
          this.saved.set(null);
          this.busy.set(false);
          this.open.set(true);
          this.refresh();
        });
      }
    });
  }

  protected toggle(): void {
    this.open.update((open) => !open);
    if (this.open()) this.refresh();
    else {
      this.generation++;
      this.saved.set(null);
      this.busy.set(false);
      this.notice.set("");
      this.error.set("");
    }
  }

  protected refresh(): void {
    void this.run({ kind: "list", workspaceId: this.workspaceId() });
  }

  protected create(event: SubmitEvent): void {
    event.preventDefault();
    const scope = this.data();
    const form = event.currentTarget;
    if (this.busy() || scope?.availability !== "ready" || !scope.workspaceId || !(form instanceof HTMLFormElement) || !form.checkValidity()) return;
    const values = new FormData(form);
    const text = (name: string) => String(values.get(name) ?? "").trim();
    const lines = (name: string) => text(name).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const checkout = scope.checkouts.find(({ checkoutId }) => checkoutId === text("checkout"));
    if (!checkout) return;
    const workflow = scope.workflows.find(({ findingKey, revision }) => `${findingKey}/${revision}` === text("workflow"));
    const heldTicket = this.heldTicket();
    const input = { workspaceId: scope.workspaceId, repositoryId: checkout.repositoryId, checkoutId: checkout.checkoutId,
      objective: text("objective"), base: text("base"), acceptance: lines("acceptance"), ownedPaths: lines("ownedPaths"),
      dependencies: lines("dependencies"), uncertainties: lines("uncertainties"),
      ...(values.has("requiresTerminalGit") && { requiresTerminalGit: true }),
      ...(heldTicket && { heldTicket }),
      ...(workflow && { workflow: { findingKey: workflow.findingKey, revision: workflow.revision, skillDigest: workflow.skill.digest } }) };
    if (!input.acceptance.length || !input.ownedPaths.length) {
      this.error.set("Enter at least one explicit acceptance criterion and one allowed path.");
      return;
    }
    const digest = JSON.stringify(input);
    if (this.submitted?.digest !== digest) this.submitted = { digest, key: crypto.randomUUID() };
    void this.run({ kind: "create", submissionId: this.submitted.key, ...input }, form);
  }

  private describeStage(stage: string): string {
    return Object.hasOwn(stageMessages, stage) ? stageMessages[stage] : "Native state " + stage;
  }

  protected operationStatus(request: ManagerDelegationView_Serialize["requests"][number]): OperationStatus {
    const { stage, result } = request;
    const needsReview = stage !== "unverified" && Object.hasOwn(stageMessages, stage);
    const observed = needsReview && this.activity.cards().find(({ requestId }) => requestId === request.requestId);
    if (observed) return activityOperation(observed);
    const warns = needsReview || stage === "unverified" || result?.status === "review_required" || result?.status === "interrupted";
    return {
      label: this.describeStage(stage),
      severity: result?.status === "complete" ? "success" : warns ? "warning" : "information",
      ...(stage === "pending_approval" && { nextAction: "Open the exact Activity request to review." }),
    };
  }

  protected collaborationAction({ request, form }: { request: ManagerDelegationRequest_Deserialize; form?: HTMLFormElement }): void {
    if (request.workspaceId === this.data()?.workspaceId) void this.run(request, form);
  }

  protected retryVerification(requestId: string, runId: string): void {
    const data = this.data();
    const resultMatches = (request: ManagerDelegationView_Serialize["requests"][number] | null) =>
      request?.requestId === requestId && request.result?.runId === runId && request.result.retryAvailable;
    if (data?.workspaceId && (data.requests.some(resultMatches) ||
      data.collaborations.some(({ coordinator }) => coordinator.attempts.some(({ task }) => resultMatches(task))))) {
      void this.run({ kind: "retry_verification", workspaceId: data.workspaceId, requestId, runId });
    }
  }

  protected requestResume(requestId: string, { input, form }: { input: ResumeInput; form: HTMLFormElement }): void {
    const workspaceId = this.data()?.workspaceId;
    if (workspaceId) void this.run({ kind: "request_resume", workspaceId, requestId, ...input }, form);
  }

  private async run(request: ManagerDelegationRequest_Deserialize, form?: HTMLFormElement): Promise<void> {
    if (!this.open() || this.busy()) return;
    const attempt = ++this.generation;
    const workspace = this.workspaceId();
    this.busy.set(true);
    this.error.set("");
    this.notice.set("");
    try {
      const result = await this.bridge.managerDelegation(request);
      if (attempt !== this.generation || workspace !== this.workspaceId()) return;
      if (result.status === "error") {
        if (["locked", "denied", "conflict"].includes(result.error.code)) this.saved.set(null);
        this.error.set(result.error.message);
        return;
      }
      if (request.workspaceId && result.data.workspaceId !== request.workspaceId) return;
      this.saved.set(result.data);
      if (result.data.created && request.kind === "create") {
        this.submitted = undefined;
        form?.reset();
        this.notice.set("Task requested. Inspect and approve its exact scope in Activity.");
      } else if (request.kind === "request_collaboration_attempt" && result.data.created) {
        this.notice.set("Role attempt requested. Review its exact scope in Activity.");
      } else if (request.kind === "create_collaboration") {
        form?.reset();
        this.notice.set("Collaboration plan saved. Request Activity approval for each worker.");
      } else if (request.kind === "record_collaboration_entry") {
        form?.reset();
        this.notice.set("Shared entry recorded.");
      } else if (request.kind === "request_resume" && result.data.resumeRequestId) {
        form?.reset();
        this.notice.set("Resume requested. Open Activity to review the held attempt and guidance.");
      } else if (request.kind === "retry_verification") this.notice.set("Checking the retained worker result again.");
    } catch {
      if (attempt === this.generation) this.error.set("Prepared delegation is unavailable. Refresh and retry.");
    } finally {
      if (attempt === this.generation) this.busy.set(false);
    }
  }
}
