import { Component, DestroyRef, computed, inject, input, signal } from "@angular/core";
import type { ManagerDelegationRequest_Deserialize, ManagerDelegationView_Serialize } from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";

const availability = {
  workspace_required: "Select a workspace in Settings.",
  runtime_unavailable: "The managed Hermes dispatcher is unavailable for prepared delegation.",
  profile_required: "Select a qualified prepared worker profile in Settings.",
  checkout_required: "Register a Git checkout in the selected workspace.",
  ready: "",
};

@Component({
  selector: "praxis-manager-delegation",
  imports: [ButtonAtom],
  templateUrl: "./manager-delegation-organism.component.html",
  styleUrl: "./manager-delegation-organism.component.css",
})
export class ManagerDelegationOrganism {
  private readonly bridge = inject(DesktopBridge);
  private readonly saved = signal<ManagerDelegationView_Serialize | null>(null);
  private generation = 0;
  private submitted?: { digest: string; key: string };
  readonly workspaceId = input<string>();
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
    return data && availability[data.availability];
  });

  constructor() { inject(DestroyRef).onDestroy(() => this.generation++); }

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
    if (this.busy() || scope?.availability !== "ready" || !scope.workspaceId || !(event.currentTarget instanceof HTMLFormElement)) return;
    const values = new FormData(event.currentTarget);
    const text = (name: string) => String(values.get(name) ?? "").trim();
    const lines = (name: string) => text(name).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const checkout = scope.checkouts.find(({ checkoutId }) => checkoutId === text("checkout"));
    if (!checkout) return;
    const workflow = scope.workflows.find(({ findingKey, revision }) => `${findingKey}/${revision}` === text("workflow"));
    const input = { workspaceId: scope.workspaceId, repositoryId: checkout.repositoryId, checkoutId: checkout.checkoutId,
      objective: text("objective"), base: text("base"), acceptance: lines("acceptance"), ownedPaths: lines("ownedPaths"),
      dependencies: lines("dependencies"), uncertainties: lines("uncertainties"),
      ...(workflow && { workflow: { findingKey: workflow.findingKey, revision: workflow.revision, skillDigest: workflow.skill.digest } }) };
    if (!input.acceptance.length || !input.ownedPaths.length) {
      this.error.set("Enter at least one explicit acceptance criterion and one allowed path.");
      return;
    }
    const digest = JSON.stringify(input);
    if (this.submitted?.digest !== digest) this.submitted = { digest, key: crypto.randomUUID() };
    void this.run({ kind: "create", submissionId: this.submitted.key, ...input });
  }

  protected archive(requestId: string): void {
    const data = this.data();
    if (data?.workspaceId && data.requests.some((request) =>
      request.requestId === requestId && request.stage === "done" && request.result?.status === "complete")) {
      void this.run({ kind: "archive_reviewed", workspaceId: data.workspaceId, requestId });
    }
  }

  private async run(request: ManagerDelegationRequest_Deserialize): Promise<void> {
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
      if (result.data.created) this.notice.set("Task requested. Inspect and approve its exact scope in Activity.");
      else if (request.kind === "archive_reviewed") this.notice.set("The settled native task was archived. Check its workspace retention below.");
    } catch {
      if (attempt === this.generation) this.error.set("Prepared delegation is unavailable. Refresh and retry.");
    } finally {
      if (attempt === this.generation) this.busy.set(false);
    }
  }
}
