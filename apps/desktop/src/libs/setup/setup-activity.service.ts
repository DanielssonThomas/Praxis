import { Injectable, computed, signal } from "@angular/core";
import type { SetupAttempt } from "./models/setup-activity.model";

@Injectable({ providedIn: "root" })
export class SetupActivity {
  private readonly active = signal<SetupAttempt | null>(null);
  private readonly recovering = signal(false);
  readonly connectionFeedback = signal("");
  readonly connectionUpdating = computed(() => this.active()?.kind === "connectionUpdate");
  readonly busy = computed(() => this.active() !== null);
  readonly preparing = computed(() => {
    const kind = this.active()?.kind;
    return kind === "apply" || kind === "connectionUpdate" || kind === "signIn" || this.recovering();
  });

  begin(kind: SetupAttempt["kind"]): SetupAttempt | null {
    if (this.active()) return null;
    const attempt = { kind };
    this.active.set(attempt);
    return attempt;
  }

  current(attempt: SetupAttempt): boolean {
    return this.active() === attempt;
  }

  recover(attempt: SetupAttempt): void {
    if (this.current(attempt)) this.recovering.set(true);
  }

  finish(attempt: SetupAttempt): void {
    if (this.current(attempt)) {
      this.active.set(null);
      this.recovering.set(false);
    }
  }
}
