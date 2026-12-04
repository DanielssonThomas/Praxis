import { Component, effect, inject, input, signal } from "@angular/core";
import { DatePipe } from "@angular/common";
import { RouterLink } from "@angular/router";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { HostLaunchService } from "../../native/host-launch.service";
import { ButtonAtom } from "../../ui/button/button-atom.component";

@Component({
  selector: "praxis-host-launch",
  imports: [ButtonAtom, DatePipe, RouterLink],
  templateUrl: "./host-launch-molecule.component.html",
  styleUrl: "./host-launch-molecule.component.css",
  host: { "[hidden]": "!host.native" },
})
export class HostLaunchMolecule {
  protected readonly host = inject(HostLaunchService);
  readonly historyOnly = input(false);
  readonly healthEntry = input(false);
  private readonly bridge = inject(DesktopBridge);
  protected readonly failure = signal<Awaited<ReturnType<DesktopBridge['hostDiagnostics']>>>(null);

  constructor() {
    effect((onCleanup) => {
      this.host.status();
      this.host.retrying();
      if (!this.host.native) return;
      let current = true;
      onCleanup(() => { current = false; });
      void this.bridge.hostDiagnostics().then(record => {
        if (current) this.failure.set(record);
      }).catch(() => { /* Keep host controls available if diagnostic IPC is unavailable. */ });
    });
  }
}
