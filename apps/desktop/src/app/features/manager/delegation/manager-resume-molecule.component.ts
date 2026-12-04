import { Component, input, output } from "@angular/core";
import { ButtonAtom } from "../../../ui/button/button-atom.component";
import type { ManagerResumeReview, ResumeInput } from "./manager-resume.model";

@Component({
  selector: "praxis-manager-resume",
  imports: [ButtonAtom],
  templateUrl: "./manager-resume-molecule.component.html",
  styleUrl: "./manager-resume-molecule.component.css",
})
export class ManagerResumeMolecule {
  readonly review = input.required<ManagerResumeReview>();
  readonly busy = input.required<boolean>();
  readonly requested = output<{ input: ResumeInput; form: HTMLFormElement }>();
  private submission?: ResumeInput;

  protected resetSubmission(): void {
    this.submission = undefined;
  }

  protected submit(event: SubmitEvent): void {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement) || this.busy() || this.review().unavailable || !form.reportValidity()) return;
    const field = form.elements.namedItem("guidance");
    if (!(field instanceof HTMLInputElement)) return;
    const guidance = field.value.trim();
    if (!guidance || new TextEncoder().encode(guidance).length > 512 || /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u.test(guidance)) {
      field.setCustomValidity("Enter up to 512 UTF-8 bytes of printable recovery guidance.");
      field.reportValidity();
      field.setCustomValidity("");
      return;
    }
    const { runId } = this.review();
    if (this.submission?.guidance !== guidance || this.submission.runId !== runId) {
      this.submission = { runId, guidance, submissionId: crypto.randomUUID() };
    }
    this.requested.emit({ input: this.submission, form });
  }
}
