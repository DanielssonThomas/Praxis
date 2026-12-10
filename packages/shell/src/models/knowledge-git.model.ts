import type { readGitLayout } from "../git-layout.js";

export type GitLayout = Awaited<ReturnType<typeof readGitLayout>>;

export type GitSource = { path: string; blob: string };

export type KnowledgeCheckoutIdentity = { path: string; roots: string[]; repositoryAnchor: string | null;
  checkoutAnchor: string | null; checkoutRootAnchor: string };
