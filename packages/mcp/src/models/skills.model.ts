import type { SkillEvaluation, SkillSelection } from "../skills.js";

export interface PublishedSkill extends SkillSelection {
  markdown: string;
  digest: string;
}

export type Validator = (skill: PublishedSkill, evaluation: SkillEvaluation) => void | Promise<void>;

export type Write = "inserted" | "duplicate";
