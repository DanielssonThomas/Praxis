import { DOCUMENT } from "@angular/common";
import { Component, DestroyRef, computed, inject, input } from "@angular/core";
import { DesktopBridge } from "../../../app/native/desktop-bridge.service";
import type { DesktopAction } from "../../../generated/desktop-ipc";
import { ShellNavigationService } from "../shell-navigation.service";

const instructions: Record<DesktopAction, [string, string, string, string?]> = {
  host_diagnostics: ["Host diagnostics", "Share whether the last local failure was during startup or while running.", "Check host"],
  setup_environment: ["Setup environment", "Share the operating system only. Local folders stay private.", "Check environment"],
  inspect_setup: ["Setup readiness", "Check local tools, worker and Manager. Share only the readiness result.", "Check setup"],
  retry_host: ["Retry local host", "Restart a failed local host. The request is confirmed after a fresh readiness check.", "Retry local host"],
  export_system_health: ["Export redacted diagnostics", "In System health, run checks and choose Export redacted diagnostics. Choose the file yourself. Only the save status is shared.", "Open System health", "health"],
  hermes_recovery: ["Hermes recovery", "Check the upgrade status only, or open System health to review and install the upgrade there.", "Check recovery", "health"],
  apply_setup: ["Apply setup", "Review your local settings, then confirm the changes in Setup. Share only the result.", "Open Setup", "setup"],
  pick_hermes_worker_destination: ["Choose a worker folder", "Choose the destination in Setup. The folder and its path stay private.", "Open Setup", "setup"],
  setup_model_catalog: ["Check available models", "In Setup, select a provider and choose Refresh models. Share whether the list is live or cached.", "Open Setup", "setup"],
  test_setup_connection: ["Test the provider connection", "Choose a provider and test its connection in Setup. Sign-in details stay on this computer.", "Open Setup", "setup"],
  open_setup_provider_page: ["Open provider page", "Choose the provider link in Setup to open it in your browser. The client cannot choose a URL.", "Open Setup", "setup"],
  setup_codex_sign_in: ["Sign in to Codex", "Start or repair sign-in in Setup. Complete authentication yourself. Only the outcome is shared.", "Open Setup", "setup"],
};

@Component({
  selector: "praxis-desktop-request",
  templateUrl: "./desktop-request-organism.component.html",
  styleUrl: "./desktop-request-organism.component.css",
})
export class DesktopRequestOrganism {
  private readonly desktop = inject(DesktopBridge);
  private readonly document = inject(DOCUMENT);
  private readonly navigation = inject(ShellNavigationService);
  protected readonly review = this.desktop.review;
  protected readonly item = computed(() => this.review.selection() ?? this.review.pending()[0]);
  protected readonly info = instructions;
  readonly disabled = input(false);

  constructor() {
    if (!this.desktop.available) return;
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    const poll = async () => {
      clearTimeout(timer);
      if (closed || this.document.hidden) return;
      await this.review.refresh();
      if (!closed && !this.document.hidden) timer = setTimeout(poll, 15_000);
    };
    this.document.addEventListener("visibilitychange", poll);
    inject(DestroyRef).onDestroy(() => {
      closed = true;
      clearTimeout(timer);
      this.document.removeEventListener("visibilitychange", poll);
    });
    void poll();
  }

  protected async reviewRequest(upgrade = false) {
    const item = this.item();
    if (!item || this.disabled() || !this.review.arm(item)) return;
    try {
      switch (item.action) {
        case "hermes_recovery":
          if (upgrade) await this.navigation.navigate("health");
          else await this.desktop.reviewHermesRecovery();
          break;
        case "setup_environment": await this.desktop.setupEnvironment(); break;
        case "host_diagnostics": await this.desktop.hostDiagnostics(); break;
        case "inspect_setup": await this.desktop.inspectSetup(); break;
        case "retry_host": await this.desktop.retryHost(); break;
        default: await this.navigation.navigate(instructions[item.action][3] ?? "setup");
      }
    } catch {
      if (!this.review.message()) this.review.message.set("Review interrupted. Refresh the request before continuing.");
    }
  }
}
