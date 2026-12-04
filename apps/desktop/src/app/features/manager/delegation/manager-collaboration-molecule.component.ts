import { Component, computed, input, output, signal, type TemplateRef } from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import type {
  CollaborationPlan, CollaborationRole, ManagerDelegationRequest_Deserialize, ManagerDelegationView_Serialize,
} from "../../../../generated/desktop-ipc";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import type { ResumeTemplateContext } from "./manager-resume.model";

@Component({
  selector: "praxis-manager-collaboration",
  imports: [ButtonAtom, NgTemplateOutlet],
  templateUrl: "./manager-collaboration-molecule.component.html",
  styleUrl: "./manager-collaboration-molecule.component.css",
})
export class ManagerCollaborationMolecule {
  readonly data = input.required<ManagerDelegationView_Serialize>();
  readonly busy = input.required<boolean>();
  readonly action = output<{
    request: Extract<ManagerDelegationRequest_Deserialize, {
      kind: "create_collaboration" | "request_collaboration_attempt" | "record_collaboration_entry";
    }>;
    form?: HTMLFormElement;
  }>();
  readonly retry = output<{ requestId: string; runId: string }>();
  readonly resumeForm = input.required<TemplateRef<ResumeTemplateContext>>();
  protected readonly planning = signal(false);
  protected readonly workerCount = signal(2);
  protected readonly roleNumbers = computed(() => [1, 2, 3, 4].slice(0, this.workerCount()));
  private readonly submissionIds = new Map<string, string>();

  protected varyWorkers(delta: number): void {
    if (!this.busy()) this.workerCount.update((count) => Math.max(2, Math.min(4, count + delta)));
  }

  protected create(event: SubmitEvent): void {
    event.preventDefault();
    const data = this.data();
    const workspaceId = data.workspaceId;
    const form = event.currentTarget;
    if (this.busy() || !workspaceId || !data.collaboration?.enabled || !(form instanceof HTMLFormElement) || !form.checkValidity()) return;
    const values = new FormData(form);
    const text = (name: string) => String(values.get(name) ?? "").trim();
    const lines = (name: string) => text(name).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const checkout = data.checkouts.find(({ checkoutId }) => checkoutId === text("checkout"));
    if (!checkout) return;
    const fields = {
      workspaceId, repositoryId: checkout.repositoryId, checkoutId: checkout.checkoutId,
      objective: text("objective"), base: text("base"), coordinator: text("coordinator"), acceptance: lines("acceptance"),
      workers: this.roleNumbers().map((role) => ({
        name: text("worker-name-" + role), objective: text("worker-objective-" + role), ownedPaths: lines("worker-paths-" + role),
      })),
    };
    this.action.emit({ request: { kind: "create_collaboration", ...fields, submissionId: this.submissionId(JSON.stringify(fields)) }, form });
  }

  protected roles(plan: CollaborationPlan): CollaborationRole[] {
    return [plan.coordinator, ...plan.workers];
  }

  protected requestAttempt(plan: CollaborationPlan, role: CollaborationRole): void {
    const { workspaceId, collaboration } = this.data();
    if (!this.busy() && workspaceId && collaboration?.enabled && role.canRequest) {
      this.action.emit({ request: {
        kind: "request_collaboration_attempt", workspaceId, planId: plan.id, roleId: role.id,
        submissionId: this.submissionId(plan.id + "/" + role.id + "/" + role.attempts.length),
      } });
    }
  }

  protected recordEntry(event: SubmitEvent, planId: string): void {
    event.preventDefault();
    const { workspaceId } = this.data();
    const form = event.currentTarget;
    if (!workspaceId || this.busy() || !(form instanceof HTMLFormElement) || !form.checkValidity()) return;
    const values = new FormData(form);
    const entryKind = values.get("kind");
    const text = String(values.get("text") ?? "").trim();
    if (text && (entryKind === "fact" || entryKind === "decision" || entryKind === "message" || entryKind === "evidence")) {
      this.action.emit({ request: { kind: "record_collaboration_entry", workspaceId, planId, entryKind, text }, form });
    }
  }

  private submissionId(key: string): string {
    const previous = this.submissionIds.get(key);
    if (previous) return previous;
    if (this.submissionIds.size >= 32) this.submissionIds.clear();
    const id = crypto.randomUUID();
    this.submissionIds.set(key, id);
    return id;
  }
}
