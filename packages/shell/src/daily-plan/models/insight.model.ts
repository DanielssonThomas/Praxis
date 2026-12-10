import type { WorkspaceId } from "@praxis/contracts";
import type { DailyPlanView } from "./view.model.js";

export type ReadPreview = () => Promise<{ workspaceId: WorkspaceId; view: DailyPlanView } | undefined>;
