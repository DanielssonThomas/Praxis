import { Component, computed, effect, ElementRef, inject, input, output, signal, viewChild, viewChildren } from "@angular/core";
import { RouterLink } from "@angular/router";
import { DesktopBridge } from "../../native/desktop-bridge.service";
import { ButtonAtom } from "../../ui/button/button-atom.component";
import type { ShellView } from "../shell-view.model";
import { WindowControlsMolecule } from "../window-controls/window-controls-molecule.component";

@Component({
  selector: "praxis-shell-menu",
  imports: [ButtonAtom, RouterLink, WindowControlsMolecule],
  templateUrl: "./shell-menu-organism.component.html",
  styleUrl: "./shell-menu-organism.component.css",
  host: { "(document:keydown.escape)": "close()" },
})
export class ShellMenuOrganism {
  readonly views = input.required<readonly ShellView[]>();
  readonly activeView = input.required<string>();
  readonly navigationAvailable = input(false);
  readonly activityAvailable = input(false);
  readonly activityOpened = input(false);
  readonly activityAttentionCount = input(0);
  readonly activityToggled = output<void>();
  protected readonly native = inject(DesktopBridge).available;
  protected readonly open = signal(false);
  protected readonly sections = computed(() => [
    { id: "workspace", label: "Workspace", views: this.views().filter(({ section }) => section === "workspace") },
    { id: "configuration", label: "Configuration", views: this.views().filter(({ section }) => section === "configuration") },
  ]);
  private readonly toggle = viewChild("toggle", { read: ElementRef<HTMLButtonElement> });
  private readonly activityToggle = viewChild("activityToggle", { read: ElementRef<HTMLButtonElement> });
  private readonly destinations = viewChildren<ElementRef<HTMLAnchorElement>>("destination");

  constructor() {
    effect(() => {
      if (!this.navigationAvailable()) this.open.set(false);
    });
  }

  focusActivity(): void {
    this.activityToggle()?.nativeElement.focus();
  }

  protected focusNavigation(event: Event): void {
    if (!this.open()) return;
    event.preventDefault();
    this.destinations()[0]?.nativeElement.focus();
  }

  protected close(event?: MouseEvent): void {
    if (!this.open() || event?.ctrlKey || event?.metaKey || event?.shiftKey || event?.altKey || (event && event.button !== 0)) return;
    this.open.set(false);
    this.toggle()?.nativeElement.focus();
  }
}
