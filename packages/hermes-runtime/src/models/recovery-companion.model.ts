export interface HermesRecoveryPayload {
  manifest: string;
  helper: string;
  recoveryExtension: string;
}

export interface HermesRecoveryCommand {
  binding: string;
  board: readonly [path: string, device: string, file: string];
  python: string;
  cwd: string;
  args: string[];
}
