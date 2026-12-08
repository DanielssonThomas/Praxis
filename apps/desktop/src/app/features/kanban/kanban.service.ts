import { Injectable, computed, inject, signal } from "@angular/core";
import type { KanbanBoard, KanbanError, KanbanExecutionReceipt, KanbanExecutionRequest, KanbanForecastRequest, KanbanIssueTarget, KanbanLinkReceipt } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { WorkspaceOperatorService } from "../../native/workspace-operator.service";
import { settlePending } from "../../ui/ticket-intake/pending-intake";
import { PreviewCleanupService } from "./preview-cleanup.service";
import { groupByNativeStatus } from "./kanban.model";
import type { KanbanStage, KanbanTaskFeedback } from "./kanban.model";

const unavailableMessage = "The desktop task board is unavailable.";
const operatorMessage = "An operator credential is required.";
const executionMessages: Record<KanbanExecutionRequest["kind"], string> = {
  preview: "Opening the verification screenshot.",
  retry: "Requesting verification retry.",
  open_preview: "Starting the verified worker application.",
  close_preview: "Closing the owned preview application.",
  archive: "Requesting review of the exact settled run.",
  release_merged: "Checking the reviewed merge and releasing the exact checkout.",
  stop: "Requesting review of the active run.",
  message: "Requesting review of the worker message.",
};

@Injectable()
export class KanbanService {
  private readonly bridge = inject(DesktopBridge);
  private readonly access = inject(WorkspaceOperatorService);
  private readonly board = signal<KanbanBoard | null>(null);
  private readonly cleanup = inject(PreviewCleanupService);
  readonly failedPreviews = computed(() => {
    const board = this.board();
    return this.cleanup.failed().filter(request => board?.selectedWorkspaceId === request.workspaceId ||
      board?.tasks.some(task => task.execution?.workspaceId === request.workspaceId && task.execution.board === request.board));
  });
  readonly stage = signal<KanbanStage>("loading");
  readonly busy = signal(false);
  readonly status = signal("Loading the native task board.");
  readonly taskFeedback = signal<KanbanTaskFeedback | null>(null);
  readonly columns = computed(() => groupByNativeStatus(this.board()?.tasks ?? []));
  readonly selectedWorkspaceId = computed(() => this.board()?.selectedWorkspaceId);
  readonly firstTicket = computed(() => {
    const ticket = this.board()?.firstTicket;
    return ticket?.workspaceId === this.selectedWorkspaceId() ? ticket : undefined;
  });
  readonly firstTicketTask = computed(() => {
    const nativeId = this.firstTicket()?.nativeId;
    return nativeId ? this.board()?.tasks.find((task) => task.nativeId === nativeId) : undefined;
  });
  readonly canLink = computed(() => this.board()?.provider.available === true);
  readonly providerMessage = computed(() => {
    const provider = this.board()?.provider;
    return provider && !provider.available
      ? provider.reason ?? "GitHub issue linking is unavailable."
      : "";
  });

  constructor() {
    if (!this.bridge.available) {
      this.stage.set("unavailable");
      this.status.set(unavailableMessage);
      return;
    }
    if (this.access.isLocked("kanban")) {
      this.setLocked();
      this.status.set("Kanban is locked.");
    }
    this.access.connect("kanban", {
      read: () => this.refresh(),
      unlock: () => this.unlock(""),
      disconnect: (hostFailed) => {
        this.setLocked();
        if (hostFailed) {
          this.stage.set("unavailable");
          this.status.set(unavailableMessage);
        } else this.status.set(operatorMessage);
      },
    });
  }

  refresh(): Promise<void> {
    return this.load(() => this.bridge.kanbanList());
  }

  async recoverFirstTicket(): Promise<void> {
    const ticket = this.firstTicket();
    if (!ticket || ticket.nativeId || this.busy() || !this.access.canRead("kanban")) return;
    this.busy.set(true);
    this.status.set("Checking the original first-ticket receipt.");
    try {
      const result = await this.bridge.kanbanIntake({ action: "resume_first_ticket", workspaceId: ticket.workspaceId });
      if (!this.access.canRead("kanban")) return;
      if (result.status === "error") { this.status.set("The first-ticket receipt is unavailable. Reopen this workspace and retry."); return; }
      if (result.data.receiptId !== ticket.receiptId || result.data.status !== "saved" || result.data.openTicket.board !== ticket.board) {
        this.status.set("The original ticket save is unresolved. Retry the check to recover the same ticket."); return;
      }
      await settlePending(ticket);
    } catch {
      this.status.set("The first-ticket receipt check failed. Retry the check for the original ticket.");
      return;
    } finally { this.busy.set(false); }
    await this.refresh();
  }

