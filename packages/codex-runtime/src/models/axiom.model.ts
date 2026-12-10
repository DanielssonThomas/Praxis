export interface PolicyIdentity {
  version: string;
  digest: string;
  profiles: readonly { id: string; version: string }[];
}

export interface Brief {
  id: string;
  policy: PolicyIdentity;
  ownedPaths: string[];
  limits: { timeoutMs: number; maxAttempts: number; maxConcurrency: number };
  requiredCapabilities: string[];
}

export interface Bundle {
  policy: PolicyIdentity;
  instructions: string;
  skills: string[];
}

export interface AxiomProfile {
  program: string;
  home: string;
  userHome: string;
  workspace: string;
  environment: Record<string, string>;
}

export interface AxiomModules {
  contracts: { taskBriefSchema: { parse(value: unknown): Brief } };
  adapter: {
    buildCodexBundle(value: unknown): Promise<Bundle>;
    configureCodexProfile(profile: AxiomProfile, action: "install", bundle: Bundle, signal: AbortSignal): Promise<void>;
    observeCodexProfile(profile: AxiomProfile, signal: AbortSignal): Promise<{
      discovered: boolean; selected: boolean; contexts: string[]; skills: string[];
    }>;
  };
}
