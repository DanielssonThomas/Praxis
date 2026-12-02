import { Component, effect, inject, input, signal, untracked } from "@angular/core";
import type {
  InvestigationDecisionKind, InvestigationOperation, InvestigationResource, InvestigationUnknown, IssueSection,
  ProviderInvestigation,
} from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../../native/workspace-operator.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../../ui/operator-unlock/operator-unlock-molecule.component";

import type { ProviderInvestigationAction } from "./provider-investigation.model";
import { TicketImportMolecule } from "./ticket-import-molecule.component";

const scope = "investigation";

@Component({
  selector: "praxis-provider-investigation",
  imports: [ButtonAtom, OperatorUnlockMolecule, TicketImportMolecule],
  templateUrl: "./provider-investigation-organism.component.html",
  styleUrl: "./provider-investigation-organism.component.css",
})
export class ProviderInvestigationOrganism {
  private readonly bridge = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private attempt = 0;
  readonly selectedWorkspace = input<string | null>();
  protected readonly native = this.bridge.available;
  protected readonly expanded = signal(false);
  protected readonly current = signal<ProviderInvestigation | null>(null);
  protected readonly busy = signal<ProviderInvestigationAction | null>(null);
  protected readonly feedback = signal("");
  protected readonly kind = signal<InvestigationResource["kind"]>("issue");
  protected readonly draft = signal<InvestigationResource[]>([]);
  protected readonly onDevice = signal(false);
  protected readonly sectionLabels: Record<IssueSection, string> = {
    requirements: "Requirements heading", acceptance_criteria: "Acceptance criteria heading",
  };
  protected readonly unknownLabels: Record<InvestigationUnknown, string> = {
    workflow_rules: "Workflow rules and transitions",
    issue_field_schema: "Custom fields, required fields and GitHub Projects workflows",
    requirements_location: "Where requirements are recorded",
    missing_issue_body: "Issue body unavailable for some examples",
    missing_issue_types: "Issue types unavailable for some repositories",
  };

  constructor() {
    if (!this.native) return;
    this.operator.connect(scope, {
      read: () => this.reload(),
      unlock: () => this.unlock(""),
      disconnect: () => {
        this.reset();
        this.feedback.set("Local operator access is unavailable.");
      },
    }, () => this.expanded());
    effect(() => {
      const selected = this.selectedWorkspace();
      untracked(() => {
        if (selected !== undefined && selected !== this.current()?.workspace?.id) {
          this.reset();
          if (this.expanded()) this.reload();
        }
      });
    });
  }

  protected toggle(): void {
    if (this.expanded()) this.reset();
    this.expanded.update((open) => !open);
  }

  protected unlock(credential: string): void {
    void this.request("load", () => this.bridge.unlockProviderInvestigation(credential), "", credential);
  }

  protected reload(): void {
    void this.request("load", () => this.bridge.readProviderInvestigation());
  }

  protected chooseKind(value: string): void {
    if (value === "issue" || value === "repository" || value === "issue_types") this.kind.set(value);
  }

