import type { investigationSource } from "@praxis/contracts";
import type { InvestigationConsent, InvestigationDecision, InvestigationRun, JiraConsent, JiraDecision, JiraRun, JiraSource } from "@praxis/contracts";

export type Source = typeof investigationSource | JiraSource;

export type Decision = InvestigationDecision | JiraDecision;

export type Run = InvestigationRun | JiraRun;

export type Consent = InvestigationConsent | JiraConsent;
