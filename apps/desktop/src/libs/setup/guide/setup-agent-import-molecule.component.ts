import { Component, computed, input, signal } from "@angular/core";
import type { SetupAgentImportChoice, SetupAgentImportPreview, SetupAgentImportSource } from "../../../app/native/desktop-bridge.service";

function eligible(source: SetupAgentImportSource): string[] {
  return source.items.flatMap(({ targets }) =>
    targets.filter(({ status }) => status === "eligible").map(({ id }) => id));
}

@Component({
  selector: "praxis-setup-agent-import",
  templateUrl: "./setup-agent-import-molecule.component.html",
  styleUrl: "./setup-agent-import-molecule.component.css",
})
export class SetupAgentImportMolecule {
  readonly preview = input.required<SetupAgentImportPreview>();
  readonly busy = input(false);
  protected readonly enabled = signal(true);
  private readonly excluded = signal(new Set<string>());
  protected readonly sourceLabels = { codex: "Codex CLI", claudeCode: "Claude Code" };
  protected readonly kindLabels = { skill: "Skill", mcp: "MCP server", memory: "Memory", instructions: "Instructions", settings: "Settings" };
  protected readonly active = computed(() => this.preview().choice?.enabled ?? this.enabled());
  protected readonly locked = computed(() => this.busy() || this.preview().choice !== null);
  private readonly selection = computed(() => {
    const preview = this.preview();
    const excluded = this.excluded();
    return new Set(preview.choice?.selectedIds ?? preview.sources.flatMap(eligible).filter((id) => !excluded.has(id)));
  });

  choice(): SetupAgentImportChoice {
    const preview = this.preview();
    const enabled = this.active();
    return preview.choice ?? { id: preview.id, enabled, selectedIds: enabled ? [...this.selection()] : [] };
  }

  protected checked(id: string): boolean {
    return this.active() && this.selection().has(id);
  }

  protected sourceHasEligible(source: SetupAgentImportSource): boolean {
    return eligible(source).length > 0;
  }

  protected sourceChecked(source: SetupAgentImportSource): boolean {
    const ids = eligible(source);
    return ids.length > 0 && ids.every((id) => this.checked(id));
  }

  protected sourcePartial(source: SetupAgentImportSource): boolean {
    return !this.sourceChecked(source) && eligible(source).some((id) => this.checked(id));
  }

  protected choose(ids: readonly string[], checked: boolean): void {
    this.excluded.update((current) => {
      const updated = new Set(current);
      for (const id of ids) {
        if (checked) updated.delete(id);
        else updated.add(id);
      }
      return updated;
    });
  }

  protected chooseSource(source: SetupAgentImportSource, checked: boolean): void {
    this.choose(eligible(source), checked);
  }
}
