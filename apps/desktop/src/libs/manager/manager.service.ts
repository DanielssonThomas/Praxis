import { computed, inject, Injectable, signal } from "@angular/core";
import { DesktopBridge } from "../../app/native/desktop-bridge.service";

import { ticketIntent } from "../ui/ticket-intake";
import type {
  ManagerCatalogEntry, ManagerContext, ManagerFrame, ManagerMessage, ManagerTurnRequest, ManagerWorkspaceInit, UsageMeasurement, WorkflowError,
} from "../../app/native/desktop-bridge.service";
import { managerCards } from "./manager-view";
import type { ManagerCardSelection, ManagerProgress, ManagerTurn } from "./models/manager-view.model";

const settled = new Set(["completed", "failed", "interrupted", "stopped"]);

@Injectable({ providedIn: "root" })
export class ManagerService {
  private readonly native = inject(DesktopBridge);
  private generation = 0;
  private unlockGeneration = 0;
  private workspaceVisit = 0;
  private openingWorkspaceVisit: number | undefined;
  private queuedDeviceVisit: number | undefined;
  private deviceUnlocked = false;
  private devicePaused = false;
  private resetting = false;
  private catalogRequest = 0;
  private skillRequest = 0;
  private skillRead = this.native.observedRead("manager_skills");
  private readonly skillFailure = signal("");
  private readonly skillOperation = signal<string | undefined>(undefined);
  private refreshingSkills = false;
  private readonly pending = signal<ManagerTurnRequest | null>(null);
  private readonly selection = signal<ManagerCardSelection | null>(null);
  readonly supported = this.native.available;
  readonly unlocked = signal(false);
  readonly ticketSeed = signal<{ workspace: string; text: string } | null>(null);
  readonly active = signal(false);
  readonly unlocking = signal(false);
  readonly reconnectable = computed(() => this.pending() !== null && !this.active());
  readonly history = signal<readonly ManagerMessage[]>([]);
  private readonly workspaceHistory = signal<readonly ManagerMessage[]>([]);
  private readonly verifiedWorkspaceView = signal(false);
  readonly hasConversation = computed(() => this.conversationGroups().some((group) => group.history.length || group.turns.length));
  readonly conversationGroups = computed(() => [
    { kind: "manager", history: this.history(), turns: this.turns().filter(({ workspaceId }) => !workspaceId) },
    ...(this.verifiedWorkspaceView() ? [
      { kind: "workspace", history: this.workspaceHistory(), turns: this.turns().filter(({ workspaceId }) => workspaceId) },
    ] : []),
  ]);
  readonly workspaceInit = signal<ManagerWorkspaceInit | null>(null);
  readonly verifiedManagerVisit = this.verifiedWorkspaceView.asReadonly();
  readonly verifiedWorkspaceId = computed(() => this.verifiedWorkspaceView() ? this.workspaceInit()?.workspaceId : undefined);
  readonly workspaceInitStatus = computed(() => {
    if (!this.verifiedWorkspaceView()) return "";
    switch (this.workspaceInit()?.state) {
      case "eligible": return "Workspace /init is ready to start.";
      case "preparing": return "Preparing workspace /init…";
      case "retryable": return "Run /init to resume workspace preparation. Manager chat is available.";
      case "running": return "Hermes is learning the selected workspace…";
      case "ready": return "Workspace /init complete. Run /init to refresh registered repository knowledge.";
      case "skipped": return "Repository discovery was skipped. You can use Manager now.";
      case "unavailable": return "The selected workspace folder is unavailable. You can use Manager now.";
      case "waiting": return this.workspaceInit()?.canRefresh ? "Run /init to learn about the registered repositories." : "";
      case "failed": return "Workspace /init did not complete. Run /init to refresh when you are ready.";
      case "uncertain": return "Hermes may already have accepted workspace /init. Praxis kept the attempt and will not resubmit it.";
      default: return "";
    }
  });
  readonly turns = signal<readonly ManagerTurn[]>([]);
  readonly toolsets = signal<ManagerCatalogEntry[] | null>(null);
  readonly skillCommands = signal<readonly ManagerCatalogEntry[]>([]);
  readonly selectedCard = this.selection.asReadonly();
  private readonly usage = signal<UsageMeasurement | null>(null);
  private readonly context = signal<ManagerContext | null>(null);
  readonly composerContext = computed(() => this.unlocked()
    ? { context: this.context(), usage: this.usage(), skillFailure: this.skillFailure(), skillOperation: this.skillOperation(),
        replying: this.active() && this.pending() !== null }
    : null);
  readonly progress = signal<ManagerProgress | null>(null);
  readonly status = signal(this.supported ? "" : "The desktop Manager connection is unavailable.");

