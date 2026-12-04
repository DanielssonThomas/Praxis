import { Injectable, signal } from "@angular/core";
import type { ActivityCard } from "./desktop-bridge.service";

@Injectable({ providedIn: "root" })
export class ActivityNavigation {
  private readonly destination = signal<{ kind: "operation" | "request"; id: string } | null>(null);
  readonly pending = this.destination.asReadonly();
  readonly cards = signal<readonly ActivityCard[]>([]);

  open(kind: "operation" | "request", id: string): void {
    this.destination.set({ kind, id });
  }
}
