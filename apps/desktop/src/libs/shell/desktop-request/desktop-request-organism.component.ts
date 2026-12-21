import { DOCUMENT } from "@angular/common";
import { Component, DestroyRef, computed, inject, input, signal } from "@angular/core";
import { DesktopBridge } from "../../../app/native/desktop-bridge.service";
import type { DesktopAction, DesktopRequestReceipt_Serialize as Receipt,
  DesktopUpdateInspection_Serialize as Inspection } from "../../../generated/desktop-ipc";
import { ActivityService } from "../../activity";
import { DesktopPresentationService } from "../desktop-presentation.service";
import { ShellNavigationService } from "../shell-navigation.service";

const instructions: Record<DesktopAction, [string, string, string, string?, ("open" | "locked")?]> = {
  unlock_manager: ["Unlock Manager", "Share the result of the next unlock. Use Open manager. Device access may unlock automatically. Credentials stay here.", "Open Manager", "manager", "open"],
  lock_manager: ["Lock Manager", "Use Lock manager on this device. Only the result is shared.", "Open Manager", "manager", "locked"],
  unlock_overview: ["Unlock Overview", "Share the result of the next unlock. Use Open overview. Device access may unlock automatically. Credentials stay here.", "Open Overview", "overview", "open"],
  lock_overview: ["Lock Overview", "Use Lock overview on this device. Only the result is shared.", "Open Overview", "overview", "locked"],
  unlock_activity: ["Unlock Activity", "Share the result of the next unlock. Use Unlock activity. Device access may unlock automatically. Credentials stay here.", "Open Activity", "activity", "open"],
  lock_activity: ["Lock Activity", "Use Lock activity in the Activity panel. Only the result is shared.", "Open Activity", "activity", "locked"],
  kanban_unlock: ["Unlock Kanban", "Share the result of the next unlock. Use Open board. Device access may unlock automatically. Credentials stay here.", "Open Kanban", "kanban", "open"],
  kanban_lock: ["Lock Kanban", "Use Lock board on this device. Only the result is shared.", "Open Kanban", "kanban", "locked"],
  unlock_reports: ["Unlock Reports", "Share the result of the next unlock. Use Open reports. Device access may unlock automatically. Credentials stay here.", "Open Reports", "reports", "open"],
  lock_reports: ["Lock Reports", "Use Lock reports on this device. Only the result is shared.", "Open Reports", "reports", "locked"],
  unlock_workspace_registry: ["Unlock workspace preferences", "Share the result of the next unlock. Use Manage workspaces, then Open workspace preferences. Device access may unlock automatically. Credentials stay here.", "Open Settings", "settings", "open"],
  unlock_provider_investigation: ["Unlock GitHub investigation", "Share the result of the next unlock. Use Manage GitHub investigation, then Open GitHub investigation. Device access may unlock automatically. Credentials stay here.", "Open Settings", "settings", "open"],
  unlock_jira_investigation: ["Unlock Jira investigation", "Share the result of the next unlock. Use Manage Jira investigation, then Open Jira investigation. Device access may unlock automatically. Credentials stay here.", "Open Settings", "settings", "open"],
  kanban_open_issue: ["Open a linked issue", "Select a Kanban card and choose a linked issue to open in your browser. The client cannot choose a URL.", "Open Kanban", "kanban"],
  pick_workspace_root: ["Choose a workspace folder", "Choose a folder on this device. Share only whether you selected one. This does not create or change a workspace.", "Choose folder"],
  exchange_desktop_presentation: ["Check desktop presentation", "Check whether this window can receive requests. This check never opens or acknowledges an offer.", "Check presentation"],
  observe_read: ["Check Activity recording", "Read the local preparation setting and record the attempt in Activity. Share only whether recording succeeded.", "Check recording"],
  host_diagnostics: ["Host diagnostics", "Share whether the last local failure was during startup or while running.", "Check host"],
  setup_environment: ["Setup environment", "Share the operating system only. Local folders stay private.", "Check environment"],
  inspect_setup: ["Setup readiness", "Check local tools, worker and Manager. Share only the readiness result.", "Check setup"],
  retry_host: ["Retry local host", "Restart a failed local host. The request is confirmed after a fresh readiness check.", "Retry local host"],
  export_report: ["Export local report", "In Reports, review the range and export permission, then choose Export JSON. Only the download request status is shared.", "Open Reports", "reports"],
  check_desktop_update: ["Check for updates", "Share the installed version, executable SHA-256 and available Windows preview. No installation.", "Check for updates"],
  update_desktop: ["Update Praxis", "Check the installed build and available Windows preview. You will review the exact installer before confirming.", "Review update"],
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
  private readonly activity = inject(ActivityService);
  private readonly presentation = inject(DesktopPresentationService);
  protected readonly review = this.desktop.review;
  protected readonly item = computed(() => this.review.previous() ? undefined : this.review.selection() ?? this.review.pending()[0]);
  protected readonly info = instructions;
  readonly disabled = input(false);
  protected readonly showHealth = computed(() => this.review.queueOffline() && this.navigation.view().id !== "health");

  protected openHealth() {
    if (this.showHealth() && !this.disabled() && !this.review.busy()) void this.navigation.navigate("health");
  }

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

  private readonly preview = signal<{ item: Receipt; update: Inspection } | null>(null);
  protected readonly inspection = computed(() => {
    const preview = this.preview();
    return preview?.item === this.review.selection() ? preview?.update : undefined;
  });
  protected readonly checkingUpdate = signal(false);

  private async checkUpdate(item: Receipt) {
    this.checkingUpdate.set(true);
    try {
      const result = await this.desktop.checkDesktopUpdate();
      if (item !== this.review.selection() || this.disabled()) return;
      if (result.status !== "ok") {
        this.review.message.set("Could not read the installed build. Check System health and retry.");
        return;
      }
      if (item.action === "update_desktop" && result.data.target) {
        this.preview.set({ item, update: result.data });
        return;
      }
      await this.review.update(item, result.data, () => { throw new Error("Local consent required."); });
    } finally { this.checkingUpdate.set(false); }
  }

  protected async install() {
    const item = this.review.selection();
    const update = this.inspection();
    if (!item || item.action !== "update_desktop" || !update?.target || this.disabled() || this.checkingUpdate()) return;
    this.preview.set(null);
    try {
      await this.review.update(item, update, target => this.desktop.updateDesktop(progress =>
        this.review.message.set(progress.kind === "downloading" ? "Downloading the reviewed installer…" :
          "Starting the installer. After Praxis reopens, check the installed version."), target));
    } catch { /* The review retains the recovery step when the claim fails. */ }
  }

  protected readonly checking = signal(false);
  private readonly accessResult = signal<{ id: string; text: string } | null>(null);
  protected readonly accessNote = computed(() => {
    const result = this.accessResult();
    return result?.id === this.review.selection()?.submissionId ? result?.text : undefined;
  });
  protected readonly destinationOpen = computed(() => {
    const item = this.review.selection();
    const view = item && instructions[item.action][3];
    return view === "activity" ? this.activity.opened() : view === this.navigation.view().id;
  });

  protected async checkAccess() {
    const item = this.review.selection();
    const desired = item && instructions[item.action][4];
    if (!item || !desired || this.disabled() || this.review.busy() || this.checking()) return;
    this.checking.set(true);
    const revision = this.desktop.workspaceRevision();
    try {
      const current = await this.desktop.currentAccess(item.action);
      if (item !== this.review.selection() || this.review.busy() || this.disabled()) return;
      if (current === "unknown" || revision !== this.desktop.workspaceRevision()) {
        this.review.message.set("Access could not be verified. Check the current workspace and refresh.");
      } else if (current !== desired) {
        this.accessResult.set({ id: item.submissionId, text:
          current === "open" ? "This view is still open. Use the lock control or decline." :
            "This view is still locked. Open it locally or decline." });
      } else {
        await this.review.run(item.action, async () =>
          (await this.desktop.currentAccess(item.action)) === desired && revision === this.desktop.workspaceRevision()
            ? `already_${desired}` : "interrupted", result => result);
      }
    } catch {
      if (item === this.review.selection()) this.review.message.set("Check this view locally, then refresh.");
    } finally { this.checking.set(false); }
  }

  protected async reviewRequest(upgrade = false) {
    const item = this.item();
    if (!item || this.disabled() || !this.review.arm(item)) return;
    this.accessResult.set(null);
    try {
      switch (item.action) {
        case "check_desktop_update":
        case "update_desktop": await this.checkUpdate(item); break;
        case "lock_activity":
        case "unlock_activity":
          if (!this.activity.opened()) this.activity.toggle();
          break;
        case "pick_workspace_root": await this.desktop.reviewFolder(); break;
        case "exchange_desktop_presentation": await this.presentation.checkExchange(); break;
        case "observe_read": await this.desktop.reviewRead(item.workspaceId); break;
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
