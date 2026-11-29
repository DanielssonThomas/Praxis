import { Component, inject, input, output } from "@angular/core";
import { HostLaunchService } from "../../native/host-launch.service";
import { ButtonAtom } from "../button/button-atom.component";

@Component({
  selector: "praxis-operator-unlock",
  imports: [ButtonAtom],
  templateUrl: "./operator-unlock-molecule.component.html",
  styleUrl: "./operator-unlock-molecule.component.css",
})
export class OperatorUnlockMolecule {
  readonly formName = input.required<string>();
  readonly action = input.required<string>();
  readonly busy = input(false);
  readonly credentialSubmitted = output<string>();
  protected readonly deviceOperator = inject(HostLaunchService).deviceOperator;

  protected submit(event: SubmitEvent, form: HTMLFormElement): void {
    event.preventDefault();
    if (this.busy()) return;
    if (this.deviceOperator()) {
      this.credentialSubmitted.emit("");
      return;
    }
    const field = form.elements.namedItem("operatorToken");
    if (!(field instanceof HTMLInputElement)) return;
    const credential = field.value.trim();
    field.value = "";
    if (credential) this.credentialSubmitted.emit(credential);
  }
}
