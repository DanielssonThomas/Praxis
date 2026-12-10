import type { GitIssue } from "./git-layout.model.js";

export type DiscoveryCandidate = {
  key: string; group: string; label: string; path: string; linked: boolean; parent: string | null;
  repositoryAnchor: string | null; checkoutAnchor: string | null; remoteKey: string | null; remoteLabel: string | null;
  checkoutRootAnchor: string;
};

export type Issue = { path: string; reason: GitIssue | "limit" | "generated" | "managed" | "unsupported_path" };
