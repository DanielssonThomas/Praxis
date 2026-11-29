import { JsonPipe } from "@angular/common";
import { Component, input } from "@angular/core";
import type { JiraInvestigation } from "../../../../generated/desktop-ipc";
import { jiraAvailability } from "./jira-investigation.model";

@Component({
  selector: "praxis-jira-evidence",
  imports: [JsonPipe],
  templateUrl: "./jira-evidence-molecule.component.html",
  styleUrl: "./jira-evidence-molecule.component.css",
})
export class JiraEvidenceMolecule {
  readonly view = input.required<JiraInvestigation>();
  protected readonly availability = jiraAvailability;
}
