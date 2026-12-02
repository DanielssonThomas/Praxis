export interface DraftContext { workspace: string; project?: string; base?: string; conventions: string[] }

export function ticketIntent(prompt: string): string | undefined {
  const text = prompt.trim();
  const slash = /^\/ticket(?:\s+([\s\S]+))?$/i.exec(text);
  if (slash) return slash[1] ?? '';
  const request = /^(?:please\s+)?(?:create|draft|write|file|make|open)\s+(?:a\s+|an? new\s+)?(?:ticket|issue)\b[:\s-]*(?:(?:for|to)\s+)?([\s\S]*)$/i.exec(text);
  if (/^\s*(?:please\s+)?open\s+(?:the\s+)?(?:ticket|issue)\s+(?:[a-z][a-z0-9]+-\d+|#\d+|t_[0-9a-f]+)/i.test(text)) return undefined;
  if (request) return request[1];
  if (/\b(?:[a-z][a-z0-9]+-\d+|task_[\w.-]+|session_[\w.-]+|t_[0-9a-f]{8,})\b/i.test(text) || /\b(?:current|existing|ongoing|this|that)\s+(?:work|worker|run|ticket|task|session|issue)\b/i.test(text) || /\b(?:retry|resume|delegate|dispatch|inspect)\b/i.test(text)) return undefined;
  if (/^(?:please\s+)?(?:add|fix|implement|update|remove|rename|change|support|improve)\s+\S/i.test(text)) return prompt;
  return undefined;
}

export function previewTicket(text: string, context: DraftContext) {
  const field = (name: string) => new RegExp('^' + name + ':[ \\t]*(.+)$', 'im').exec(text)?.[1]?.trim();
  const title = (field('Outcome') ?? text.trim().split(/\r?\n/,1)[0]).slice(0,200);
  const fields = [
    ['Outcome', field('Outcome') ?? title], ['Workspace', context.workspace], ['Project', context.project ?? 'Not selected'],
    ['Base', field('Base') ?? context.base ?? 'Not observed'], ['Branch', field('Branch') ?? 'Not observed'],
    ['Conventions', context.conventions.join('; ') || 'No current project conventions observed'],
    ['Acceptance evidence', field('(?:Acceptance evidence|Evidence)') ?? 'Inferred: demonstrate the requested outcome before and after the change'],
    ['Owned paths', field('(?:Owned paths|Paths)') ?? 'Not specified; no path ownership inferred'],
    ['Dependencies', field('Dependencies') ?? 'Not specified'], ['Priority', field('Priority') ?? 'Not set'],
    ['Risk', field('Risk') ?? 'Not assessed'],
    ['Estimate basis', field('(?:Estimate basis|Baseline|Estimate)') ? `Provisional, supplied by requester: ${field('(?:Estimate basis|Baseline|Estimate)')}` : 'No card history or supplied comparable baseline for this draft. Duration and usage not estimated.'],
    ['Missing forecast inputs', 'No canonical card history; executor, model, comparable measurements and applicable pricing are unverified.'],
    ['Pricing', 'Unknown rate; no marginal price calculated.'], ['Schedule eligibility', 'Held, not approved for dispatch.'],
  ];
  return {title, requirements: text + '\n\n' + fields.map(([key,value]) => `${key}: ${value}`).join('\n')};
}
