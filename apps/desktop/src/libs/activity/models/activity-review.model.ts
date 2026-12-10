import type { ActivityCard } from "../../../app/native/desktop-bridge.service";

export type ActivityReview = ActivityCard & {
  phase: Extract<ActivityCard["phase"], { state: "attention" }>;
};