  unlockDevice(visit: number): void {
    if (visit !== this.workspaceVisit || this.native.review.selection()?.action === "lock_manager" ||
        (this.devicePaused && !this.unlocked())) return;
    if (this.unlocking() || this.resetting) {
      if (this.openingWorkspaceVisit !== visit) this.queuedDeviceVisit = visit;
      return;
    }
    void this.unlock("", true);
  }

  prepareWorkspaceView(): number {
    this.verifiedWorkspaceView.set(false);
    this.queuedDeviceVisit = undefined;
    return ++this.workspaceVisit;
  }

  leaveWorkspaceView(visit: number): void {
    if (visit === this.workspaceVisit) this.prepareWorkspaceView();
  }

  private resumeDeviceUnlock(): void {
    const visit = this.queuedDeviceVisit;
    this.queuedDeviceVisit = undefined;
    if (visit !== undefined) this.unlockDevice(visit);
  }

  revokeDevice(): void {
    if (this.deviceUnlocked) void this.lock(false);
  }

  async unlock(token: string, fromDevice = false): Promise<void> {
    if (this.unlocking() || this.resetting) return;
    const generation = ++this.unlockGeneration;
    const visit = this.workspaceVisit;
    this.openingWorkspaceVisit = visit;
    this.deviceUnlocked = fromDevice;
    this.verifiedWorkspaceView.set(false);
    this.unlocking.set(true);
    try {
      const result = await this.native.unlockManager(token);
      if (generation !== this.unlockGeneration) return;
      if (result.status === "error") {
        if (visit === this.workspaceVisit) this.status.set(this.message(result.error, "The manager connection is unavailable."));
        return;
      }
      if (this.turns().length === 0) this.history.set(result.data.messages);
      this.context.set(result.data.context);
      this.unlocked.set(true);
      if (visit !== this.workspaceVisit) return;
      const initialization = result.data.workspaceInit ?? null;
      const oldWorkspace = this.workspaceInit()?.workspaceId;
      if (initialization?.workspaceId !== oldWorkspace) {
        this.turns.update((turns) => turns.filter(({ workspaceId }) => !workspaceId));
        if (this.pending()?.intent) {
          this.generation++;
          this.pending.set(null);
          this.active.set(false);
          this.progress.set(null);
        }
      }
      this.workspaceInit.set(initialization);
      if (!this.turns().some(({ workspaceId }) => workspaceId)) this.workspaceHistory.set(result.data.workspaceHistory ?? []);
      this.verifiedWorkspaceView.set(true);
      this.status.set(this.pending() ? "Reconnect to continue the current turn." : "");
      if (fromDevice && initialization && !this.pending()) {
        if (initialization.state === "eligible") {
          this.queue({ turnId: crypto.randomUUID(), prompt: "/init", intent: "initial", workspaceId: initialization.workspaceId });
        } else if (["running", "preparing"].includes(initialization.state) && initialization.turnId && initialization.intent) {
          this.queue({ turnId: initialization.turnId, prompt: "/init", intent: initialization.intent, workspaceId: initialization.workspaceId });
        }
      }
    } catch {
      if (generation === this.unlockGeneration && visit === this.workspaceVisit) {
        this.status.set("The manager connection is unavailable.");
      }
    } finally {
      if (generation === this.unlockGeneration) {
        this.openingWorkspaceVisit = undefined;
        this.unlocking.set(false);
        this.resumeDeviceUnlock();
      }
    }
  }

