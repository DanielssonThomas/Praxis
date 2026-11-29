import { Component, computed, DestroyRef, inject, signal } from "@angular/core";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { ButtonAtom } from "../../ui/button/button-atom.component";

@Component({
  selector: "praxis-window-controls",
  imports: [ButtonAtom],
  templateUrl: "./window-controls-molecule.component.html",
  styleUrl: "./window-controls-molecule.component.css",
})
export class WindowControlsMolecule {
  private readonly bridge = inject(DesktopBridge);
  protected readonly maximized = signal(false);
  protected readonly sizeLabel = computed(() => this.maximized() ? "Restore window" : "Maximize window");
  protected readonly error = signal("");
  private resizeTimer?: ReturnType<typeof setTimeout>;
  private readVersion = 0;
  private readonly resized = () => {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => { void this.refreshWindowState(); }, 120);
  };

  constructor() {
    window.addEventListener("resize", this.resized);
    inject(DestroyRef).onDestroy(() => {
      ++this.readVersion;
      clearTimeout(this.resizeTimer);
      window.removeEventListener("resize", this.resized);
    });
    void this.refreshWindowState();
  }

  protected async perform(action: Parameters<DesktopBridge["windowAction"]>[0]): Promise<void> {
    this.error.set("");
    try {
      await this.bridge.windowAction(action);
      if (action === "toggleMaximize") await this.refreshWindowState();
    } catch {
      this.error.set("Could not change the window state.");
    }
  }

  private async refreshWindowState(): Promise<void> {
    const version = ++this.readVersion;
    try {
      const maximized = await this.bridge.windowIsMaximized();
      if (version === this.readVersion) this.maximized.set(maximized);
    } catch {
      // Window actions remain usable when the window manager cannot report its size state.
    }
  }
}
