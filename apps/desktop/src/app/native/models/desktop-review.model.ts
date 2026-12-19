import type { DesktopRequestReview_Deserialize as Operation } from "../../../generated/desktop-ipc";

export type Finish = Extract<Operation, { kind: "finish" }>;
export type Claim = Omit<Finish, "kind" | "outcome">;
