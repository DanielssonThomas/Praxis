import { Component, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked } from "@angular/core";
import { DesktopBridge, type SetupEnvironment, type SetupInventory } from "../../../native/desktop-bridge.service";
import { HostLaunchService } from "../../../native/host-launch.service";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import { managerSetupFor } from "./setup-platform.model";

@Component({
  selector: "praxis-setup",
  imports: [ButtonAtom],
  templateUrl: "./setup-guide-organism.component.html",
  styleUrl: "./setup-guide-organism.component.css",
})
export class SetupGuideOrganism {
  readonly workspaceEntry = input(false);
  readonly workspaceRequested = output<void>();
  private readonly injector = inject(Injector);
  private readonly bridge = inject(DesktopBridge);
  private readonly environment = signal<SetupEnvironment | null>(null);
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
  protected readonly applying = signal(false);
  protected readonly installWorker = signal(true);
  protected readonly reuseProvider = signal(true);
  protected readonly operatorHelpOpen = signal(false);
  protected readonly setupStatus = signal("");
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
    if (this.host.native) {
      void this.bridge.setupEnvironment().then((result) => {
        if (result.status === "ok") this.environment.set(result.data);
      }).catch(() => {});
      effect(() => {
        if (this.step() === 1 && this.host.runtimeVersion() && this.profile() === null) {
          untracked(() => { void this.loadProfile(); });
        }
      });
      afterNextRender(() => { void this.scanSetup(); });
    }
  }

  protected async scanSetup(): Promise<void> {
    if (this.scanning() || this.applying()) return;
    this.scanning.set(true);
    this.setupStatus.set("");
    try {
      const result = await this.bridge.inspectSetup();
      if (result.status === "ok") this.inventory.set(result.data);
      else this.setupStatus.set(result.error.message);
      await this.host.refresh();
    } catch {
      this.setupStatus.set("Praxis could not check the local requirements.");
    } finally {
      this.scanning.set(false);
    }
  }

  protected async applySetup(): Promise<void> {
    if (this.applying() || this.scanning()) return;
    this.applying.set(true);
    this.setupStatus.set("");
    try {
      const result = await this.bridge.applySetup({
        approved: true, installWorker: this.installWorker(),
        reuseProvider: this.inventory()?.provider === "reusable" && this.reuseProvider(),
      });
      if (result.status === "ok") this.inventory.set(result.data);
      else this.setupStatus.set(result.error.message);
      await this.host.refresh();
    } catch {
      this.setupStatus.set("Praxis could not finish setting up this device.");
    } finally {
      this.applying.set(false);
    }
  }

  protected selectStep(index: number, heading: HTMLElement): void {
    this.step.set(index);
    afterNextRender({ write: () => heading.focus() }, { injector: this.injector });
  }

  protected async retryHost(status: HTMLElement): Promise<void> {
    if (this.host.retrying()) return;
    await this.host.retry();
    if (!this.host.canRetry()) status.focus();
  }

  protected async checkConnection(status: HTMLElement): Promise<void> {
    if (this.checkingConnection()) return;
    this.checkingConnection.set(true);
    await this.host.refresh();
    this.checkingConnection.set(false);
    status.focus();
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
    if (this.profileBusy()) return;
    const profile = value.trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile) || profile === "default") {
      this.profileStatus.set("Use a named profile with lowercase letters, digits, and single hyphens.");
      return;
    }
    this.profileBusy.set(true);
    try {
      const current = await this.bridge.readSettings();
      if (current.status === "error") {
        this.profileStatus.set(current.error.message);
        return;
      }
      const result = await this.bridge.saveSettings({ ...current.data, manager: { ...current.data.manager, profile } });
      if (result.status === "ok") {
        this.profile.set(result.data.manager.profile);
        this.profileStatus.set("Profile saved. Continue to verify the connection.");
        await this.host.refresh();
      } else {
        this.profileStatus.set(result.error.message);
      }
    } catch {
      this.profileStatus.set("The Manager profile could not be saved.");
    } finally {
      this.profileBusy.set(false);
    }
  }
}
