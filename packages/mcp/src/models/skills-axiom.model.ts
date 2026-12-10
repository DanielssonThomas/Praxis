export interface PolicySource {
  path: string;
  text: string;
}

export interface PolicyModule {
  resolvePolicy(catalog: {
    core: PolicySource & { version: string };
    profiles: [];
    checks: Record<string, never>;
    skills: PolicySource[];
    evaluations: PolicySource[];
  }, profiles: []): { policy?: unknown; diagnostics: readonly unknown[] };
}
