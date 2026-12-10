export type RenderManagerSkill = (name: string, instruction: string, sessionId: string) => Promise<string | null>;
