import { Injectable, inject, signal } from "@angular/core";
import type { KanbanExecutionRequest } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../native/workspace-operator.service";

type ClosePreview = Extract<KanbanExecutionRequest, { kind: "close_preview" }>;

@Injectable({ providedIn: "root" })
export class PreviewCleanupService {
  private readonly desktop = inject(DesktopBridge);
  private readonly operator = inject(WorkspaceOperatorService);
  private readonly closing = new Set<string>();
  readonly failed = signal<ClosePreview[]>([]);

  async close(request: ClosePreview): Promise<void> {
    if (this.closing.has(request.previewId)) return;
    this.closing.add(request.previewId);
    try {
      const result = this.operator.canRead("kanban") ? await this.desktop.kanbanTicketExecution(request) : undefined;
      if (result?.status === "ok" && result.data.kind === "close_preview") {
        this.failed.update(records => records.filter(record => record.previewId !== request.previewId));
        return;
      }
    } catch {
      // Preserve the original handle for a scoped retry below.
    } finally {
      this.closing.delete(request.previewId);
    }
    this.failed.update(records => records.some(record => record.previewId === request.previewId) ? records : [...records, request]);
  }
}