  protected addResource(event: SubmitEvent, repository: HTMLInputElement, issueNumber: HTMLInputElement): void {
    event.preventDefault();
    const name = repository.value.trim().toLowerCase();
    const kind = this.kind();
    if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/u.test(name) || name.endsWith("/.") || name.endsWith("/..")) {
      this.feedback.set("Enter a GitHub repository as owner/repository.");
      return;
    }
    const number = issueNumber.valueAsNumber;
    if (kind === "issue" && (!Number.isSafeInteger(number) || number < 1)) {
      this.feedback.set("Enter a positive GitHub issue number.");
      return;
    }
    const resource: InvestigationResource = kind === "issue" ? { kind, repository: name, issueNumber: number } : { kind, repository: name };
    if (this.draft().some((item) => this.resourceKey(item) === this.resourceKey(resource))) {
      this.feedback.set("That read is already in the proposed scope.");
    } else {
      this.draft.update((resources) => [...resources, resource]);
      this.feedback.set("");
      issueNumber.value = "";
    }
  }

  protected removeResource(index: number): void {
    this.draft.update((resources) => resources.filter((_, offset) => offset !== index));
  }

  protected decide(decision: InvestigationDecisionKind): void {
    const view = this.current();
    const workspace = view?.workspace;
    if (!workspace || (decision === "approve" && (!view.connected || !this.onDevice() || !this.draft().length))) return;
    void this.request("decision", () => this.bridge.decideProviderInvestigation({
      workspaceId: workspace.id, provider: view.provider, site: view.site,
      contextId: view.context.id, resources: this.draft(), decision,
    }), decision === "approve" ? "Approval saved." : "Decline saved.");
  }

  protected revoke(): void {
    const consent = this.current()?.consent;
    if (!consent || consent.status !== "approved") return;
    void this.request("revoke", () => this.bridge.revokeProviderInvestigation({
      workspaceId: consent.workspaceId, consentId: consent.id,
    }), "Approval revoked.");
  }

  protected investigate(resource: InvestigationResource): void {
    const view = this.current();
    const consent = view?.consent;
    if (!view?.canInvestigate || !consent) return;
    const operation: InvestigationOperation = ({
      issue: "read_issue", repository: "sample_issues", issue_types: "read_issue_types",
    } as const)[resource.kind];
    void this.request("investigate", () => this.bridge.runProviderInvestigation({
      workspaceId: consent.workspaceId, consentId: consent.id, contextId: consent.context.id, operation, resource,
    }), "GitHub observations updated.");
  }

  protected resourceName(resource: InvestigationResource): string {
    return resource.kind === "issue" ? `${resource.repository}#${resource.issueNumber}` : resource.repository;
  }

  protected resourceKey(resource: InvestigationResource): string {
    return `${resource.kind}:${this.resourceName(resource)}`;
  }

  protected operationLabel(resource: InvestigationResource): string {
    switch (resource.kind) {
      case "issue": return "Read issue";
      case "repository": return "Sample recent issues";
      case "issue_types": return "Read repository issue types";
    }
  }

  private reset(): void {
    this.attempt += 1;
    this.busy.set(null);
    this.current.set(null);
    this.draft.set([]);
    this.onDevice.set(false);
    this.kind.set("issue");
    this.feedback.set("");
  }

  private async request(
    action: ProviderInvestigationAction, perform: () => ReturnType<DesktopBridge["readProviderInvestigation"]>, success = "", credential?: string,
  ): Promise<void> {
    const busy = this.busy();
    if ((busy && !(busy === "investigate" && action === "revoke"))
      || (credential === undefined && !this.operator.canRead(scope))) return;
    if (credential !== undefined) this.operator.beginUnlock(scope, credential);
    const attempt = ++this.attempt;
    this.busy.set(action);
    this.feedback.set(action === "investigate" ? "Reading approved GitHub evidence…" : "");
    try {
      const result = await perform();
      if (!this.isCurrent(attempt, credential !== undefined)) return;
      if (result.status === "error") {
        const { code, message } = result.error;
        if (code === "locked" || code === "denied" || code === "conflict") this.current.set(null);
        this.feedback.set(code === "locked" ? "" : message);
        return;
      }
      if (credential !== undefined && !this.operator.acceptUnlock(scope, credential)) return;
      this.current.set(result.data);
      if (action === "decision") {
        this.draft.set([]);
        this.onDevice.set(false);
      }
      this.feedback.set(success);
    } catch {
      if (this.isCurrent(attempt, credential !== undefined)) this.feedback.set("Provider investigation is unavailable.");
    } finally {
      if (attempt === this.attempt) this.busy.set(null);
    }
  }

  private isCurrent(attempt: number, unlocking: boolean): boolean {
    return attempt === this.attempt && (unlocking || this.operator.canRead(scope));
  }
}
