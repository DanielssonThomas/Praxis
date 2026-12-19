import type { DesktopRequestReview_Deserialize as Operation, commands } from "../../../generated/desktop-ipc";

export type ReadSignIn = () => ReturnType<typeof commands.setupCodexSignIn>;
export type Finish = Extract<Operation, { kind: "finish" }>;
export type Claim = Omit<Finish, "kind" | "outcome">;
