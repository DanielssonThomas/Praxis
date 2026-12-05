import { Component, effect, inject, input, signal, untracked } from "@angular/core";
import type { IntakeSource, InvestigationDecisionKind, JiraConnection, JiraInvestigation, JiraIssueSnapshot, JiraResource } from "../../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../../native/workspace-operator.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { OperatorUnlockMolecule } from "../../../ui/operator-unlock/operator-unlock-molecule.component";
import { JiraEvidenceMolecule } from "./jira-evidence-molecule.component";
import { TicketImportMolecule } from "./ticket-import-molecule.component";
import { hasIssueForRelatedReads, jiraOperations, jiraResourceKey, jiraResourceName } from "./jira-investigation.model";
import type { JiraAction } from "./jira-investigation.model";

const scope = "jira-investigation";

@Component({
  selector: "praxis-jira-investigation",
  imports: [ButtonAtom, OperatorUnlockMolecule, JiraEvidenceMolecule, TicketImportMolecule],
  templateUrl: "./jira-investigation-organism.component.html",
  styleUrl: "./jira-investigation-organism.component.css",
})
export class JiraInvestigationOrganism {
  private readonly bridge = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private attempt = 0;
  readonly selectedWorkspace = input<string | null>();
  protected readonly native = this.bridge.available;
  protected readonly expanded = signal(false);
  protected readonly current = signal<JiraInvestigation | null>(null);
  protected readonly busy = signal<JiraAction | null>(null);
  protected readonly feedback = signal("");
  protected readonly kind = signal<JiraResource["kind"]>("jira_issue");
  protected readonly draft = signal<JiraResource[]>([]);
  protected readonly onDevice = signal(false);
  private readonly connection = signal<JiraConnection | null>(null);
  protected readonly operations = jiraOperations;
  protected readonly name = jiraResourceName;
  protected readonly key = jiraResourceKey;
  protected readonly scopeComplete = hasIssueForRelatedReads;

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
    void this.request("load", () => this.bridge.unlockJiraInvestigation(credential), "", credential);
  }

  protected reload(): void {
    void this.request("load", () => this.bridge.readJiraInvestigation(this.connection()));
  }

  protected chooseConnection(value: string): void {
    if (value !== "bearer" && value !== "atlassian_mcp") return;
    this.reset();
    this.connection.set(value);
    this.reload();
  }

  protected connectionLabel(connection: JiraConnection | null | undefined): string {
    return connection === "atlassian_mcp" ? "Existing Atlassian sign-in" : "Scoped Jira credential";
  }

  protected importSource(view: JiraInvestigation, site: string, issue: JiraIssueSnapshot): IntakeSource {
    return { provider: "jira", site, projectId: issue.project.id, issueKey: issue.key,
      ...(view.connection === "atlassian_mcp" && { connection: view.connection }) };
  }

  protected chooseKind(value: string): void {
    if (value === "jira_issue" || value === "jira_fields" || value === "jira_transitions" || value === "jira_links") this.kind.set(value);
  }

  protected addResource(event: SubmitEvent, project: string, target: string): void {
    event.preventDefault();
    const projectId = project.trim();
    const kind = this.kind();
    const identifier = target.trim().toUpperCase();
    const validProject = /^[1-9]\d{0,18}$/u;
    const validTarget = kind === "jira_fields" ? validProject : /^[A-Z][A-Z0-9_]{0,39}-[1-9]\d{0,18}$/u;
    if (!validProject.test(projectId) || !validTarget.test(identifier)) {
      this.feedback.set("Enter the Jira project ID and a valid issue key or issue type ID.");
      return;
    }
    const resource: JiraResource = kind === "jira_fields" ? { kind, projectId, issueTypeId: identifier } : { kind, projectId, issueKey: identifier };
    if (this.draft().some((item) => this.key(item) === this.key(resource))) {
      this.feedback.set("That read is already in the proposed scope.");
      return;
    }
    if (this.draft().length >= (this.current()?.connection === "atlassian_mcp" ? 1 : 8)) return;
    this.draft.update((resources) => [...resources, resource]);
    this.feedback.set("");
  }

  protected removeResource(index: number): void {
    this.draft.update((resources) => resources.filter((_, offset) => offset !== index));
  }

  protected decide(decision: InvestigationDecisionKind): void {
    const view = this.current();
    if (!view?.workspace || !view.site) return;
    const { workspace, site } = view;
    if (decision === "approve" && (!view.connected || !this.onDevice() || !this.draft().length || !this.scopeComplete(this.draft()))) return;
    void this.request("decision", () => this.bridge.decideJiraInvestigation({
      workspaceId: workspace.id, provider: view.provider, site,
      contextId: view.context.id, resources: this.scopeComplete(this.draft()) ? this.draft() : [], decision,
      ...(view.connectionRevision && { connectionRevision: view.connectionRevision }),
    }, view.connection ?? null), decision === "approve" ? "Jira approval saved." : "Jira decline saved.");
  }

  protected setMirror(enabled: boolean): void {
    void this.request("mirror", () => this.bridge.setJiraMirrorEnabled(enabled, this.current()?.connection ?? null));
  }

  protected revoke(): void {
    const view = this.current();
    const consent = view?.consent;
    if (!consent || consent.status !== "approved") return;
    void this.request("revoke", () => this.bridge.revokeJiraInvestigation({
      workspaceId: consent.workspaceId, consentId: consent.id,
    }, view.connection ?? null), "Jira approval revoked.");
  }

  protected investigate(resource: JiraResource): void {
    const view = this.current();
    const consent = view?.consent;
    if (!view?.canInvestigate || !consent) return;
    void this.request("investigate", () => this.bridge.runJiraInvestigation({
      workspaceId: consent.workspaceId, consentId: consent.id, contextId: consent.context.id,
      operation: this.operations[resource.kind].code, resource,
    }, view.connection ?? null), "Jira evidence updated.");
  }

  private reset(): void {
    this.attempt += 1;
    this.busy.set(null);
    this.current.set(null);
    this.draft.set([]);
    this.onDevice.set(false);
    this.kind.set("jira_issue");
    this.feedback.set("");
  }

  private async request(
    action: JiraAction, perform: () => ReturnType<DesktopBridge["readJiraInvestigation"]>, success = "", credential?: string,
  ): Promise<void> {
    const busy = this.busy();
    if ((busy && !(busy === "investigate" && action === "revoke"))
      || (credential === undefined && !this.operator.canRead(scope))) return;
    if (credential !== undefined) this.operator.beginUnlock(scope, credential);
    const attempt = ++this.attempt;
    this.busy.set(action);
    this.feedback.set(action === "investigate" ? "Reading the approved Jira resource…" : "");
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
      this.connection.set(result.data.connection ?? null);
      if (action === "decision") {
        this.draft.set([]);
        this.onDevice.set(false);
      }
      this.feedback.set(success);
    } catch {
      if (this.isCurrent(attempt, credential !== undefined)) this.feedback.set("Jira investigation is unavailable.");
    } finally {
      if (attempt === this.attempt) this.busy.set(null);
    }
  }

  private isCurrent(attempt: number, unlocking: boolean): boolean {
    return attempt === this.attempt && (unlocking || this.operator.canRead(scope));
  }
}