  unlock(credential: string): Promise<void> {
    return this.load(() => this.bridge.kanbanUnlock(credential), credential);
  }

  async lock(): Promise<void> {
    if (this.busy()) return;
    this.access.lock("kanban");
    this.busy.set(true);
    this.setLocked();
    this.status.set("Kanban is locked.");
    try {
      await this.bridge.kanbanLock();
    } catch {
      this.status.set("The Kanban session could not be locked.");
    } finally {
      this.busy.set(false);
    }
  }

  async link(target: KanbanIssueTarget): Promise<void> {
    if (this.busy() || !this.access.canRead("kanban") || !this.canLink()) return;
    this.busy.set(true);
    this.showTaskFeedback(target.nativeId, "Verifying the GitHub issue.");
    try {
      const result = await this.bridge.kanbanLinkIssue(target);
      if (!this.access.canRead("kanban")) return;
      if (result.status === "error") this.showActionFailure(target.nativeId, result.error);
      else {
        this.addVerifiedIssue(result.data);
        this.showTaskFeedback(target.nativeId, "GitHub issue linked.");
      }
    } catch {
      this.showTaskFeedback(target.nativeId, "The issue link is unavailable.");
    } finally {
      this.busy.set(false);
    }
  }

  async saveForecast(request: KanbanForecastRequest): Promise<void> {
    if (this.busy() || !this.access.canRead("kanban")) return;
    this.busy.set(true);
    this.showTaskFeedback(request.cardId, "Saving the provisional forecast.");
    try {
      const result = await this.bridge.kanbanSaveForecast(request);
      if (!this.access.canRead("kanban")) return;
      if (result.status === "error") {
        this.showActionFailure(request.cardId, result.error);
        return;
      }
      this.showTaskFeedback(request.cardId, `Forecast revision ${result.data.revision} saved.`);
      const board = await this.bridge.kanbanList();
      if (!this.access.canRead("kanban")) return;
      if (board.status === "ok") this.board.set(board.data);
      else this.showActionFailure(request.cardId, board.error);
    } catch {
      this.showTaskFeedback(request.cardId, "The forecast or its refreshed view is unavailable. Retry or refresh the board.");
    } finally {
      this.busy.set(false);
    }
  }

  async ticketExecution(request: KanbanExecutionRequest): Promise<KanbanExecutionReceipt | undefined> {
    if (this.busy() || !this.access.canRead("kanban")) return;
    this.busy.set(true);
    this.showTaskFeedback(request.nativeId, executionMessages[request.kind]);
    try {
      const result = await this.bridge.kanbanTicketExecution(request);
      if (!this.access.canRead("kanban")) return;
      if (result.status === "error") {
        this.showActionFailure(request.nativeId, result.error);
        return;
      }
      if (result.data.kind === "release_merged") {
        const board = await this.bridge.kanbanList();
        if (!this.access.canRead("kanban")) return;
        if (board.status === "ok") this.board.set(board.data);
        this.showTaskFeedback(request.nativeId, result.data.retention === "removed"
          ? "Released the exact Worker checkout."
          : "Release recorded. Refresh to see the latest checkout retention.");
        return result.data;
      }
      if (result.data.kind !== "retry") {
        this.showTaskFeedback(request.nativeId, result.data.kind === "open_preview" ? "Interactive preview opened in your browser."
          : result.data.kind === "close_preview" ? "Interactive preview closed."
            : result.data.kind === "archive" ? "Archive requested. Review the exact ticket and run in Activity."
              : result.data.kind === "stop" ? "Stop review requested. Approve the exact ticket and run in Activity."
                : result.data.kind === "message" ? "Message review requested. Check the note in Activity." : "");
        return result.data;
      }
      const board = await this.bridge.kanbanList();
      if (!this.access.canRead("kanban")) return;
      if (board.status === "ok") {
        this.board.set(board.data);
        this.showTaskFeedback(request.nativeId, "Checking the retained result again. Refresh for the latest verification.");
      } else this.showActionFailure(request.nativeId, board.error);
      return result.data;
    } catch {
      this.showTaskFeedback(request.nativeId, "The retained worker result is unavailable.");
    } finally {
      this.busy.set(false);
    }
    return undefined;
  }

