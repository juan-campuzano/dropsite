/**
 * Default limits (spec/milestone-1/limits-and-errors.md and
 * spec/milestone-2/limits-and-errors.md). Operators override them with the
 * DROPSITE_* settings listed there.
 */
export interface Limits {
  maxSitesPerUser: number;
  maxFilesPerDeploy: number;
  maxFileBytes: number;
  maxDeployBytes: number;
  maxRequestBodyBytes: number;
  maxPathBytes: number;
  maxPathSegmentBytes: number;
  deployTtlSeconds: number;
  nameCooldownDays: number;
  claimsPerHour: number;
  deploysPerHour: number;
  requestsPerMinute: number;

  // Milestone 2 (spec/milestone-2/limits-and-errors.md).
  maxDocumentsPerSite: number;
  maxDocumentBytes: number;
  maxDocumentDepth: number;
  maxCollectionsPerSite: number;
  maxUploadBytes: number;
  maxSiteUploadBytes: number;
  maxFilesPerSite: number;
  pendingFileTtlSeconds: number;
  maxInvitesPerSite: number;
  maxAccountTokensPerUser: number;
  cliTokenIdleDays: number;
  siteTokenSeconds: number;
  siteSessionDays: number;
  edgeSessionSeconds: number;
  authorizationCodeSeconds: number;
  deviceCodeSeconds: number;
  writesPerMinute: number;
  anonymousReadsPerMinute: number;
  deviceStartsPerHour: number;

  // Milestone 4 (spec/milestone-4/limits-and-errors.md).
  aiTokensPerUserPerDay: number;
  aiTokensPerDay: number;
  aiCallsPerMinute: number;
  publishesPerMinute: number;
}

const MiB = 1024 * 1024;

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxSitesPerUser: 20,
  maxFilesPerDeploy: 2000,
  maxFileBytes: 10 * MiB,
  maxDeployBytes: 50 * MiB,
  maxRequestBodyBytes: 4 * MiB,
  maxPathBytes: 1024,
  maxPathSegmentBytes: 255,
  deployTtlSeconds: 60 * 60,
  nameCooldownDays: 30,
  claimsPerHour: 20,
  deploysPerHour: 60,
  requestsPerMinute: 600,

  maxDocumentsPerSite: 10_000,
  maxDocumentBytes: 256 * 1024,
  maxDocumentDepth: 32,
  maxCollectionsPerSite: 100,
  maxUploadBytes: 10 * MiB,
  maxSiteUploadBytes: 200 * MiB,
  maxFilesPerSite: 5000,
  pendingFileTtlSeconds: 60 * 60,
  maxInvitesPerSite: 100,
  maxAccountTokensPerUser: 50,
  cliTokenIdleDays: 90,
  siteTokenSeconds: 15 * 60,
  siteSessionDays: 7,
  edgeSessionSeconds: 60 * 60,
  authorizationCodeSeconds: 60,
  deviceCodeSeconds: 10 * 60,
  writesPerMinute: 60,
  anonymousReadsPerMinute: 300,
  deviceStartsPerHour: 10,

  aiTokensPerUserPerDay: 50_000,
  aiTokensPerDay: 500_000,
  aiCallsPerMinute: 10,
  publishesPerMinute: 300,
});
