import { Component, effect, inject, signal } from "@angular/core";
import { Title } from "@angular/platform-browser";
import { RouterOutlet } from "@angular/router";
import { ActivityPanelOrganism, ActivityService } from "../features/activity";
import { SetupGuideOrganism } from "../features/setup";
import { CommandBarMolecule } from "./command-bar/command-bar-molecule.component";
import { MANAGER_PROMPT } from "./manager-prompt";
import { HostLaunchMolecule } from "./host-launch/host-launch-molecule.component";
import { ShellMenuOrganism } from "./menu/shell-menu-organism.component";
import { commandHelp, resolveCommand, views } from "./shell-navigation";
import { ShellNavigationService } from "./shell-navigation.service";
import { WorkspaceAccessService } from "./workspace-access.service";

@Component({
  selector: "praxis-shell",
  imports: [RouterOutlet, ActivityPanelOrganism, CommandBarMolecule, HostLaunchMolecule, SetupGuideOrganism, ShellMenuOrganism],
  templateUrl: "./shell-template.component.html",
  styleUrl: "./shell-template.component.css",
})
export class ShellTemplate {
  private readonly managerPrompt = inject(MANAGER_PROMPT);
  private readonly title = inject(Title);
  protected readonly access = inject(WorkspaceAccessService);
  protected readonly navigation = inject(ShellNavigationService);
  protected readonly activity = inject(ActivityService);
  protected readonly views = views;
  protected readonly feedback = signal("");

  constructor() {
    effect(() => {
      if (!this.access.open()) {
        this.activity.close();
        this.title.setTitle("Setup — Praxis");
      }
    });
  }

  protected async openWorkspace(): Promise<void> {
    if (this.access.enter()) await this.navigation.navigate("manager", { onSameUrlNavigation: "reload" });
  }

  protected async submit(value: string): Promise<void> {
    if (!this.access.open()) return;
    const command = resolveCommand(value, this.navigation.view().id);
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
      case "manager-prompt": {
        const error = this.managerPrompt(command.text);
        if (error === undefined) this.navigation.command.reset();
        this.feedback.set(error ?? "");
        return;
      }
      case "unknown":
        this.feedback.set("Unknown command. Try /help.");
    }
  }
}
