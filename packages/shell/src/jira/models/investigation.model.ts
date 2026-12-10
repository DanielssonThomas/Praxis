import type { JiraSource } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";

export type Store = OperationalStore["providerInvestigations"];

export type ConnectionView = { source: JiraSource | null; principal: string; provider: unknown; sourceKey: string; revision?: string };
