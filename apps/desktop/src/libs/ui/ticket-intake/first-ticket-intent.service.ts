import { Injectable, signal } from "@angular/core";

const storageKey = "praxis.first-ticket-workspace.v1";

@Injectable({ providedIn: "root" })
export class FirstTicketIntent {
  private readonly selected = signal(localStorage.getItem(storageKey));
  readonly workspaceId = this.selected.asReadonly();

  begin(workspaceId: string): void {
    localStorage.setItem(storageKey, workspaceId);
    this.selected.set(workspaceId);
  }

  clear(workspaceId: string): void {
    if (this.selected() !== workspaceId) return;
    localStorage.removeItem(storageKey);
    this.selected.set(null);
  }
}
