import { computed, inject, Injectable, signal } from "@angular/core";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import type {
  ManagerCatalogEntry, ManagerContext, ManagerFrame, ManagerMessage, UsageMeasurement, WorkflowError,
} from "../../native/desktop-bridge.service";
import { managerCards } from "./manager-view.model";
import type { ManagerCardSelection, ManagerProgress, ManagerTurn } from "./manager-view.model";

const settled = new Set(["completed", "failed", "interrupted", "stopped"]);

@Injectable({ providedIn: "root" })
export class ManagerService {
  private readonly native = inject(DesktopBridge);
  private generation = 0;
  private deviceAttempted = false;
  private resetting = false;
  private catalogRequest = 0;
  private skillRequest = 0;
  private refreshingSkills = false;
  private readonly pending = signal<{ turnId: string; prompt: string } | null>(null);
  private readonly selection = signal<ManagerCardSelection | null>(null);
  readonly supported = this.native.available;
  readonly unlocked = signal(false);
  readonly active = signal(false);
  readonly unlocking = signal(false);
  readonly reconnectable = computed(() => this.pending() !== null && !this.active());
  readonly history = signal<readonly ManagerMessage[]>([]);
  readonly turns = signal<readonly ManagerTurn[]>([]);
  readonly toolsets = signal<ManagerCatalogEntry[] | null>(null);
  readonly skillCommands = signal<readonly ManagerCatalogEntry[]>([]);
  readonly selectedCard = this.selection.asReadonly();
  private readonly usage = signal<UsageMeasurement | null>(null);
  private readonly context = signal<ManagerContext | null>(null);
  readonly composerContext = computed(() => this.unlocked() ? { context: this.context(), usage: this.usage() } : null);
  readonly progress = signal<ManagerProgress | null>(null);
  readonly status = signal(this.supported ? "" : "The desktop Manager connection is unavailable.");

  unlockDevice(): void {
    if (this.deviceAttempted) return;
    this.deviceAttempted = true;
    if (!this.unlocked()) void this.unlock("");
  }

  async unlock(token: string): Promise<void> {
    if (this.unlocking() || this.resetting) return;
    this.unlocking.set(true);
    try {
      const result = await this.native.unlockManager(token);
      if (result.status === "error") {
        this.status.set(this.message(result.error, "The manager connection is unavailable."));
        return;
      }
      if (this.turns().length === 0) this.history.set(result.data.messages);
      this.context.set(result.data.context);
      this.unlocked.set(true);
      this.status.set(this.pending() ? "Reconnect to continue the current turn." : "");
    } catch {
      this.status.set("The manager connection is unavailable.");
    } finally {
      this.unlocking.set(false);
    }
  }

  async lock(): Promise<void> {
    this.unlocking.set(true);
    this.unlocked.set(false);
    this.closeToolsets();
    this.skillRequest++;
    this.refreshingSkills = false;
    this.skillCommands.set([]);
    this.generation++;
    this.active.set(false);
    this.progress.set(null);
    this.context.set(null);
    this.usage.set(null);
    this.status.set("Manager locked.");
    try {
      await this.native.lockManager();
    } catch {
      this.status.set("The manager connection is unavailable.");
    } finally {
      this.unlocking.set(false);
    }
  }

  async refreshSkillCommands(): Promise<void> {
    if (!this.unlocked() || this.refreshingSkills) return;
    this.refreshingSkills = true;
    const request = ++this.skillRequest;
    try {
      const result = await this.native.managerCatalog("skills");
      if (request === this.skillRequest && this.unlocked()) {
        this.skillCommands.set(result.status === "ok" ? result.data : []);
      }
    } catch {
      if (request === this.skillRequest) this.skillCommands.set([]);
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
      this.turns.set([]);
      this.context.set(null);
      this.usage.set(null);
      this.closeCard();
      if (this.unlocked()) this.status.set("");
    } catch {
      return "The Manager conversation could not be reset. Try again.";
    } finally {
      this.resetting = false;
    }
  }

  submit(prompt: string): string | undefined {
    if (this.resetting) return "Wait for the Manager reset to finish.";
    if (!this.supported) return "The desktop Manager connection is unavailable.";
    if (!this.unlocked()) return "Open Manager before sending.";
    if (this.pending()) return this.active() ? "Wait for the current turn." : "Reconnect to continue the current turn.";
    const turnId = crypto.randomUUID();
    this.turns.update((turns) => [...turns, {
      id: turnId,
      prompt,
      response: "",
      cards: [],
      dismissedCards: [],
      presentedCards: false,
    }].slice(-24));
    this.pending.set({ turnId, prompt });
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
        if (generation === this.generation) this.onFrame(request.turnId, frame);
      });
      if (generation !== this.generation) return;
      if (result.status === "error") {
        if (result.error?.code === "denied" || result.error?.code === "locked") this.unlocked.set(false);
        if (result.error?.code === "invalid_input") {
          this.pending.set(null);
          if (request.prompt.trimStart().startsWith("/")) {
            this.turns.update((turns) => turns.filter(({ id }) => id !== request.turnId));
            this.status.set("Hermes skill command unavailable. Check the name and your Hermes profile.");
            return;
          }
        }
        this.status.set(this.message(result.error, "The manager stream was interrupted. Reconnect to continue."));
      } else if (this.pending()?.turnId === request.turnId && !this.status()) {
        this.status.set("The manager stream was interrupted. Reconnect to continue.");
      }
    } catch {
      if (generation === this.generation) this.status.set("The manager stream was interrupted. Reconnect to continue.");
    } finally {
      if (generation === this.generation) {
        this.active.set(false);
        this.progress.set(null);
      }
    }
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

  private onFrame(turnId: string, frame: ManagerFrame): void {
    if (frame.kind !== "snapshot") return;
    const { snapshot, usage, resources, actions, context } = frame;
    if (snapshot.status === "unknown") {
      this.progress.set(null);
      this.status.set("The current Manager turn is unresolved. Reconnect to continue.");
      return;
    }
    const terminal = settled.has(snapshot.status);
    if (terminal) {
      this.usage.set(usage);
      if (snapshot.status === "completed" || context) this.context.set(context ?? null);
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

  private message(error: WorkflowError | undefined, fallback: string): string {
    return error?.code && typeof error.message === "string" ? error.message : fallback;
  }
}
