import { DestroyRef, inject, Injectable, signal } from "@angular/core";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { FormControl } from "@angular/forms";
import { NavigationEnd, Router, type NavigationExtras } from "@angular/router";
import { filter } from "rxjs";
import { SetupActivity } from "../features/setup";
import { managerView, views } from "./shell-navigation";
import { workspaceDirection } from "./shell-transition";
import type { ShellView } from "./shell-view.model";

@Injectable({ providedIn: "root" })
export class ShellNavigationService {
  private readonly router = inject(Router);
  private readonly setup = inject(SetupActivity);
  private readonly drafts = new Map<string, string>();
  private readonly current = signal<ShellView>(managerView);
  private readonly arrival = signal<ReturnType<typeof workspaceDirection>>(null);
  readonly announcement = signal("");
  private arrivalTimer?: ReturnType<typeof setTimeout>;
  private routed = false;

  readonly view = this.current.asReadonly();
  readonly viewArrival = this.arrival.asReadonly();
  readonly command = new FormControl("", { nonNullable: true });

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.arrivalTimer));
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      takeUntilDestroyed(),
    ).subscribe(({ urlAfterRedirects }) => {
      const path = this.router.parseUrl(urlAfterRedirects).root.children["primary"]?.segments[0]?.path;
      const next = views.find(({ id }) => id === path) ?? managerView;
      const previous = this.current().id;
      const direction = this.routed ? workspaceDirection(previous, next.id) : null;
      this.routed = true;
      if (previous === next.id) return;
      clearTimeout(this.arrivalTimer);
      this.arrival.set(direction);
      // Allow the ten visible overview panes to complete their staggered entry.
      if (direction) this.arrivalTimer = setTimeout(() => this.arrival.set(null), 1_000);
      if (this.command.value) this.drafts.set(previous, this.command.value);
      else this.drafts.delete(previous);
      this.current.set(next);
      this.announcement.set(next.label);
      this.command.setValue(this.drafts.get(next.id) ?? "");
    });
  }

  async navigate(viewId: string, extras?: NavigationExtras): Promise<void> {
    if (this.setup.busy()) return;
    await this.router.navigate(["/", viewId], extras);
  }
}
