import { jiraFieldIdSchema, jiraFieldSchema, jiraIssueSnapshotSchema, jiraNamedIdSchema, jiraRequirementCountLimit, jiraRequirementTextLimit } from "@praxis/contracts";
import type { JiraIssueSnapshot, JiraMetadata } from "@praxis/contracts";
import type { z } from "zod";

type Json = z.infer<ReturnType<typeof z.json>>;
const issueValueLimit = 72 * 1024;
const fieldCountLimit = 180;

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function label(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= 200 && /^[^\p{Cc}\p{Cf}]+$/u.test(value)
    ? value.trim() : null;
}

export function namedId(value: unknown): z.infer<typeof jiraNamedIdSchema> | undefined {
  const entry = object(value);
  const parsed = jiraNamedIdSchema.safeParse({ id: entry.id, name: label(entry.name) });
  return parsed.success ? parsed.data : undefined;
}

export function fieldSchema(value: unknown): JiraMetadata["fields"][number]["schema"] {
  const raw = object(value);
  const props = Object.fromEntries(["type", "items", "system", "custom"].flatMap((key) => {
    const name = label(raw[key]);
    return name ? [[key, name]] : [];
  }));
  const parsed = jiraFieldSchema.safeParse({
    ...props, ...(Number.isSafeInteger(raw.customId) && Number(raw.customId) > 0 ? { customId: String(raw.customId) } : {}),
  });
  return parsed.success && Object.keys(parsed.data).length ? parsed.data : null;
}

export function metadataField(id: unknown, value: unknown): JiraMetadata["fields"][number] | undefined {
  const key = jiraFieldIdSchema.safeParse(id);
  if (!key.success) return;
  const metadata = object(value);
  return {
    id: key.data, name: label(metadata.name), schema: fieldSchema(metadata.schema),
    required: typeof metadata.required === "boolean" ? metadata.required : null,
  };
}

function fitsTree(value: unknown): boolean {
  const pending = [{ value, depth: 1 }];
  let seen = 0;
  while (pending.length) {
    const entry = pending.pop()!;
    if (entry.depth > 40 || ++seen > 10_000) return false;
    if (entry.value && typeof entry.value === "object") {
      for (const child of Object.values(entry.value)) pending.push({ value: child, depth: entry.depth + 1 });
    }
  }
  return true;
}

function nonempty(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return Boolean(value.trim());
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function textIn(node: unknown): string {
  const { text, type, content } = object(node);
  if (typeof text === "string") return text;
  if (type === "hardBreak") return "\n";
  return Array.isArray(content) ? content.map(textIn).join(type === "paragraph" || type === "heading" ? "" : " ") : "";
}

type Claim = { kind: "explicit" | "inferred"; text: string };
const criterionHeading = /^(acceptance criteria|requirements?)\s*:?$/iu;
const imperative = /^(?:[-*]\s*)?(?:the .+? )?(?:must|shall)\b/iu;

function markdownRequirements(text: string): Claim[] {
  const result: Claim[] = [];
  let explicitLevel: number | undefined;
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence || /^\s*(?:>|<)/u.test(line)) continue;
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (criterionHeading.test(heading[2])) explicitLevel = level;
      else if (explicitLevel !== undefined && level <= explicitLevel) explicitLevel = undefined;
      continue;
    }
    const content = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[xX ]\]\s+)?/u, "");
    if (content && (explicitLevel !== undefined || imperative.test(content))) {
      result.push({ kind: explicitLevel === undefined ? "inferred" : "explicit", text: content });
    }
  }
  return result;
}

