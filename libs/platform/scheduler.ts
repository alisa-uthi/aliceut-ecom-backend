// Scheduler entry point (`@lib/platform/scheduler`). Kept off the main barrel so apps that run no cron job
// (api) never load the job lock and registry. Mirrors `@lib/platform/relay`.
export { JobLock, JOB_LOCK_LOGGER } from './src/scheduler/job-lock';
export type { JobLockLogger, JobLockResult } from './src/scheduler/job-lock';
export { JobRegistry, JOB_REGISTRY_CLOCK } from './src/scheduler/job-registry';
export { assertDistinctJobLocks } from './src/scheduler/assert-distinct-job-locks';
