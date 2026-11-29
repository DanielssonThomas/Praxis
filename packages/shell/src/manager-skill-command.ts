const slashSkill = /^\s*\/([\p{L}\p{N}_-]{1,256})(?:\s+([\s\S]*))?$/u;
const commandLine = "Praxis slash command: ";
const nativeHeader = '[IMPORTANT: The user has invoked the ';

export type RenderManagerSkill = (name: string, instruction: string, sessionId: string) => Promise<string | null>;

export function parseManagerSkill(prompt: string) {
  const match = slashSkill.exec(prompt);
  return match && { name: match[1], instruction: match[2] ?? "" };
}

export function recordManagerSkillCommand(rendered: string, prompt: string): string {
  const newline = rendered.indexOf("\n");
  if (newline < 0 || !rendered.startsWith(nativeHeader)) throw new Error("Invalid Hermes skill invocation.");
  return rendered.slice(0, newline) + "\n" + commandLine + JSON.stringify(prompt) + rendered.slice(newline);
}

export function presentManagerPrompt(content: string): string {
  if (!content.startsWith(nativeHeader)) return content;
  const line = content.split("\n", 2)[1];
  if (!line?.startsWith(commandLine)) return content;
  try {
    const original: unknown = JSON.parse(line.slice(commandLine.length));
    if (typeof original === "string" && parseManagerSkill(original)) return original;
  } catch { /* A historical message can contain free-form text. */ }
  return content;
}
