import type { SetupProgress } from "../../../native/desktop-bridge.service";

export type SetupOperation =
  | { kind: "working"; stage: SetupProgress }
  | { kind: "complete"; downloaded: boolean }
  | { kind: "error"; problem: string };
