/**
 * Default limits for milestone 1 (spec/milestone-1/limits-and-errors.md).
 * Operators override them with the DROPSITE_* settings listed there.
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
});