  async dismissInteractivePreview(request: Extract<KanbanExecutionRequest, { kind: "close_preview" }>): Promise<void> {
    await this.cleanup.close(request);
  }

  async open(target: KanbanIssueTarget): Promise<void> {
    if (this.busy() || !this.access.canRead("kanban")) return;
    this.busy.set(true);
    try {
      const result = await this.bridge.kanbanOpenIssue(target);
      if (result.status === "error") this.showActionFailure(target.nativeId, result.error);
      else this.showTaskFeedback(target.nativeId, "GitHub issue opened in the browser.");
    } catch {
      this.showTaskFeedback(target.nativeId, "The GitHub issue could not open in the browser.");
    } finally {
      this.busy.set(false);
    }
  }

  invalidIssue(nativeId: string): void {
    this.showTaskFeedback(nativeId, "Enter a GitHub issue as owner/repo#42.");
  }

  private async load(
    request: DesktopBridge["kanbanList"],
    credential?: string,
  ): Promise<void> {
    if (this.busy() || (credential === undefined && !this.access.canRead("kanban"))) return;
    if (credential !== undefined) this.access.beginUnlock("kanban", credential);
    this.busy.set(true);
    this.taskFeedback.set(null);
    this.status.set("Loading the native task board.");
    try {
      const result = await request();
      if (result.status === "ok") {
        const authorized = credential === undefined
          ? this.access.canRead("kanban") : this.access.acceptUnlock("kanban", credential);
        if (!authorized) return;
        this.board.set(result.data);
        const first = result.data.firstTicket;
        if (first?.nativeId && first.workspaceId === result.data.selectedWorkspaceId) {
          void settlePending(first).catch(() => undefined);
        }
        this.stage.set("ready");
        this.status.set(result.data.tasks.length ? "" : "No tasks on the selected Hermes board.");
      } else if (result.error?.kind === "operator_required") {
        this.setLocked();
        this.status.set(operatorMessage);
      } else if (result.error?.kind === "setup_required") {
        this.board.set(null);
        this.stage.set("setup");
        this.status.set("Configure the local Hermes board to view its tasks.");
      } else {
        this.showLoadFailure(errorMessage(result.error), result.error?.kind === "scope_unavailable");
      }
    } catch {
      this.showLoadFailure(unavailableMessage);
    } finally {
      this.busy.set(false);
    }
  }

  private setLocked(): void {
    this.board.set(null);
    this.taskFeedback.set(null);
    this.stage.set("locked");
  }

  private showLoadFailure(message: string, scopeDenied = false): void {
    if (scopeDenied || this.access.isManaged("kanban")) this.setLocked();
    else this.stage.set(this.board() ? "ready" : "unavailable");
    this.status.set(message);
  }

  private showActionFailure(nativeId: string, error: KanbanError): void {
    if (error?.kind === "operator_required" || error?.kind === "scope_unavailable") {
      this.setLocked();
      this.status.set(errorMessage(error));
      return;
    }
    this.showTaskFeedback(nativeId, errorMessage(error));
  }

  private showTaskFeedback(nativeId: string, message: string): void {
    this.taskFeedback.set({ nativeId, message });
  }

  private addVerifiedIssue({ taskId, issue }: KanbanLinkReceipt): void {
    this.board.update((board) => board && ({
      ...board,
      tasks: board.tasks.map((task) => (
        task.task.id === taskId && !task.links.some((link) =>
          link.repository === issue.repository && link.number === issue.number
        )
          ? { ...task, links: [...task.links, issue] }
          : task
      )),
    }));
  }
}

function errorMessage(error: KanbanError | undefined): string {
  switch (error?.kind) {
    case "host": return error.details.message;
    case "operator_required": return operatorMessage;
    case "scope_unavailable": return "The configured operator scope is unavailable for this board.";
    case "invalid_forecast": return "Enter ordered time ranges, whole token ranges and a forecast basis.";
    case "forecast_stale": return "The forecast changed. Refresh the board before editing.";
    case "invalid_issue": return "Enter a valid GitHub issue as owner/repo#42.";
    case "issue_not_found": return "The task or GitHub issue is unavailable.";
    case "provider_denied": return "GitHub did not authorize access to this issue.";
    case "browser_unavailable": return "The GitHub issue could not open in the browser.";
    case "ticket_execution_unavailable": return "The ticket action could not be verified. Refresh the board and review the current result.";
    case "preview_browser_unavailable": return "The interactive preview could not open in the browser.";
    default: return unavailableMessage;
  }
}
