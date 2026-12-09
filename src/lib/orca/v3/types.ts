/** Orca v3 纯领域类型。 */

export type SetupFacts = {
  ref: string;
  installationId: string;
  displayName: string;
  kind: "git" | "folder";
  orcaProjectId?: string | null;
  remotes: { name: string; url: string }[];
  upstreamUrl?: string | null;
  rootCommits: string[];
  recentCommitShas: string[];
  lastActivityAt?: number | null;
};

export type ProjectMergeOverride = {
  kind: "MERGE" | "SPLIT" | "RENAME";
  setupRefA: string;
  setupRefB?: string | null;
  customName?: string | null;
  createdAt: number;
};

export type SuggestionState = {
  pairKey: string;
  status: "PENDING" | "ACCEPTED" | "IGNORED";
};

export type ReconciledProjectGroup = {
  key: string;
  kind: "git" | "local_git" | "folder";
  setupRefs: string[];
  displayName: string;
  customName: string | null;
  aliases: string[];
  remoteKeys: string[];
  primaryRemoteKey: string | null;
  installationIds: string[];
  crossMachine: boolean;
};

export type ProjectMergeSuggestion = {
  pairKey: string;
  setupRefA: string;
  setupRefB: string;
  rule: "B_NO_LINEAGE" | "C_REMOTE_OVERLAP" | "LOCAL_GIT_ROOT";
  reason: string;
};

export type ReconcileResult = {
  groups: ReconciledProjectGroup[];
  suggestions: ProjectMergeSuggestion[];
  stalePairKeys: string[];
};

export type { OrcaAttentionItemDTO, OrcaOverviewCountsDTO } from "./overview";
export type { DispatchHostOptionDTO, ResolvedDispatchHost } from "./dispatch-host";
export type { HostSelectionCandidate, HostSelectionEvaluated, HostSelectionResult, HostSelectReasonCode, HostNotReadyReason } from "./host-select";
