import { Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked, viewChild } from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import type { HermesWorkerDestinationReview } from "../../../generated/desktop-ipc";
import {
  DesktopBridge, type SetupCodexStatus, type SetupConnectionTest, type SetupEffort, type SetupEnvironment, type SetupInventory, type SetupModelChoice,
  type SetupProgress, type SetupProviderKind, type SetupProviderPage,
} from "../../../app/native/desktop-bridge.service";
import { HostLaunchService } from "../../../app/native/host-launch.service";
import { ButtonAtom } from "../../ui/button";
import type { SetupAttempt } from "../models/setup-activity.model";
import { SetupActivity } from "../setup-activity.service";
import { managerSetupFor } from "./setup-platform";
import { setupRoles, type SetupRole } from "./models/setup-model-selection.model";
import { effortLabels, preferredEffort, preferredModel } from "./model-selection";
import { SetupAgentImportMolecule } from "./setup-agent-import-molecule.component";
import { SetupOperationMolecule } from "./setup-operation-molecule.component";
import type { SetupOperation } from "./models/setup-operation.model";

const setupScanRetryMs = 1_000;
const codexSignInPollMs = 1_000;
@Component({
  selector: "praxis-setup",
  imports: [ButtonAtom, NgTemplateOutlet, SetupOperationMolecule, SetupAgentImportMolecule],
  templateUrl: "./setup-guide-organism.component.html",
  styleUrl: "./setup-guide-organism.component.css",
})
export class SetupGuideOrganism {
  readonly workspaceEntry = input(false);
  readonly connectionSettings = input(false);
  readonly workspaceRequested = output<void>();
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly activity = inject(SetupActivity);
  private activeAttempt: SetupAttempt | null = null;
  protected readonly busy = this.activity.busy;
  private readonly bridge = inject(DesktopBridge);
  private readonly setupTitle = viewChild<ElementRef<HTMLHeadingElement>>("setupTitle");
  private readonly signInStatus = viewChild<ElementRef<HTMLParagraphElement>>("signInStatus");
  private readonly waitingTitle = viewChild<ElementRef<HTMLHeadingElement>>("waitingTitle");
  private providerSelectedByUser = false;
  private readonly environment = signal<SetupEnvironment | null>(null);
  protected readonly platformFailed = signal(false);
  protected readonly platform = computed(() => {
    const environment = this.environment();
    return environment ? managerSetupFor(environment) : null;
  });
  protected readonly host = inject(HostLaunchService);
  protected readonly inventory = signal<SetupInventory | null>(null);
  protected readonly showingAdvanced = signal(false);
  protected readonly checklist = computed(() => {
    const inventory = this.inventory();
    return inventory && !inventory.manual && !this.showingAdvanced() ? inventory : null;
  });
  protected readonly scanning = signal(false);
  protected readonly waitingForSetup = signal(false);
  protected readonly operation = signal<SetupOperation | null>(null);
  private downloadedForSignIn = false;
  protected readonly providerKind = signal<SetupProviderKind | null>(null);
  protected readonly changingProvider = signal(false);
  private readonly importSelection = viewChild(SetupAgentImportMolecule);
  protected readonly importPreview = computed(() => {
    const inventory = this.inventory();
    const preview = inventory?.useLinkedAgentImport || this.providerKind() === "hermesCodex"
      ? inventory?.linkedAgentImport : inventory?.agentImport;
    return preview && (preview.sources.length || preview.choice || preview.problem) ? preview : null;
  });
  protected readonly importResults = computed(() => {
    const receipt = this.inventory()?.agentImportReceipt;
    const preview = this.importPreview();
    const choice = preview?.choice;
    const results = receipt?.items ?? [];
    if (!preview || !choice?.enabled || (receipt && receipt.id !== choice.id)) return results;
    const selected = new Set(choice.selectedIds);
    const skipped = preview.sources.flatMap(({ items }) => items.flatMap(({ name, targets }) =>
      targets.filter(({ id, status }) => status === "eligible" && !selected.has(id))
        .map(({ id, role }) => ({ id, role, name, status: "skipped" as const, message: null, authorization: null }))));
    return [...results, ...skipped];
  });
  protected readonly importProblems = computed(() => this.importResults().filter(({ status }) =>
    status === "failed" || status === "conflict" || status === "partial").length);
  protected readonly importNeedsRetry = computed(() => this.importProblems() > 0);
  protected readonly pendingAuthorizations = computed(() => this.importResults().filter(({ status, authorization }) =>
    (status === "applied" || status === "unchanged") && (authorization === "oauth" || authorization === "credentials")).length);
  protected readonly importStatus = {
    applied: "Imported", unchanged: "Already present", conflict: "Conflict",
    failed: "Could not import", partial: "Partially imported", skipped: "Skipped",
  };
  protected readonly providerLabels: Record<SetupProviderKind, string> = {
    existingHermes: "Detected Hermes model",
    hermesCodex: "Codex subscription (Hermes)",
    openai: "OpenAI API",
    anthropic: "Claude API",
    ollama: "Ollama",
    lmstudio: "LM Studio or compatible local server",
  };
  protected readonly providerOption = computed(() =>
    this.inventory()?.providers?.find(({ kind }) => kind === this.providerKind()) ?? null);
  protected readonly providerOptions = computed(() => {
    const inventory = this.inventory();
    const providers = inventory?.providers ?? [];
    return inventory?.managerReady && inventory.useLinkedAgentImport
      ? providers.filter(({ kind }) => kind === "hermesCodex")
      : providers;
  });
  protected readonly showProviderSelection = computed(() =>
    this.connectionSettings() || this.changingProvider() || this.inventory()?.provider !== "ready");
  protected readonly testingConnection = signal(false);
  private readonly connectionTests = signal<Partial<Record<SetupProviderKind, SetupConnectionTest>>>({});
  protected readonly testedConnections = computed(() => this.providerOptions().flatMap(({ kind }) => {
    const test = this.connectionTests()[kind];
    return test ? [{ kind, test }] : [];
  }));
  protected readonly canRetryTest = computed(() => {
    const kind = this.providerKind();
    const test = kind ? this.connectionTests()[kind] : undefined;
    return Boolean(test && test.status !== "usable");
  });
  protected readonly repairsCodex = computed(() =>
    Boolean(this.inventory()?.managerReady && this.inventory()?.useLinkedAgentImport));
  protected readonly installedTools = computed(() => this.inventory()?.installedTools
    ?.map((tool) => tool === "codex" ? "Codex CLI" : "Claude Code").join(" and ") ?? "");
  protected readonly hostedProvider = computed(() => {
    switch (this.providerKind()) {
      case "openai": return { keys: "openAiKeys", credits: "openAiCredits", name: "OpenAI", plan: "ChatGPT Pro and Business" } as const;
      case "anthropic": return { keys: "anthropicKeys", credits: "anthropicCredits", name: "Claude", plan: "Claude Max, Ultra, and Team" } as const;
      default: return null;
    }
  });
  protected readonly codexProvider = computed(() => this.providerKind() === "hermesCodex");
  protected readonly roles = setupRoles;
  protected readonly effortLabels = effortLabels;
  protected readonly roleModels = { Manager: signal(""), Worker: signal("") };
  protected readonly roleEfforts = { Manager: signal<SetupEffort | null>(null), Worker: signal<SetupEffort | null>(null) };
  private catalogSequence = 0;
  private readonly catalogModels = signal<SetupModelChoice[] | null>(null);
  protected readonly models = computed(() => this.catalogModels() ?? this.providerOption()?.models ?? []);
  protected readonly catalogLoading = signal(false);
  protected readonly catalogProblem = signal("");
  protected readonly allowHermesInstall = signal(false);
  protected readonly useReviewedHermes = signal(false);
  protected readonly runtimeDestination = signal<HermesWorkerDestinationReview | null>(null);
  protected readonly codexStarting = signal(false);
  protected readonly codexVerifying = signal(false);
  protected readonly codexActing = signal(false);
  protected readonly recoveringSignIn = signal(false);
  protected readonly codexStatus = signal<SetupCodexStatus | null>(null);
  protected readonly codexBusy = computed(() => this.codexStarting() || this.codexStatus()?.stage === "pending");
  protected readonly codexNeedsInstall = computed(() => !this.inventory()?.hermesVersion);
  protected readonly codexOffersInstall = computed(() =>
    this.codexNeedsInstall() || (!this.inventory()?.hermesReady && this.codexStatus()?.stage === "failed"));
  private signInTimer: number | undefined;
  private signInRevision = 0;
  protected readonly apiKey = signal("");
  protected readonly revealKey = signal(false);
  protected readonly providerReady = computed(() => {
    if (this.inventory()?.provider === "ready" && !this.changingProvider()) return true;
    const selected = this.providerOption();
    if (!selected) return false;
    return (!this.codexProvider() || selected.credentialDetected) && this.roles.every((role) =>
      this.models().some(({ id }) => id === this.roleModels[role]())) &&
      (!this.hostedProvider() || selected.credentialDetected || Boolean(this.apiKey().trim()));
  });
  protected readonly canApprove = computed(() => {
    const inventory = this.checklist();
    if (!inventory || this.operation() || this.busy() ||
      (inventory.axiomRequired && !inventory.axiomReady)) return false;
    if (this.connectionSettings() && inventory.provider === "ready" && !this.changingProvider()) return false;
    return this.providerReady();
  });
  protected readonly operatorHelpOpen = signal(false);
  protected readonly setupStatus = signal("");
  protected readonly connectionFeedback = this.activity.connectionFeedback;
  protected readonly connectionUpdating = this.activity.connectionUpdating;
  protected readonly step = signal(0);
  protected readonly checkingConnection = signal(false);
  protected readonly profile = signal<string | null>(null);
  protected readonly profileBusy = signal(false);
  protected readonly profileStatus = signal("");
  protected readonly steps = [
    { label: "Local host", heading: "Check the local Praxis host" },
    { label: "Hermes profile", heading: "Connect a named Hermes profile" },
    { label: "Operator access", heading: "Verify the Manager connection" },
  ];

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.catalogSequence += 1;
      window.clearTimeout(this.signInTimer);
      if (this.activeAttempt && this.activeAttempt.kind !== "connectionUpdate") this.end(this.activeAttempt);
    });
    if (this.host.native) {
      void this.detectPlatform();
      effect(() => {
        if (this.step() === 1 && this.host.runtimeVersion() && this.profile() === null) {
          untracked(() => { void this.loadProfile(); });
        }
      });
      afterNextRender(() => {
        effect(() => {
          if (this.connectionUpdating()) return;
          untracked(() => { if (!this.inventory()) void this.checkSetup(true); });
        }, { injector: this.injector });
      });
    }
  }

  protected async detectPlatform(): Promise<void> {
    this.platformFailed.set(false);
    try {
      const result = await this.bridge.setupEnvironment();
      if (result.status === "ok") this.environment.set(result.data);
      else this.platformFailed.set(true);
    } catch {
      this.platformFailed.set(true);
    }
  }

  private begin(kind: SetupAttempt["kind"]): SetupAttempt | null {
    if (this.operation() || this.destroyRef.destroyed) return null;
    const attempt = this.activity.begin(kind);
    if (attempt) this.activeAttempt = attempt;
    return attempt;
  }

  private current(attempt: SetupAttempt): boolean {
    return !this.destroyRef.destroyed && this.activity.current(attempt);
  }

  private end(attempt: SetupAttempt): void {
    this.activity.finish(attempt);
    if (this.activeAttempt === attempt) this.activeAttempt = null;
  }

  protected scanSetup(): Promise<void> {
    return this.checkSetup(false);
  }

  private async checkSetup(lookForSignIn: boolean): Promise<void> {
    const attempt = this.begin("check");
    if (!attempt) return;
    try {
      while (this.current(attempt)) {
        if (lookForSignIn && await this.recoverSignIn(attempt)) return;
        if (!this.current(attempt)) return;
        const outcome = await this.scan(attempt);
        if (outcome !== "busy") {
          if (outcome === "catalog") await this.loadCatalog(attempt);
          return;
        }
        this.activity.recover(attempt);
        lookForSignIn = true;
        if (!this.waitingForSetup()) {
          this.waitingForSetup.set(true);
          afterNextRender({ write: () => this.waitingTitle()?.nativeElement.focus() }, { injector: this.injector });
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, setupScanRetryMs));
      }
    } finally {
      this.waitingForSetup.set(false);
      if (!this.recoveringSignIn()) this.end(attempt);
    }
  }

  private async recoverSignIn(attempt: SetupAttempt): Promise<boolean> {
    let status: SetupCodexStatus;
    try {
      const result = await this.bridge.setupCodexSignIn({ action: "recover" });
      if (result.status !== "ok" || result.data.stage === "idle" || !this.current(attempt)) return false;
      status = result.data;
    } catch {
      return false;
    }
    if (status.stage === "pending" || status.stage === "preparing") this.activity.recover(attempt);
    this.waitingForSetup.set(false);
    this.recoveringSignIn.set(true);
    await this.updateSignIn(status, attempt);
    return true;
  }

  private async scan(attempt: SetupAttempt): Promise<"busy" | "catalog" | "settled"> {
    this.scanning.set(true);
    this.setupStatus.set("");
    try {
      const result = await this.bridge.inspectSetup();
      if (!this.current(attempt)) return "settled";
      let detected = false;
      if (result.status === "ok") {
        this.inventory.set(result.data);
        detected = this.refreshProviderSelection(result.data);
      } else {
        if (result.error.code === "setup_busy") return "busy";
        this.setupStatus.set(result.error.message);
      }
      await this.host.refresh();
      return detected ? "catalog" : "settled";
    } catch {
      if (this.current(attempt)) this.setupStatus.set("Praxis could not check the local requirements.");
      return "settled";
    } finally {
      if (this.current(attempt)) this.scanning.set(false);
    }
  }

  protected async applySetup(): Promise<void> {
    if (!this.canApprove()) return;
    const providerKind = this.providerKind();
    const updating = Boolean(providerKind && this.inventory()?.managerReady &&
      (this.connectionSettings() || this.changingProvider()));
    const attempt = this.begin(updating ? "connectionUpdate" : "apply");
    if (!attempt) return;
    this.connectionFeedback.set("");
    let downloaded = this.downloadedForSignIn;
    this.operation.set({ kind: "working", stage: "checkingRequirements" });
    this.setupStatus.set("");
    this.revealKey.set(false);
    try {

      const result = await this.bridge.applySetup({
        approved: true,
        agentImport: this.connectionSettings() || updating ? null : this.importSelection()?.choice() ?? null,
        ...(updating && { connectionUpdate: true }),
        ...(!this.inventory()?.managerReady && this.useReviewedHermes() && { hermesWorkerRuntime: "use" as const }),
        provider: providerKind && (this.inventory()?.provider !== "ready" || this.changingProvider()) ? {
          kind: providerKind,
          managerModel: this.roleModels.Manager(),
          workerModel: this.roleModels.Worker(),
          managerEffort: this.roleEfforts.Manager(),
          workerEffort: this.roleEfforts.Worker(),
          apiKey: this.hostedProvider() || providerKind === "existingHermes" ? this.apiKey().trim() || null : null,
        } : null,
      }, (stage) => {
        if (!this.current(attempt)) return;
        if (stage === "verifyingHermes") downloaded = true;
        this.updateProgress(attempt, stage);
      });
      if (!this.activity.current(attempt)) return;
      const inventory = result.status === "ok" ? result.data : undefined;
      const problem = result.status === "error" ? result.error.message : inventory?.problem ??
        (inventory?.localAccessReady && inventory.workerReady && inventory.provider === "ready"
          ? undefined : "Praxis could not finish setting up this device.");
      if (updating) this.connectionFeedback.set(problem ?? "Connection updated.");
      if (!problem) this.host.confirmSetupConnection();
      if (!this.current(attempt)) return;
      if (inventory) this.inventory.set(inventory);
      if (inventory?.provider === "ready") {
        this.apiKey.set("");
        this.changingProvider.set(false);
      }
      if (problem) this.operation.set({ kind: "error", problem });
      else this.operation.set(this.connectionSettings() ? null : { kind: "complete", downloaded });
    } catch {
      const problem = "Praxis could not finish setting up this device.";
      if (updating && this.activity.current(attempt)) this.connectionFeedback.set(problem);
      if (this.current(attempt)) this.operation.set({ kind: "error", problem });
    } finally {
      this.end(attempt);
    }
  }

  protected async chooseHermesRuntimeFolder(destination?: HermesWorkerDestinationReview): Promise<void> {
    if (!this.inventory()?.managerReady || this.inventory()?.hermesWorkerRuntime?.status === "active") return;
    const attempt = this.begin("workerRuntimeStage");
    if (!attempt) return;
    if (!destination) this.runtimeDestination.set(null);
    this.setupStatus.set("");
    try {
      const result = await this.bridge.pickHermesWorkerDestination(destination?.approval ?? null);
      if (!this.current(attempt)) return;
      if (result.status === "ok") {
        if (result.data) this.runtimeDestination.set(result.data);
      } else this.setupStatus.set(result.error.message);
    } catch {
      if (this.current(attempt)) this.setupStatus.set("Praxis could not review the selected runtime folder.");
    } finally {
      this.end(attempt);
    }
  }

  protected runtimeSpace(bytes: string): string {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(Number(bytes) / 1_000_000_000) + " GB";
  }

  protected async stageReviewedHermes(destination?: HermesWorkerDestinationReview): Promise<void> {
    const inventory = this.inventory();
    const status = inventory?.hermesWorkerRuntime?.status;
    if (!inventory?.managerReady || status === "active" ||
      (destination ? !destination.approval : status !== "unavailable" && status !== "retained")) return;
    const attempt = this.begin("workerRuntimeStage");
    if (!attempt) return;
    this.operation.set({ kind: "working", stage: "checkingHermes" });
    this.setupStatus.set("");
    const failure = "Praxis could not stage the reviewed Hermes worker runtime.";
    try {
      const result = await this.bridge.applySetup({ approved: true, provider: null, agentImport: null, hermesWorkerRuntime: "stage",
        ...(destination?.approval && { hermesWorkerDestination: destination.approval }) },
        (stage) => this.updateProgress(attempt, stage));
      if (!this.current(attempt)) return;
      if (result.status === "error") this.operation.set({ kind: "error", problem: result.error.message });
      else {
        this.inventory.set(result.data);
        const staged = result.data.hermesWorkerRuntime;
        const successful = !result.data.problem && staged?.status === "staged" && (!destination || staged.directory === destination.directory);
        if (successful) this.runtimeDestination.set(null);
        this.operation.set(successful ? null : { kind: "error", problem: result.data.problem ?? failure });
      }
    } catch {
      if (this.current(attempt)) this.operation.set({ kind: "error", problem: failure });
    } finally {
      this.end(attempt);
    }
  }

  private updateProgress(attempt: SetupAttempt, stage: SetupProgress): void {
    if (!this.current(attempt) || this.operation()?.kind !== "working") return;
    this.operation.set({ kind: "working", stage });
  }

  protected dismissSetupResult(): void {
    if (this.busy() || !this.operation() || this.operation()?.kind === "working") return;
    this.operation.set(null);
    afterNextRender({ write: () => this.setupTitle()?.nativeElement.focus() }, { injector: this.injector });
  }

  protected openWorkspace(): void {
    if (this.busy() || (this.operation() && this.operation()?.kind !== "complete")) return;
    if (this.host.managerConnection() === "connected") this.workspaceRequested.emit();
    else this.operation.set({ kind: "error", problem: "The Hermes Manager connection was lost. Return to Setup to retry." });
  }

  protected selectProvider(value: string): void {
    if (this.busy()) return;
    this.connectionFeedback.set("");
    this.providerSelectedByUser = true;
    const option = this.providerOptions().find(({ kind }) => kind === value);
    if (this.inventory()?.provider === "ready") this.changingProvider.set(Boolean(option));
    this.setProvider(option);
    if (this.providerOption()?.credentialDetected && (this.hostedProvider() || this.codexProvider())) void this.loadModels(false);
  }

  private refreshProviderSelection(inventory: SetupInventory): boolean {
    if (inventory.manual || inventory.provider === "ready") return false;
    const selected = this.providerOption();
    if (selected?.kind === "existingHermes") {
      this.syncRoleSelections();
    } else if (!selected) {
      const detected = this.providerSelectedByUser ? undefined : this.providerOptions().find(
        ({ kind, credentialDetected }) => kind === "existingHermes" || credentialDetected || kind === "ollama" || kind === "lmstudio",
      );
      this.setProvider(detected);
      return Boolean(detected?.credentialDetected && (this.hostedProvider() || this.codexProvider()));
    }
    return false;
  }

  private setProvider(option: SetupInventory["providers"][number] | undefined): void {
    this.providerKind.set(option?.kind ?? null);
    this.clearCatalog();
    this.syncRoleSelections(true);
    this.apiKey.set("");
    this.revealKey.set(false);
    this.setupStatus.set("");
    this.codexStatus.set(null);
    this.allowHermesInstall.set(false);
  }

  protected effortsFor(role: SetupRole): SetupEffort[] {
    return this.models().find(({ id }) => id === this.roleModels[role]())?.efforts ?? [];
  }

  protected selectRoleModel(role: SetupRole, model: string): void {
    if (!this.busy()) this.setRoleModel(role, model);
  }

  private setRoleModel(role: SetupRole, model: string): void {
    this.roleModels[role].set(model);
    const option = this.providerOption();
    const preference = role === "Manager" ? option?.managerEffort : option?.workerEffort;
    this.roleEfforts[role].set(preferredEffort(this.effortsFor(role), this.roleEfforts[role](), preference ?? null));
  }

  private syncRoleSelections(reset = false): void {
    const option = this.providerOption();
    for (const role of this.roles) {
      if (reset) this.roleEfforts[role].set(null);
      const preferred = role === "Manager" ? option?.managerModel : option?.workerModel;
      const model = preferredModel(this.models(), reset ? "" : this.roleModels[role](), preferred ?? "");
      this.setRoleModel(role, model);
    }
  }

  private clearCatalog(): void {
    this.catalogSequence += 1;
    this.catalogModels.set(null);
    this.catalogLoading.set(false);
    this.catalogProblem.set("");
  }

  protected setApiKey(value: string): void {
    if (this.busy()) return;
    this.connectionFeedback.set("");
    this.apiKey.set(value);
    const kind = this.providerKind();
    if (kind && this.connectionTests()[kind]?.status === "usable") {
      this.connectionTests.update((previous) => ({ ...previous, [kind]: undefined }));
    }
    if (!this.catalogLoading() && !this.catalogModels() && !this.catalogProblem()) return;
    this.clearCatalog();
    this.syncRoleSelections();
  }

  protected async loadModels(explicit = true): Promise<void> {
    const attempt = this.begin("check");
    if (!attempt) return;
    try {
      await this.loadCatalog(attempt, explicit);
    } finally {
      this.end(attempt);
    }
  }

  protected changeProvider(): void {
    if (this.busy()) return;
    this.changingProvider.set(true);
    if (!this.providerOption() && this.providerOptions().length === 1) this.setProvider(this.providerOptions()[0]);
  }

  protected async testConnection(): Promise<void> {
    const provider = this.providerOption();
    if (!provider) return;
    const attempt = this.begin("check");
    if (!attempt) return;
    this.testingConnection.set(true);
    try {
      const result = await this.bridge.testSetupConnection({ kind: provider.kind, apiKey: this.apiKey().trim() || null });
      if (!this.current(attempt)) return;
      const test: SetupConnectionTest = result.status === "ok" ? result.data
        : { status: "unavailable", models: [], message: "Praxis could not test this connection. Retry the check." };
      this.connectionTests.update((previous) => ({ ...previous, [provider.kind]: test }));
      if (test.status === "usable") {
        this.catalogModels.set(test.models);
        this.syncRoleSelections();
      }
    } catch {
      if (this.current(attempt)) this.connectionTests.update((previous) => ({
        ...previous, [provider.kind]: { status: "unavailable", models: [], message: "Praxis could not test this connection. Retry the check." },
      }));
    } finally {
      if (this.current(attempt)) this.testingConnection.set(false);
      this.end(attempt);
    }
  }

  private async loadCatalog(attempt: SetupAttempt, explicit = false): Promise<void> {
    const provider = this.providerOption();
    if (!provider || this.catalogLoading() || (!provider.credentialDetected && !this.apiKey().trim())) return;
    const sequence = ++this.catalogSequence;
    this.catalogLoading.set(true);
    this.catalogProblem.set("");
    try {
      const result = await this.bridge.setupModelCatalog({ kind: provider.kind, apiKey: this.apiKey().trim() || null }, explicit);
      if (sequence !== this.catalogSequence || !this.current(attempt)) return;
      if (result.status === "ok") {
        if (result.data.models.length && (result.data.live || !this.catalogModels())) {
          this.catalogModels.set(result.data.models);
          this.syncRoleSelections();
        }
        this.catalogProblem.set(result.data.problem ?? "");
      } else this.catalogProblem.set(result.error.message);
    } catch {
      if (sequence === this.catalogSequence && this.current(attempt)) this.catalogProblem.set("Praxis could not load the model catalog.");
    } finally {
      if (sequence === this.catalogSequence && this.current(attempt)) this.catalogLoading.set(false);
    }
  }

  protected async startCodexSignIn(): Promise<void> {
    if (this.codexBusy() || (!this.repairsCodex() && this.codexNeedsInstall() && !this.allowHermesInstall())) return;
    const attempt = this.begin("signIn");
    if (!attempt) return;
    const installing = this.allowHermesInstall() && !this.inventory()?.hermesReady;
    let downloaded = false;
    this.codexStarting.set(true);
    this.codexStatus.set(null);
    if (installing) this.operation.set({ kind: "working", stage: "checkingHermes" });
    try {
      const result = await this.bridge.setupCodexSignIn(this.repairsCodex()
        ? { action: "repair", approved: true }
        : { action: "start", approved: true, installHermes: this.allowHermesInstall() }, (stage) => {
          if (!this.current(attempt)) return;
          if (stage === "verifyingHermes") downloaded = true;
          this.updateProgress(attempt, stage);
        });
      if (!this.current(attempt)) return;
      this.codexStarting.set(false);
      if (installing) this.operation.set(null);
      if (result.status === "error") {
        this.finishFailedSignIn(attempt, installing, result.error.message);
        return;
      }
      if (installing && result.data.stage === "failed") {
        this.finishFailedSignIn(attempt, installing, result.data.problem ?? undefined);
        return;
      }
      if (downloaded) this.downloadedForSignIn = true;
      await this.updateSignIn(result.data, attempt);
    } catch {
      if (this.current(attempt)) {
        this.codexStarting.set(false);
        this.finishFailedSignIn(attempt, installing);
      }
    }
  }

  private async updateSignIn(status: SetupCodexStatus, attempt: SetupAttempt): Promise<void> {
    if (!this.current(attempt)) return;
    const previous = this.codexStatus()?.stage;
    this.codexStatus.set(status);
    if (previous !== status.stage) {
      afterNextRender({ write: () => {
        if (this.codexStatus()?.stage === status.stage) this.signInStatus()?.nativeElement.focus();
      } }, { injector: this.injector });
    }
    if (status.stage === "pending" || status.stage === "preparing") {
      this.scheduleSignInPoll(attempt);
      return;
    }
    const resuming = this.recoveringSignIn();
    const verifying = status.stage === "complete";
    if (resuming || verifying) {
      this.codexVerifying.set(verifying);
      while (this.current(attempt) && await this.scan(attempt) === "busy") {
        this.activity.recover(attempt);
        await new Promise<void>((resolve) => window.setTimeout(resolve, setupScanRetryMs));
      }
      if (!this.current(attempt)) return;
      if (resuming && this.inventory()?.provider !== "ready") {
        this.setProvider(this.inventory()?.providers?.find(({ kind }) => kind === "hermesCodex"));
        this.codexStatus.set(status);
      }
      if (verifying && this.inventory()?.provider !== "ready") {
        if (this.providerOption()?.credentialDetected) await this.loadCatalog(attempt);
        else this.signInFailed("Hermes hasn’t reported a saved Codex sign-in. Try again.");
      }
      if (!this.current(attempt)) return;
      this.codexVerifying.set(false);
      this.recoveringSignIn.set(false);
    }
    this.end(attempt);
  }

  private scheduleSignInPoll(attempt: SetupAttempt): void {
    window.clearTimeout(this.signInTimer);
    this.signInTimer = window.setTimeout(() => { void this.pollSignIn(attempt); }, codexSignInPollMs);
  }

  private async pollSignIn(attempt: SetupAttempt): Promise<void> {
    const status = this.codexStatus();
    if (!this.current(attempt) || (status?.stage !== "pending" && status?.stage !== "preparing") ||
      typeof status.attempt !== "number" || this.codexActing()) return;
    const revision = this.signInRevision;
    try {
      const result = await this.bridge.setupCodexSignIn({ action: "status", attempt: status.attempt });
      if (!this.current(attempt) || revision !== this.signInRevision) return;
      if (result.status === "ok") await this.updateSignIn(result.data, attempt);
      else this.signInActionFailed(attempt, result.error.message);
    } catch {
      if (this.current(attempt) && revision === this.signInRevision) this.signInActionFailed(attempt);
    }
  }

  protected async actOnSignIn(action: "cancel" | "openBrowser"): Promise<void> {
    const attempt = this.activeAttempt;
    const status = this.codexStatus();
    if (!attempt || !this.current(attempt) || status?.stage !== "pending" || typeof status.attempt !== "number" || this.codexActing() ||
      (action === "openBrowser" && !status.canOpenBrowser)) return;
    this.codexActing.set(true);
    this.signInRevision += 1;
    window.clearTimeout(this.signInTimer);
    try {
      const result = await this.bridge.setupCodexSignIn({ action, attempt: status.attempt });
      if (!this.current(attempt)) return;
      this.codexActing.set(false);
      if (result.status === "ok") await this.updateSignIn(result.data, attempt);
      else this.signInActionFailed(attempt, result.error.message);
    } catch {
      if (this.current(attempt)) {
        this.codexActing.set(false);
        this.signInActionFailed(attempt);
      }
    }
  }

  private signInActionFailed(attempt: SetupAttempt, problem = "Praxis could not reach Hermes. Try again."): void {
    const status = this.codexStatus();
    if (status?.stage !== "pending" && status?.stage !== "preparing") return;
    this.codexStatus.set({ ...status, problem });
    this.scheduleSignInPoll(attempt);
  }

  private finishFailedSignIn(attempt: SetupAttempt, installing: boolean, problem?: string): void {
    this.signInFailed(problem);
    if (installing) this.operation.set({ kind: "error", problem: this.codexStatus()?.problem ?? "" });
    this.end(attempt);
  }

  private signInFailed(problem = "Praxis could not reach the Hermes sign-in. Try again."): void {
    this.codexStatus.set({ stage: "failed", attempt: null, canOpenBrowser: false, deviceCode: null, problem });
  }

  protected async openProviderPage(page: SetupProviderPage): Promise<void> {
    const attempt = this.begin("check");
    if (!attempt) return;
    try {
      const result = await this.bridge.openSetupProviderPage(page);
      if (this.current(attempt) && result.status === "error") this.setupStatus.set(result.error.message);
    } catch {
      if (this.current(attempt)) this.setupStatus.set("Praxis could not open the provider’s website in your browser.");
    } finally {
      this.end(attempt);
    }
  }

  protected setAdvanced(value: boolean): void {
    if (!this.busy()) this.showingAdvanced.set(value);
  }

  protected setHermesInstall(value: boolean): void {
    if (!this.busy()) this.allowHermesInstall.set(value);
  }

  protected selectEffort(role: SetupRole, effort: SetupEffort): void {
    if (!this.busy()) this.roleEfforts[role].set(effort);
  }

  protected toggleKey(): void {
    if (!this.busy()) this.revealKey.set(!this.revealKey());
  }

  protected toggleOperatorHelp(): void {
    if (!this.busy()) this.operatorHelpOpen.set(!this.operatorHelpOpen());
  }

  protected selectStep(index: number, heading: HTMLElement): void {
    if (this.busy()) return;
    this.step.set(index);
    afterNextRender({ write: () => heading.focus() }, { injector: this.injector });
  }

  protected async retryHost(status: HTMLElement): Promise<void> {
    if (this.host.retrying()) return;
    const attempt = this.begin("check");
    if (!attempt) return;
    try {
      await this.host.retry();
      if (this.current(attempt) && !this.host.canRetry()) status.focus();
    } finally {
      this.end(attempt);
    }
  }

  protected async checkConnection(status: HTMLElement): Promise<void> {
    const attempt = this.begin("check");
    if (!attempt) return;
    this.checkingConnection.set(true);
    try {
      await this.host.refresh();
      if (this.current(attempt)) status.focus();
    } finally {
      this.checkingConnection.set(false);
      this.end(attempt);
    }
  }

  private async loadProfile(): Promise<void> {
    if (this.profileBusy()) return;
    this.profileBusy.set(true);
    try {
      const result = await this.bridge.readSettings();
      if (result.status === "ok") {
        this.profile.set(result.data.manager.profile);
        this.profileStatus.set("");
      } else {
        this.profileStatus.set(result.error.message);
      }
    } catch {
      this.profileStatus.set("The Manager profile could not be read.");
    } finally {
      this.profileBusy.set(false);
    }
  }

  protected async saveProfile(event: SubmitEvent, value: string): Promise<void> {
    event.preventDefault();
    if (this.profileBusy() || this.busy()) return;
    const profile = value.trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile) || profile === "default") {
      this.profileStatus.set("Use a named profile with lowercase letters, digits, and single hyphens.");
      return;
    }
    const attempt = this.begin("check");
    if (!attempt) return;
    this.profileBusy.set(true);
    try {
      const current = await this.bridge.readSettings();
      if (!this.current(attempt)) return;
      if (current.status === "error") {
        this.profileStatus.set(current.error.message);
        return;
      }
      const result = await this.bridge.saveSettings({ ...current.data, manager: { ...current.data.manager, profile } });
      if (!this.current(attempt)) return;
      if (result.status === "ok") {
        this.profile.set(result.data.manager.profile);
        this.profileStatus.set("Profile saved. Continue to verify the connection.");
        await this.host.refresh();
      } else {
        this.profileStatus.set(result.error.message);
      }
    } catch {
      if (this.current(attempt)) this.profileStatus.set("The Manager profile could not be saved.");
    } finally {
      this.profileBusy.set(false);
      this.end(attempt);
    }
  }
}
