export type Request =
  | { command: "register"; closure: { path: string; nonce: string } }
  | { command: "start"; execution: { checkout: string; node: string; manager: string; startScript: string; verifyScript: string;
    port: number } }
  | { command: "observe" | "verify" | "close" };
