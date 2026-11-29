import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knowledgeRecordSchema, knowledgeRepositoryId } from "./project-knowledge.js";
import type { KnowledgeRecord } from "./project-knowledge.js";

const byteLimit = 768_000;

function info(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

function knowledgePath(root: string, repositoryId: string) {
  const directory = join(root, ".praxis-knowledge");
  return { directory, path: join(directory, knowledgeRepositoryId.parse(repositoryId) + ".json") };
}

export function readKnowledgeRecord(root: string, repositoryId: string): KnowledgeRecord | undefined {
  const { directory, path } = knowledgePath(root, repositoryId);
  const parent = info(directory);
  if (!parent) return;
  if (!parent.isDirectory()) throw new Error("The project knowledge folder is unavailable.");
  const expected = info(path);
  if (!expected) return;
  if (!expected.isFile() || expected.size > byteLimit) throw new Error("The project knowledge record is unavailable.");
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size > byteLimit) {
      throw new Error("The project knowledge record changed during inspection.");
    }
    const bytes = readFileSync(descriptor);
    if (bytes.length > byteLimit) throw new Error("The project knowledge record exceeds its size limit.");
    return knowledgeRecordSchema.parse(JSON.parse(bytes.toString("utf8")));
  } finally { closeSync(descriptor); }
}

export function saveKnowledgeRecord(root: string, record: KnowledgeRecord): void {
  const data = JSON.stringify(knowledgeRecordSchema.parse(record)) + "\n";
  if (Buffer.byteLength(data) > byteLimit) throw new Error("The project knowledge record exceeds its size limit.");
  const { directory, path } = knowledgePath(root, record.current.repositoryId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!info(directory)?.isDirectory()) throw new Error("The project knowledge folder is unavailable.");
  const temporary = join(directory, `.praxis-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, data, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    if (info(temporary)) unlinkSync(temporary);
  }
}
