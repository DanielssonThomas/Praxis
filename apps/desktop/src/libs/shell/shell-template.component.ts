import { afterNextRender, Component, computed, effect, inject, Injector, signal, untracked, viewChild } from "@angular/core";
import { Title } from "@angular/platform-browser";
import { NavigationEnd, Router, RouterOutlet } from "@angular/router";
import { DOCUMENT } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivityPanelOrganism, ActivityService } from "../activity";
import { DailyPlanOrganism } from "../daily-plan";
import { SetupActivity, SetupGuideOrganism, WorkspaceEnrollmentOrganism } from "../setup";
import { DesktopBridge } from "../../app/native/desktop-bridge.service";
import { DesktopThemeService } from "../ui/theme";
import { CommandBarMolecule } from "./command-bar/command-bar-molecule.component";
import { MANAGER_COMMANDS } from "./manager-commands";
import { ClientAccessOrganism } from "./client-access/client-access-organism.component";
import { DesktopRequestOrganism } from "./desktop-request/desktop-request-organism.component";
import { DesktopPresentationService } from "./desktop-presentation.service";
import { HostLaunchMolecule } from "./host-launch/host-launch-molecule.component";
import { ShellMenuOrganism } from "./menu/shell-menu-organism.component";
import { commandHelp, managerView, resolveCommand, views } from "./shell-navigation";
import { ShellNavigationService } from "./shell-navigation.service";
import { WorkspaceAccessService } from "./workspace-access.service";

@Component({
  selector: "praxis-shell",
  imports: [RouterOutlet, ClientAccessOrganism, ActivityPanelOrganism, CommandBarMolecule, DailyPlanOrganism, DesktopRequestOrganism,
    HostLaunchMolecule, SetupGuideOrganism, ShellMenuOrganism, WorkspaceEnrollmentOrganism],
  templateUrl: "./shell-template.component.html",
  styleUrl: "./shell-template.component.css",
})
export class ShellTemplate {
  private readonly desktop = inject(DesktopBridge);
  private readonly setup = inject(SetupActivity);
  private readonly injector = inject(Injector);
  private readonly composer = viewChild(CommandBarMolecule);
  private readonly dailyPlan = viewChild(DailyPlanOrganism);
  protected readonly handingOff = signal(false);
  protected readonly setupBusy = computed(() => this.setup.busy() || this.handingOff());
  protected readonly managerCommands = inject(MANAGER_COMMANDS);
  private readonly title = inject(Title);
  protected readonly access = inject(WorkspaceAccessService);
  protected readonly navigation = inject(ShellNavigationService);
  protected readonly dailyPlanOpen = signal(false);
  private readonly dailyPlanAvailable = computed(() => this.access.open() && this.navigation.view().id === managerView.id
    && this.managerCommands.composerContext() !== null);
  protected readonly activity = inject(ActivityService);
  protected readonly presentation = inject(DesktopPresentationService);
  protected readonly activityVisible = computed(() => this.access.open() || this.access.enrolling());
  protected readonly views = views;
  protected readonly feedback = signal("");
  private updating = false;

  constructor() {
    inject(DesktopThemeService);
    const router = inject(Router), document = inject(DOCUMENT);
    router.events.pipe(takeUntilDestroyed()).subscribe(event => {
      if (!(event instanceof NavigationEnd)) return;
      const previous = router.currentNavigation()?.previousNavigation?.finalUrl;
      const origin = previous?.queryParams['from'];
      if (previous?.root.children['primary']?.segments[0]?.path === 'today' && (origin === 'overview' || origin === 'manager') && event.urlAfterRedirects === '/' + origin) {
        afterNextRender(() => {
          if (origin === 'manager') this.composer()?.focus();
          else document.getElementById('overview-daily-plan')?.focus();
        }, { injector: this.injector });
      }
    });
    effect(() => {
      if (!this.activityVisible()) untracked(() => this.activity.close());
      if (!this.dailyPlanAvailable()) this.dailyPlanOpen.set(false);
      if (this.access.starting() && !["health", "setup"].includes(this.navigation.view().id)) this.title.setTitle("Starting — Praxis");
      else if (this.access.reconnecting()) this.title.setTitle(this.navigation.view().label + " — Praxis");
      else if (!this.access.open()) {
        if (this.navigation.view().id !== "health") this.title.setTitle("Setup — Praxis");
      }
    });
  }

