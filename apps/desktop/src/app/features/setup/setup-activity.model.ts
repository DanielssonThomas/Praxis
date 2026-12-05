export interface SetupAttempt {
  readonly kind: "apply" | "connectionUpdate" | "signIn" | "check" | "workerRuntimeStage";
}
