import { Component, inject, input, signal } from "@angular/core";
import type { HeldTicket, ImportPreview, IntakeSource, KanbanTask } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../app/native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../../app/native/workspace-operator.service";
import { ButtonAtom } from "../../ui/button";

@Component({
  selector: "praxis-ticket-import",
  imports: [ButtonAtom],
  templateUrl: "./ticket-import-molecule.component.html",
  styleUrl: "./ticket-import-molecule.component.css",
})
export class TicketImportMolecule {
  readonly workspaceId = input.required<string>();
  readonly source = input.required<IntakeSource>();
  readonly label = input.required<string>();
  private readonly bridge = inject(DesktopBridge);
  private readonly access = inject(WorkspaceOperatorService);
  protected readonly preview = signal<ImportPreview | null>(null);
  protected readonly saved = signal<HeldTicket | null>(null);
  protected readonly ticket = signal<KanbanTask | null>(null);
  protected readonly busy = signal(false);
  protected readonly feedback = signal("");
  private requestId = "";

  protected async review(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.preview.set(null);
    this.saved.set(null);
    this.ticket.set(null);
    try {
      if (!this.access.canRead("kanban")) throw new Error();
      const result = await this.bridge.kanbanImportPreview({workspaceId: this.workspaceId(), source: this.source()});
      if (result.status !== "ok" || !this.access.canRead("kanban")) throw new Error();
      this.requestId = crypto.randomUUID();
      this.preview.set(result.data);
      this.feedback.set(result.data.explicit.length
        ? "Review the requirements before saving. This preview has not created a ticket."
        : "Confirmation is disabled until the preview includes explicit requirements.");
    } catch { this.feedback.set("Unlock Kanban and read this exact issue under an approved provider scope before importing."); }
    finally { this.busy.set(false); }
  }

  protected decline(): void {
    this.preview.set(null);
    this.feedback.set("Import dismissed. No save request sent.");
  }

  protected async confirm(): Promise<void> {
    const preview = this.preview();
    if (!preview || this.busy() || !this.access.canRead("kanban")) return;
    this.busy.set(true);
    try {
      const result = await this.bridge.kanbanIntake({workspaceId: this.workspaceId(), source: this.source(),
        requestId: this.requestId, revision: preview.revision, title: preview.title, requirements: preview.explicit.join("\n")});
      if (result.status !== "ok" || !this.access.canRead("kanban")) throw new Error();
      if (result.data.status === "pending") this.feedback.set("Readback pending. Retry to check the existing receipt.");
      else {
        this.saved.set(result.data.openTicket);
        this.preview.set(null);
        this.feedback.set(`Saved on ${result.data.openTicket.board}: ${result.data.openTicket.nativeId}.`);
      }
    } catch { this.feedback.set("Save not confirmed. Check operator access and refresh the preview if the observation changed."); }
    finally { this.busy.set(false); }
  }

  protected async open(): Promise<void> {
    const saved = this.saved();
    if (!saved || this.busy() || !this.access.canRead("kanban")) return;
    this.busy.set(true);
    try {
      const result = await this.bridge.kanbanList();
      const task = result.status === "ok" && result.data.tasks.find(t => t.nativeId === saved.nativeId && t.task.id === saved.taskId);
      if (!task || !this.access.canRead("kanban")) throw new Error();
      this.ticket.set(task);
    } catch { this.feedback.set("The saved ticket could not be read from this board."); }
    finally { this.busy.set(false); }
  }
}
