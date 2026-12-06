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
    const { runId, blockingQuestion } = this.review();
    const answerField = form.elements.namedItem("answer");
    const answer = answerField instanceof HTMLTextAreaElement ? answerField.value.trim() : undefined;
    if (blockingQuestion && answerField instanceof HTMLTextAreaElement &&
        (!answer || new TextEncoder().encode(answer).length > 1400 || /[\p{C}\p{Z}]/u.test(answer.replace(/[ \t\n]/g, "")))) {
      answerField.setCustomValidity("Enter up to 1400 UTF-8 bytes for the reviewed answer.");
      answerField.reportValidity();
      answerField.setCustomValidity("");
      return;
    }
    if (blockingQuestion && !answer) return;
    if (this.submission?.guidance !== guidance || this.submission.runId !== runId ||
        this.submission.blockingAnswer?.questionId !== blockingQuestion?.id || this.submission.blockingAnswer?.text !== answer) {
      this.submission = { runId, guidance, submissionId: crypto.randomUUID(),
        ...(blockingQuestion && answer && { blockingAnswer: { questionId: blockingQuestion.id, text: answer } }) };
    }
    this.requested.emit({ input: this.submission, form });
  }
}