  async lock(pauseDevice = true): Promise<void> {
    this.unlockGeneration++;
    this.openingWorkspaceVisit = undefined;
    this.queuedDeviceVisit = undefined;
    this.deviceUnlocked = false;
    if (pauseDevice) this.devicePaused = true;
    this.unlocking.set(true);
    this.unlocked.set(false);
    this.closeToolsets();
    this.skillRequest++;
    this.skillRead = this.native.observedRead("manager_skills");
    this.skillFailure.set("");
    this.skillOperation.set(undefined);
    this.refreshingSkills = false;
    this.skillCommands.set([]);
    this.generation++;
    this.active.set(false);
    this.progress.set(null);
    this.context.set(null);
    this.usage.set(null);
    this.status.set("Manager locked.");
    this.verifiedWorkspaceView.set(false);
    this.workspaceHistory.set([]);
    this.turns.update((turns) => turns.filter(({ workspaceId }) => !workspaceId));
    if (this.pending()?.intent) this.pending.set(null);
    this.workspaceInit.set(null);
    try {
      await this.native.lockManager();
    } catch {
      this.status.set("The manager connection is unavailable.");
    } finally {
      this.unlocking.set(false);
      this.resumeDeviceUnlock();
    }
  }

  async refreshSkillCommands(): Promise<void> {
    if (!this.unlocked() || this.refreshingSkills) return;
    this.refreshingSkills = true;
    const request = ++this.skillRequest;
    try {
      const { result, details, operationId } = await this.skillRead.run(() => this.native.managerCatalog("skills"));
      if (request === this.skillRequest && this.unlocked()) {
        this.skillCommands.set(result.status === "ok" ? result.data : []);
        this.skillFailure.set(result.status === "ok" ? "" : details);
        this.skillOperation.set(operationId);
      }
    } catch {
      if (request === this.skillRequest) {
        this.skillCommands.set([]);
        this.skillFailure.set("Workspace Activity history unavailable.");
        this.skillOperation.set(undefined);
      }
    } finally {
      if (request === this.skillRequest) this.refreshingSkills = false;
    }
  }

  async showToolsets(): Promise<string | undefined> {
    if (!this.unlocked()) return "Open Manager before checking its Hermes capabilities.";
    const request = ++this.catalogRequest;
    const unavailable = "Hermes could not report the current Manager catalog.";
    try {
      const result = await this.native.managerCatalog("tools");
      if (request !== this.catalogRequest || !this.unlocked()) return;
      if (result.status === "error") {
        if (result.error?.code === "denied" || result.error?.code === "locked") {
          this.unlocked.set(false);
          this.closeToolsets();
        }
        return this.message(result.error, unavailable);
      }
      this.toolsets.set(result.data);
    } catch {
      if (request === this.catalogRequest) return unavailable;
    }
  }

  closeToolsets(): void {
    this.catalogRequest++;
    this.toolsets.set(null);
  }

  async reset(): Promise<string | undefined> {
    if (!this.supported) return "The desktop Manager connection is unavailable.";
    if (!this.unlocked()) return "Open Manager with the operator token before resetting.";
    if (this.active() || this.pending()) return "Wait for the current Manager turn to settle before resetting.";
    if (this.resetting) return "Manager reset is already in progress.";
    this.resetting = true;
    try {
      const result = await this.native.resetManager();
      if (result.status === "error") {
        if (result.error?.code === "denied" || result.error?.code === "locked") this.unlocked.set(false);
        return this.message(result.error, "The Manager conversation could not be reset. Try again.");
      }
      this.history.set([]);
      this.turns.update((turns) => turns.filter(({ workspaceId }) => workspaceId));
      this.context.set(null);
      this.usage.set(null);
      this.closeCard();
      if (this.unlocked()) this.status.set("");
    } catch {
      return "The Manager conversation could not be reset. Try again.";
    } finally {
      this.resetting = false;
      this.resumeDeviceUnlock();
    }
  }

