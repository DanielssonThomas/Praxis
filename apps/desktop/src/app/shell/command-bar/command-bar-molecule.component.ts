import { afterRenderEffect, Component, computed, effect, ElementRef, input, output, signal, viewChild, viewChildren } from "@angular/core";
import { toObservable, toSignal } from "@angular/core/rxjs-interop";
import { RouterLink } from "@angular/router";
import { FormControl, ReactiveFormsModule } from "@angular/forms";
import { startWith, switchMap } from "rxjs";
import { ButtonAtom } from "../../ui/button/button-atom.component";
import type { ManagerCatalogEntry } from "../../native/desktop-bridge.service";
import type { ManagerComposerContext } from "../shell-command.model";
import { matchSlashCommands } from "../shell-navigation";

@Component({
  selector: "praxis-command-bar",
  imports: [ButtonAtom, ReactiveFormsModule, RouterLink],
  templateUrl: "./command-bar-molecule.component.html",
  styleUrl: "./command-bar-molecule.component.css",
  host: {
    "(document:pointerdown)": "dismissContextOutside($event)",
    "(document:focusin)": "dismissContextOutside($event)",
  },
})
export class CommandBarMolecule {
  focus(): void {
    this.field().nativeElement.focus({ preventScroll: true });
  }

  readonly command = input.required<FormControl<string>>();
  readonly feedback = input.required<string>();
  readonly placeholder = input.required<string>();
  readonly managerContext = input<ManagerComposerContext | null>(null);
  readonly skillCommands = input<readonly ManagerCatalogEntry[]>([]);
  readonly skillCommandsRequested = output<void>();
  readonly operationRequested = output<string>();
  readonly commandSubmitted = output<string>();

  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>("field");
  private readonly optionNodes = viewChildren<ElementRef<HTMLLIElement>>("suggestion");
  private readonly contextWidget = viewChild<ElementRef<HTMLElement>>("contextWidget");
  private readonly showSuggestions = signal(false);
  private readonly selected = signal(-1);
  private readonly value = toSignal(toObservable(this.command).pipe(
    switchMap((command) => command.valueChanges.pipe(startWith(command.value))),
  ), { initialValue: "" });

  private readonly needsSkillCommands = computed(() => this.showSuggestions() && this.managerContext() !== null
    && /^\s*\/[\p{L}\p{N}_-]+$/u.test(this.value()));
  protected readonly matches = computed(() => this.showSuggestions()
    ? matchSlashCommands(this.value(), this.managerContext() ? this.skillCommands() : []) : []);
  protected readonly active = computed(() => this.matches().find((_, index) => index === this.selected()));
  protected readonly activeId = computed(() => {
    const match = this.active();
    return match ? "command-" + match.id : null;
  });
  protected readonly contextOpen = signal(false);
  protected readonly contextPercent = computed(() => {
    const context = this.managerContext()?.context;
    if (context?.usedTokens == null || !context.capacityTokens) return null;
    return Math.min(100, 100 * context.usedTokens / context.capacityTokens);
  });
  protected readonly percentLabel = computed(() => {
    const percent = this.contextPercent();
    return percent === null ? "" : `${Math.floor(percent)}% used`;
  });
  protected readonly contextLevel = computed(() => {
    const percent = this.contextPercent();
    if (percent === null) return "unknown";
    if (percent >= 100) return "full";
    return percent >= 80 ? "near" : "normal";
  });
  protected readonly turnTokenLabel = computed(() => {
    const usage = this.managerContext()?.usage;
    if (usage?.metering !== "reported") return "";
    return [
      usage.inputTokens == null ? "" : `${usage.inputTokens.toLocaleString()} input`,
      usage.outputTokens == null ? "" : `${usage.outputTokens.toLocaleString()} output`,
    ].filter(Boolean).join(" · ");
  });

  constructor() {
    effect(() => { if (!this.managerContext()) this.contextOpen.set(false); });
    effect(() => { if (this.needsSkillCommands()) this.skillCommandsRequested.emit(); });
    effect(() => { this.skillCommands(); this.selected.set(-1); });
    afterRenderEffect(() => {
      if (this.active()) this.optionNodes()[this.selected()]?.nativeElement.scrollIntoView({ block: "nearest" });
    });
  }

  protected dismissContextOutside(event: Event): void {
    if (this.contextOpen() && !this.contextWidget()?.nativeElement.contains(event.target as Node | null)) {
      this.contextOpen.set(false);
    }
  }

  protected closeContext(event: Event): void {
    if (!this.contextOpen()) return;
    event.preventDefault();
    event.stopPropagation();
    this.contextOpen.set(false);
  }

  protected updateSuggestions(): void {
    this.selected.set(-1);
    this.showSuggestions.set(true);
  }

  protected closeSuggestions(): void {
    this.showSuggestions.set(false);
    this.selected.set(-1);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const count = this.matches().length;
    if (event.key === "Escape" && count) {
      event.preventDefault();
      event.stopPropagation();
      this.closeSuggestions();
    } else if (count && (event.key === "ArrowDown" || event.key === "ArrowUp") && !event.shiftKey) {
      event.preventDefault();
      const current = this.selected();
      const next = event.key === "ArrowDown" ? current + 1 : current < 0 ? count - 1 : current - 1;
      this.selected.set((next + count) % count);
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (event.repeat) return;
      const active = this.active();
      this.send(active ? "/" + active.id : this.command().value);
    }
  }

  protected send(value: string, event?: SubmitEvent): void {
    event?.preventDefault();
    this.field().nativeElement.focus({ preventScroll: true });
    this.closeSuggestions();
    this.commandSubmitted.emit(value);
  }
}
