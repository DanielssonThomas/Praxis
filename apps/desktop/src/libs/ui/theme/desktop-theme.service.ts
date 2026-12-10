import { DOCUMENT } from "@angular/common";
import { effect, inject, Injectable, signal } from "@angular/core";
import type { DisplayTheme } from "../../../generated/desktop-ipc";
import { DesktopBridge } from "../../../app/native/desktop-bridge.service";
import { HostLaunchService } from "../../../app/native/host-launch.service";

const REFRESH_INTERVAL_MS = 3_000;

@Injectable({ providedIn: "root" })
export class DesktopThemeService {
  private readonly bridge = inject(DesktopBridge);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject(HostLaunchService);
  private readonly current = signal<DisplayTheme>("dark");
  private revision = 0;
  private saving = false;
  readonly theme = this.current.asReadonly();

  constructor() {
    effect(() => { this.document.documentElement.dataset["praxisTheme"] = this.theme(); });
    effect(onCleanup => {
      if (!this.bridge.available || this.host.status() !== null) return;
      let active = true;
      let pending = false;
      let timer: ReturnType<typeof setTimeout>;
      const refresh = async () => {
        clearTimeout(timer);
        if (!active || pending || this.document.hidden) return;
        const revision = this.revision;
        pending = true;
        try {
          if (this.saving) return;
          const settings = await this.bridge.readSettings();
          if (active && revision === this.revision && settings.status === "ok") {
            this.current.set(settings.data.display.theme ?? "dark");
          }
        } catch { /* Retain the last observed appearance while the host is unavailable. */ }
        finally {
          pending = false;
          if (active && !this.document.hidden) timer = setTimeout(refresh, REFRESH_INTERVAL_MS);
        }
      };
      this.document.addEventListener("visibilitychange", refresh);
      void refresh();
      onCleanup(() => {
        active = false;
        clearTimeout(timer);
        this.document.removeEventListener("visibilitychange", refresh);
      });
    });
  }

  async save(theme: DisplayTheme): Promise<void> {
    this.revision++;
    this.saving = true;
    try {
      const result = await this.bridge.saveDisplayTheme(theme);
      if (result.status === "error") throw new Error(result.error.message);
      this.current.set(result.data);
    } finally {
      this.saving = false;
    }
  }
}