function requirementsIn(value: Json, markdown: boolean): Claim[] {
  const adf = object(value);
  if (typeof value === "string") {
    const explicit = /^\s*(?:#{1,6}\s+)?(?:acceptance criteria|requirements?)\s*:\s*(\S[\s\S]*)$/iu.exec(value)?.[1];
    if (explicit && (!markdown || !/[\r\n]/u.test(value))) return [{ kind: "explicit", text: explicit.trim() }];
    if (markdown) return markdownRequirements(value);
    return imperative.test(value) ? [{ kind: "inferred", text: value.trim() }] : [];
  }
  if (adf.type !== "doc" || !Array.isArray(adf.content)) return [];
  let explicitLevel: number | undefined;
  const result: { kind: "explicit" | "inferred"; text: string }[] = [];
  for (const block of adf.content) {
    const node = object(block);
    const text = textIn(node).trim();
    if (node.type === "heading") {
      const level = Number(object(node.attrs).level) || 1;
      if (criterionHeading.test(text)) explicitLevel = level;
      else if (explicitLevel === undefined || level <= explicitLevel) explicitLevel = undefined;
      continue;
    }
    if (!text || node.type === "codeBlock") continue;
    if (explicitLevel !== undefined || imperative.test(text)) {
      result.push({ kind: explicitLevel === undefined ? "inferred" : "explicit", text });
    }
  }
  return result;
}

function findQuestions(fields: JiraIssueSnapshot["fields"], requirements: JiraIssueSnapshot["requirements"]): JiraIssueSnapshot["questions"] {
  const questions: JiraIssueSnapshot["questions"] = [];
  const explicitlyInterpreted = new Set(requirements.filter(({ kind }) => kind === "explicit").map(({ fieldId }) => fieldId));
  for (const field of fields) {
    if (field.name && /acceptance criteria|requirements?/iu.test(field.name) && !explicitlyInterpreted.has(field.id)) {
      questions.push({
        kind: "ambiguous_field", fields: [field.id],
        text: `Does ${field.name} (${field.id}) contain requirements for this work item, and how should its value be used?`,
      });
    }
  }

  // Compare only the same textual predicate with an explicit negation.
  const asserted = new Map<string, { positive?: string; negative?: string }>();
  for (const requirement of requirements) {
    const phrase = requirement.text.trim().toLowerCase().replace(/\s+/gu, " ").replace(/[.!?]+$/u, "");
    const negative = /^(?:do|must|shall) not (.+)$/u.exec(phrase)?.[1];
    const predicate = negative ?? phrase.replace(/^(?:must|shall) /u, "");
    const current = asserted.get(predicate) ?? {};
    if (negative) current.negative ??= requirement.fieldId;
    else current.positive ??= requirement.fieldId;
    asserted.set(predicate, current);
  }
  for (const { positive, negative } of asserted.values()) {
    if (positive && negative) {
      questions.push({
        kind: "conflict", fields: [positive, negative],
        text: `Which instruction should apply? ${positive} and ${negative} give opposite directions for the same requirement.`,
      });
    }
  }
  return questions.slice(0, 40);
}

export function observeIssue(raw: unknown, url: string, markdown = false): JiraIssueSnapshot {
  const issue = object(raw);
  const values = object(issue.fields);
  const names = object(issue.names);
  const schemas = object(issue.schema);
  const fieldIds = new Set(["summary", "description", "environment", ...Object.keys(values), ...Object.keys(schemas)]);
  const fields: JiraIssueSnapshot["fields"] = [];
  let budget = issueValueLimit;
  let fieldsOmitted = false;
  for (const id of fieldIds) {
    if (!(/^(summary|description|environment|customfield_[1-9]\d*)$/u.test(id)) || !jiraFieldIdSchema.safeParse(id).success) continue;
    const content = values[id];
    const schema = fieldSchema(schemas[id]);
    if (!nonempty(content) && !schema) continue;
    if (fields.length === fieldCountLimit) { fieldsOmitted = true; break; }
    const depthOK = fitsTree(content);
    const bytes = depthOK ? Buffer.byteLength(JSON.stringify(content ?? null)) : Infinity;
    const truncated = bytes > budget;
    if (!truncated) budget -= bytes;
    fields.push({
      id, name: label(names[id]), schema, truncated,
      value: truncated ? null : (content as Json | undefined) ?? null,
    });
  }
  const richText = new Set(markdown ? fields.filter(({ value }) => typeof value === "string" && /^\s*<\w+[\s>]/u.test(value)).map(({ id }) => id) : []);
  const observed = fields.flatMap(({ id, value, truncated }) => truncated || richText.has(id)
    ? [] : requirementsIn(value, markdown).map((claim) => ({ fieldId: id, ...claim })));
  const requirementsOmitted = richText.size > 0 || observed.length > jiraRequirementCountLimit
    || observed.some(({ text }) => text.length > jiraRequirementTextLimit);
  const requirements = observed.slice(0, jiraRequirementCountLimit).map(({ text, ...claim }) => ({
    ...claim, text: text.slice(0, jiraRequirementTextLimit),
  }));
  const project = object(values.project);
  return jiraIssueSnapshotSchema.parse({
    id: issue.id, key: issue.key, url, observedAt: new Date().toISOString(),
    project: { ...namedId(project), key: label(project.key) }, issueType: namedId(values.issuetype), status: namedId(values.status),
    fields, fieldsOmitted, requirements, requirementsOmitted, questions: findQuestions(fields, requirements),
  });
}
