import { JOB_LOCK_KEY_HASHES, OUTBOX_RELAY_LOCK_HASH } from './job-lock-keys.testing';
import { OUTBOX_RELAY_LOCK_KEY } from './outbox-relay.typeorm-store';

describe('the outbox relay advisory lock key (C11)', () => {
  it('should be the key whose hashtext was recorded', () => {
    expect(OUTBOX_RELAY_LOCK_KEY).toBe('outbox-relay');
  });

  it('should not share a hashtext value with any workers job key in cleanup-jobs.md', () => {
    for (const [job, hash] of Object.entries(JOB_LOCK_KEY_HASHES)) {
      expect({ job, collides: hash === OUTBOX_RELAY_LOCK_HASH }).toEqual({ job, collides: false });
    }
  });

  it('should leave the job keys themselves collision-free, which the future scheduler will assert at boot', () => {
    const values = Object.values(JOB_LOCK_KEY_HASHES);

    expect(new Set(values).size).toBe(values.length);
  });

  it('should not reuse a job name as its own key', () => {
    expect(Object.keys(JOB_LOCK_KEY_HASHES)).not.toContain(OUTBOX_RELAY_LOCK_KEY);
  });
});
