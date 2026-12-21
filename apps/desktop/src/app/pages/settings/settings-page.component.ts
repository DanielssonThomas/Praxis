import { Component, effect, inject, signal, untracked } from "@angular/core";
import type { PortableSettings } from "../../../generated/desktop-ipc";
import { ClientPermissions } from "../../native/client-permissions.service";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { HostLaunchService } from "../../native/host-launch.service";
import { DesktopThemeService } from "../../../libs/ui/theme";
import {
  SettingsFormOrganism,
  JiraInvestigationOrganism,
  ProviderInvestigationOrganism,
  WorkspacePreferencesOrganism,
} from "../../../libs/settings";
import { ButtonAtom } from "../../../libs/ui/button";
import { SetupGuideOrganism } from "../../../libs/setup";

@Component({
  selector: "praxis-settings",
  imports: [ButtonAtom, SettingsFormOrganism, WorkspacePreferencesOrganism, ProviderInvestigationOrganism, JiraInvestigationOrganism, SetupGuideOrganism],
  templateUrl: "./settings-page.component.html",
  styleUrl: "./settings-page.component.css",
})
export class SettingsPage {
  private readonly bridge = inject(DesktopBridge);
  protected readonly clients = inject(ClientPermissions);
  private readonly host = inject(HostLaunchService);
  protected readonly settings = signal<PortableSettings | null>(null);
  protected readonly busy = signal(false);
  protected readonly appearance = inject(DesktopThemeService);
  protected readonly themeBusy = signal(false);
  protected readonly themeStatus = signal("");
  protected readonly selectedWorkspace = signal<string | null | undefined>(undefined);
  protected readonly status = signal(this.bridge.available
    ? "Waiting for the local settings."
    : "Open the Praxis desktop app to edit portable settings.");

  constructor() {
    effect(() => {
      if (this.bridge.available && this.host.status() === null) {
        untracked(() => { void this.load(); });
      }
    });
  }

  protected async save(settings: PortableSettings): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.status.set("Saving settings…");
    try {
      const result = await this.bridge.saveSettings(settings);
      if (result.status === "error") {
        this.status.set(result.error.message);
        return;
      }
      this.settings.set(result.data);
      this.status.set("Settings saved.");
    } catch {
      this.status.set("The local settings could not be saved.");
    } finally {
      this.busy.set(false);
    }
  }

  protected async saveTheme(control: HTMLSelectElement): Promise<void> {
    const theme = control.value;
    if (this.themeBusy() || (theme !== "dark" && theme !== "light")) return;
    this.themeBusy.set(true);
    this.themeStatus.set("Saving theme…");
    try {
      await this.appearance.save(theme);
      this.themeStatus.set("Theme saved.");
    } catch (error) {
      this.themeStatus.set(error instanceof Error ? error.message : "The display theme could not be saved.");
    } finally {
      control.value = this.appearance.theme();
      this.themeBusy.set(false);
    }
  }

  private async load(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.status.set("Loading settings…");
    try {
      const result = await this.bridge.readSettings();
      if (result.status === "error") {
        this.status.set(result.error.message);
        return;
      }
      this.settings.set(result.data);
      this.status.set("");
    } catch {
      this.status.set("The local settings could not be read.");
    } finally {
      this.busy.set(false);
    }
  }
}
