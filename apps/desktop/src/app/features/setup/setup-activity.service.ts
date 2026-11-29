import { Injectable, computed, signal } from "@angular/core";
import type { SetupAttempt } from "./setup-activity.model";

@Injectable({ providedIn: "root" })
export class SetupActivity {
  private readonly active = signal<SetupAttempt | null>(null);
  readonly busy = computed(() => this.active() !== null);
  readonly preparing = computed(() => {
    const kind = this.active()?.kind;
    return kind === "apply" || kind === "signIn";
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

  finish(attempt: SetupAttempt): void {
    if (this.current(attempt)) this.active.set(null);
  }
}