  submit(prompt: string): string | undefined {
    if (this.resetting) return "Wait for the Manager reset to finish.";
    if (!this.supported) return "The desktop Manager connection is unavailable.";
    if (!this.unlocked()) return "Open Manager before sending.";
    if (this.pending()) return this.active() ? "Message not sent. Your draft is still here." : "Reconnect to continue the current turn.";
    const text = ticketIntent(prompt);
    if (text !== undefined) {
      const workspace = this.verifiedWorkspaceId();
      if (!workspace) return "Select and verify the workspace before drafting a ticket.";
      if (this.ticketSeed()?.workspace === workspace) return "Finish the current held ticket first.";
      this.ticketSeed.set({ workspace, text });
      return;
    }
    const request: ManagerTurnRequest = { turnId: crypto.randomUUID(), prompt };
    if (prompt.trim().toLowerCase() === "/init") {
      if (!this.verifiedWorkspaceView()) return "Wait for Manager to verify the selected workspace.";
      const workspace = this.workspaceInit();
      if (workspace?.state === "uncertain") return "Workspace /init is unresolved. Reopen Manager to check whether Hermes reported the run.";
      if (workspace?.state === "retryable" && workspace.turnId && workspace.intent) {
        this.queue({ turnId: workspace.turnId, prompt: "/init", intent: workspace.intent, workspaceId: workspace.workspaceId });
        return;
      }
      if (!workspace?.canRefresh) return "Register a repository in the selected workspace before using /init.";
      request.prompt = "/init";
      request.workspaceId = workspace.workspaceId;
      request.intent = "refresh";
    }
    this.queue(request);
  }

  private queue(request: ManagerTurnRequest): void {
    const { turnId, prompt, workspaceId } = request;
    this.turns.update((turns) => [...turns, {
      id: turnId,
      prompt,
      workspaceId: workspaceId ?? undefined,
      response: "",
      cards: [],
      dismissedCards: [],
      presentedCards: false,
    }].slice(-24));
    this.pending.set(request);
    if (request.intent) this.setWorkspaceInitState("preparing");
    void this.reconnect();
  }

  async reconnect(): Promise<void> {
    const request = this.pending();
    if (!request || !this.unlocked() || this.active()) return;
    const generation = ++this.generation;
    this.active.set(true);
    const hasReply = this.turns().some((turn) => turn.id === request.turnId && turn.response.trim());
    this.progress.set({ turnId: request.turnId, label: hasReply ? "Reconnecting to the manager…" : "Waiting for the manager…",
      actions: [], showWithReply: hasReply });
    this.status.set("");
    try {
      const result = await this.native.managerTurn(request, (frame) => {
        if (generation === this.generation) this.onFrame(request, frame);
      });
      if (generation !== this.generation) return;
      if (result.status === "error") {
        if (result.error?.code === "denied" || result.error?.code === "locked") this.unlocked.set(false);
        if (request.intent && result.error?.code === "conflict") {
          this.pending.set(null);
          this.setWorkspaceInitState("uncertain");
          this.status.set("");
          return;
        }
        if (request.intent && ["setup_required", "unavailable", "interrupted", "busy"].includes(result.error?.code ?? "")) {
          this.releaseWorkspaceTurn(request, this.message(result.error, "Workspace /init could not continue."));
          return;
        }
        if (result.error?.code === "invalid_input") {
          this.pending.set(null);
          if (request.intent) {
            this.turns.update((turns) => turns.filter(({ id }) => id !== request.turnId));
            this.setWorkspaceInitState("waiting");
            this.status.set(this.message(result.error, "Praxis could not resume workspace /init."));
            return;
          }
          if (request.prompt.trimStart().startsWith("/")) {
            this.turns.update((turns) => turns.filter(({ id }) => id !== request.turnId));
            this.status.set("Hermes skill command unavailable. Check the name and your Hermes profile.");
            return;
          }
        }
        this.status.set(this.message(result.error, "The manager stream was interrupted. Reconnect to continue."));
      } else if (this.pending()?.turnId === request.turnId && !this.status()) {
        if (request.intent) this.releaseWorkspaceTurn(request, "Workspace /init could not continue.");
        else this.status.set("The manager stream was interrupted. Reconnect to continue.");
      }
    } catch {
      if (generation === this.generation) {
        if (request.intent) this.releaseWorkspaceTurn(request, "Workspace /init could not continue.");
        else this.status.set("The manager stream was interrupted. Reconnect to continue.");
      }
    } finally {
      if (generation === this.generation) {
        this.active.set(false);
        this.progress.set(null);
      }
    }
  }