  protected async openWorkspace(): Promise<void> {
    if (this.setupBusy()) return;
    this.handingOff.set(true);
    try {
      if (!await this.access.enter()) return;
      await this.navigation.navigate("manager", { onSameUrlNavigation: "reload" });
      afterNextRender({ write: () => this.composer()?.focus() }, { injector: this.injector });
    } finally {
      this.handingOff.set(false);
    }
  }

  protected toggleActivity(): void {
    if (!this.setupBusy()) this.activity.toggle();
  }

  protected closeDailyPlan(): void {
    this.dailyPlanOpen.set(false);
    this.composer()?.focus();
  }

  protected async submit(value: string): Promise<void> {
    if (!this.access.open() || this.setupBusy()) return;
    const command = resolveCommand(value, this.navigation.view().id, this.managerCommands.composerContext() !== null);
    switch (command.kind) {
      case "empty":
        return;
      case "navigate":
        this.navigation.command.reset();
        this.feedback.set("");
        await this.navigation.navigate(command.view.id);
        return;
      case "help":
        this.navigation.command.reset();
        this.feedback.set(commandHelp);
        return;
      case "manager-daily-plan":
        if (!this.dailyPlanAvailable()) {
          this.feedback.set(this.navigation.view().id === managerView.id
            ? "Unlock Manager to view its Daily plan."
            : "Open Manager to view its Daily plan beside chat.");
          return;
        }
        this.navigation.command.reset();
        this.feedback.set("");
        this.dailyPlanOpen.set(true);
        this.dailyPlan()?.focusHeading();
        return;
      case "update":
        this.navigation.command.reset();
        await this.updateDesktop();
        return;
      case "manager-toolsets": {
        if (this.navigation.view().id !== managerView.id) {
          this.feedback.set("Open Manager to see its Hermes capabilities.");
          return;
        }
        this.navigation.command.reset();
        this.feedback.set("Reading the Hermes catalog…");
        const error = await this.managerCommands.showToolsets();
        if (this.navigation.view().id === managerView.id) this.feedback.set(error ?? "");
        return;
      }
      case "manager-reset": {
        if (this.updating) {
          this.feedback.set("Wait for the Praxis update to finish before resetting the Manager.");
          return;
        }
        if (this.navigation.view().id !== managerView.id) {
          this.feedback.set("Open Manager to start a fresh conversation.");
          return;
        }
        const draft = this.navigation.command.value;
        const error = await this.managerCommands.reset();
        if (!error && this.navigation.view().id === managerView.id && this.navigation.command.value === draft) {
          this.navigation.command.reset();
        }
        this.feedback.set(error ?? "Started a fresh Manager conversation.");
        return;
      }
      case "manager-prompt": {
        if (this.updating) {
          this.feedback.set("Wait for the Praxis update to finish before sending.");
          return;
        }
        const error = this.managerCommands.submit(command.text);
        if (error === undefined) this.navigation.command.reset();
        this.feedback.set(error ?? "");
        return;
      }
      case "unknown":
        this.feedback.set("Unknown command. Try /help.");
    }
  }

  private async updateDesktop(): Promise<void> {
    if (this.updating) return;
    this.updating = true;
    this.feedback.set("Checking for Praxis updates…");
    const failed = "Could not update Praxis. Try /update again.";
    try {
      const result = await this.desktop.updateDesktop((progress) => {
        const { version } = progress;
        this.feedback.set(progress.kind === "downloading" ? `Downloading Praxis ${version}…`
          : `Installing Praxis ${version}. Praxis will reopen after the update.`);
      });
      this.feedback.set(result.status === "ok" ? `Praxis ${result.data.version} is up to date.`
        : result.error?.message ?? failed);
    } catch {
      this.feedback.set(failed);
    } finally {
      this.updating = false;
    }
  }
}
