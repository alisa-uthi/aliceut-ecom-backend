// Test support (`@lib/platform/testing`): recorded advisory-lock hashes of every job key. Never imported by production code.
export { JOB_LOCK_KEY_HASHES, OUTBOX_RELAY_LOCK_HASH } from './src/outbox/job-lock-keys.testing';