  private releaseWorkspaceTurn(request: ManagerTurnRequest, message: string): void {
    const { turnId, workspaceId, intent } = request;
    this.pending.set(null);
    this.turns.update((turns) => turns.filter(({ id }) => id !== turnId));
    this.workspaceInit.update((workspace) => workspace?.workspaceId === workspaceId && workspace
      ? { ...workspace, state: "retryable", canRefresh: false, turnId, intent } : workspace);
    this.status.set(message);
  }

  selectCard(turnId: string, key: string): void {
    this.selection.set({ turnId, key });
  }

  closeCard(): void {
    this.selection.set(null);
  }

  dismiss(turnId: string, card: string): void {
    this.turns.update((turns) => turns.map((turn) => turn.id === turnId ? {
      ...turn,
      cards: turn.cards.filter(({ key }) => key !== card),
      dismissedCards: [...turn.dismissedCards, card],
    } : turn));
    this.closeCard();
  }

  private onFrame(request: ManagerTurnRequest, frame: ManagerFrame): void {
    if (frame.kind !== "snapshot") return;
    const { turnId, intent, workspaceId } = request;
    if (intent && workspaceId !== this.workspaceInit()?.workspaceId) return;
    const { snapshot, usage, resources, actions, context } = frame;
    if (snapshot.status === "unknown") {
      if (intent) {
        this.setWorkspaceInitState("uncertain");
        this.pending.set(null);
      }
      this.progress.set(null);
      this.status.set("The current Manager turn is unresolved. Reconnect to continue.");
      return;
    }
    const terminal = settled.has(snapshot.status);
    if (intent) this.setWorkspaceInitState(terminal ? snapshot.status === "completed" ? "ready" : "failed" : "running");
    if (terminal) {
      if (!intent) {
        this.usage.set(usage);
        if (snapshot.status === "completed" || context) this.context.set(context ?? null);
      }
      this.progress.set(null);
    } else {
      const needsApproval = snapshot.status === "waiting_for_approval";
      const label = needsApproval ? "Waiting for approval…"
        : snapshot.status === "queued" ? "Waiting for the manager…"
        : snapshot.status === "stopping" ? "Stopping…" : "Working on your request…";
      this.progress.set({ turnId, label, actions: actions ?? [], showWithReply: needsApproval || snapshot.status === "stopping" });
    }
    this.turns.update((turns) => turns.map((turn) => {
      if (turn.id !== turnId) return turn;
      const output = snapshot.output;
      const response = output.availability === "available"
        ? (output.truncated ? "Earlier output omitted.\n" : "") + output.text
        : terminal && !turn.response ? output.reason : turn.response;
      if (!resources) return { ...turn, response };
      const cards = managerCards(resources).filter(({ key }) => !turn.dismissedCards.includes(key));
      const selected = this.selection();
      if (selected?.turnId === turn.id && !cards.some(({ key }) => key === selected.key)) {
        this.closeCard();
      }
      if (!turn.presentedCards && cards.length > 0) {
        this.selectCard(turn.id, cards[0].key);
      }
      return { ...turn, response, cards, presentedCards: turn.presentedCards || cards.length > 0 };
    }));
    if (terminal) this.pending.set(null);
    this.status.set(terminal && snapshot.status !== "completed" ? `Hermes reported the turn as ${snapshot.status}.` : "");
  }

  private setWorkspaceInitState(state: ManagerWorkspaceInit["state"]): void {
    this.workspaceInit.update((workspace) => workspace ? { ...workspace, state,
      canRefresh: state === "ready" || state === "failed" || (state === "waiting" && workspace.canRefresh) } : null);
  }

  private message(error: WorkflowError | undefined, fallback: string): string {
    return error?.code && typeof error.message === "string" ? error.message : fallback;
  }
}
