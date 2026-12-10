import type { ManagerBriefing_Serialize } from "../../../../generated/desktop-ipc";

export type Briefing = Extract<ManagerBriefing_Serialize, { availability: "briefing" }>;
