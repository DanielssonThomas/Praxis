import { Component, DestroyRef, computed, inject, input, signal } from "@angular/core";
import { DesktopBridge } from "../../../native/desktop-bridge.service";
import type {
  ManagerWorkflowRequest_Deserialize, ManagerWorkflowView_Serialize, WorkflowConcern, WorkflowProposal, WorkflowReviewState, WorkflowSource,
} from "../../../native/desktop-bridge.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";

const concernLabels: Record<WorkflowConcern["kind"], string> = {
  missing_requirements: "Where are the explicit requirements?",
  missing_field: "Is the required Jira field populated?",
  ambiguous_field: "Does this field contain requirements for this issue?",
  conflict: "Which of the conflicting requirements should apply?",
  incomplete: "Can the example be reviewed within the supported evidence limits?",
  schema_unavailable: "Can the approved project and issue type metadata be read?",
  schema_changed: "Does the current Jira field schema match this example?",
};

const reviewLabels: Record<WorkflowReviewState, string> = {
  queued: "Review queued", active: "Review in progress", completed: "Review completed",
  escalated: "Review needs attention", held: "Review held",
};

@Component({
  selector: "praxis-manager-workflow",
  host: { "[class.panel-open]": "open()" },
  imports: [ButtonAtom],
  templateUrl: "./workflow-organism.component.html",
  styleUrl: "./workflow-organism.component.css",
})
export class WorkflowOrganism {
  private readonly native = inject(DesktopBridge);
  private readonly saved = signal<ManagerWorkflowView_Serialize | null>(null);
  private generation = 0;
  readonly workspaceId = input<string>();
  protected readonly view = computed(() => {
    const data = this.saved();
    const scope = this.workspaceId();
    return !scope || data?.workspaceId === scope ? data : null;
  });
  protected readonly open = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal("");
  protected readonly task = signal("");
  protected readonly reviewLabels = reviewLabels;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.generation++);
  }

  protected toggle(): void {
    if (this.open()) {
      this.generation++;
      this.open.set(false);
      this.busy.set(false);
      this.saved.set(null);
      this.task.set("");
    } else {
      this.open.set(true);
      this.refresh();
    }
  }

  protected refresh(): void { void this.run({ kind: "list", workspaceId: this.workspaceId() }); }

  protected inspect(evidenceDigest: string): void {
    const workspaceId = this.view()?.workspaceId;
    if (workspaceId) void this.run({ kind: "inspect_example", workspaceId, evidenceDigest });
  }

  protected propose(evidenceDigest: string): void {
    const taskId = this.task();
    const data = this.view();
    if (data?.workspaceId && data.inspected?.evidenceDigest === evidenceDigest && data.tasks.some(({ id }) => id === taskId)) {
      void this.run({ kind: "propose", workspaceId: data.workspaceId, taskId, evidenceDigest });
    }
  }

  protected review({ findingKey, revision, stale, decision }: WorkflowProposal): void {
    const workspaceId = this.view()?.workspaceId;
    if (workspaceId && !stale && !decision) void this.run({ kind: "review", workspaceId, findingKey, revision });
  }

  protected decide(draft: WorkflowProposal, reason: string, approve: boolean): void {
    const rationale = reason.trim();
    const workspaceId = this.view()?.workspaceId;
    if (!workspaceId || !rationale || draft.decision || draft.stale) return;
    const selection = { workspaceId, findingKey: draft.findingKey, revision: draft.revision, rationale };
    if (!approve) void this.run({ kind: "reject", ...selection });
    else if (draft.approval && this.view()?.inspected?.evidenceDigest === draft.evidenceDigest) {
      void this.run({ kind: "approve", ...selection, expected: draft.approval });
    }
  }

  protected label(source: WorkflowSource): string {
    return source.provider === "github" ? `${source.repository} #${source.issueNumber}` : `${source.issueKey} · ${source.site}`;
  }

  protected concern(item: WorkflowConcern): string {
    return concernLabels[item.kind] + (item.selectors.length ? ` (${item.selectors.join(", ")})` : "");
  }

  private async run(request: ManagerWorkflowRequest_Deserialize): Promise<void> {
    if (this.busy() || !this.open()) return;
    const generation = ++this.generation;
    const scope = this.workspaceId();
    this.error.set("");
    this.busy.set(true);
    try {
      const result = await this.native.managerWorkflow(request);
      if (generation !== this.generation || scope !== this.workspaceId()) return;
      if (result.status === "error") {
        if (result.error.code === "conflict" || result.error.code === "locked" || result.error.code === "denied") this.saved.set(null);
        this.error.set(result.error.message);
        return;
      }
      if (request.workspaceId && result.data.workspaceId !== request.workspaceId) return;
      const prior = this.view()?.inspected;
      const inspected = result.data.inspected ?? (request.kind !== "list" && prior
        && result.data.examples.some(({ evidenceDigest }) => evidenceDigest === prior.evidenceDigest) ? prior : null);
      this.saved.set({ ...result.data, inspected });
    } catch {
      if (generation === this.generation) this.error.set("Workflow curation is unavailable. Refresh to retry.");
    } finally {
      if (generation === this.generation) this.busy.set(false);
    }
  }
}
