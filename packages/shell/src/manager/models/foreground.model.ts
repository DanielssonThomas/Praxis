export type ReadManagerContext = (sessionId: string) => Promise<unknown>;

export type ManagedManagerActivation = {
  binding: string;
  apiKey(): string;
  eligible(): Promise<boolean>;
  activate(request: { key: string; generation: string; scope: string }, verify: () => void): Promise<unknown>;
};
