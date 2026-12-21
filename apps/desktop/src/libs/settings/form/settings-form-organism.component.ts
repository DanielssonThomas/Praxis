import { afterNextRender, Component, inject, Injector, input, output, signal } from "@angular/core";
import type { PortableSettings, WorkerRuntime } from "../../../generated/desktop-ipc";
import { ButtonAtom } from "../../ui/button";

interface Correction { name: string; label: string; help: string }

function corrections(form: HTMLFormElement, settings: PortableSettings): Correction[] {
  const issues: Correction[] = [];
  const validProfile = (name: string) => name.length <= 80 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name);
  const profileHelp = "Use up to 80 lowercase letters or digits. Separate words with a single dot, underscore or hyphen.";
  const profiles = settings.policy.profiles;
  if (profiles.length > 20 || !profiles.every(validProfile)) {
    issues.push({ name: "profiles", label: "Axiom profiles", help: "List up to 20 names separated by commas. " + profileHelp });
  }
  if (!validProfile(settings.manager.profile)) {
    issues.push({ name: "managerProfile", label: "Hermes manager profile", help: profileHelp });
  }
  for (const role of ["manager", "worker"] as const) {
    const model = settings[role].model;
    if (model && (model.length > 120 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model))) {
      issues.push({
        name: role + "Model", label: role === "manager" ? "Manager model" : "Worker model",
        help: "Start the model name with a letter or digit. Use up to 120 letters, digits or . _ : / - without spaces.",
      });
    }
  }
  const badInput = (name: string) => {
    const field = form.elements.namedItem(name);
    return field instanceof HTMLInputElement && field.validity.badInput;
  };
  const { maxTaskTokens, maxTaskUsd } = settings.budgets;
  if (badInput("maxTaskTokens") || (maxTaskTokens != null && (!Number.isSafeInteger(maxTaskTokens) || maxTaskTokens < 1))) {
    issues.push({ name: "maxTaskTokens", label: "Maximum task tokens", help: "Enter a whole number above zero or leave blank for no cap." });
  }
  if (badInput("maxTaskUsd") || (maxTaskUsd != null && (!Number.isFinite(maxTaskUsd) || maxTaskUsd < 0))) {
    issues.push({ name: "maxTaskUsd", label: "Maximum task cost in USD", help: "Enter zero or a positive amount, or leave blank for no cap." });
  }
  return issues;
}

@Component({
  selector: "praxis-settings-form",
  imports: [ButtonAtom],
  templateUrl: "./settings-form-organism.component.html",
  styleUrl: "./settings-form-organism.component.css",
})
export class SettingsFormOrganism {
  readonly settings = input.required<PortableSettings>();
  readonly busy = input(false);
  readonly feedback = input("");
  readonly submitted = output<PortableSettings>();

  private readonly injector = inject(Injector);
  protected readonly correction = signal<Correction | null>(null);
  protected readonly edited = signal(false);

  protected edit(event: Event): void {
    this.edited.set(true);
    const field = event.target;
    if (field instanceof HTMLInputElement && field.form && this.correction()?.name === field.name) {
      const remaining = corrections(field.form, this.readSettings(field.form));
      this.correction.set(remaining.find(issue => issue.name === field.name) ?? null);
    }
  }

  private readSettings(form: HTMLFormElement): PortableSettings {
    const fields = new FormData(form);
    const read = (name: string) => String(fields.get(name) ?? "").trim();
    const numberOrNull = (name: string) => read(name) === "" ? null : Number(read(name));
    const { projectPreparation: _projectPreparation, workerApplicationCapacity: _workerApplicationCapacity, ...settings } = this.settings();
    return {
      ...settings,
      policy: {
        axiomEnabled: fields.has("axiomEnabled"),
        profiles: read("profiles").split(",").map((profile) => profile.trim()).filter(Boolean),
      },
      manager: {
        runtime: "hermes",
        profile: read("managerProfile"),
        model: read("managerModel") || null,
      },
      worker: {
        runtime: read("workerRuntime") as WorkerRuntime,
        model: read("workerModel") || null,
      },
      budgets: { maxTaskTokens: numberOrNull("maxTaskTokens"), maxTaskUsd: numberOrNull("maxTaskUsd") },
      memory: { enabled: fields.has("memoryEnabled") },
      display: { autoPresent: fields.has("autoPresent") },
    };
  }

  protected submit(event: SubmitEvent): void {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement) || this.busy()) return;
    const proposed = this.readSettings(form);
    const issue = corrections(form, proposed)[0] ?? null;
    this.correction.set(issue);
    if (issue) {
      afterNextRender(() => {
        const field = form.elements.namedItem(issue.name);
        if (this.correction() === issue && field instanceof HTMLInputElement) {
          field.focus({ preventScroll: true });
          field.scrollIntoView({ block: "center" });
        }
      }, { injector: this.injector });
      return;
    }
    this.edited.set(false);
    this.submitted.emit(proposed);
  }
}
