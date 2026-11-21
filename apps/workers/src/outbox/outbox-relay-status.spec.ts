import { OutboxRelayStatus } from './outbox-relay-status';

const NOW = new Date('2026-09-02T14:30:00.000Z');

describe('OutboxRelayStatus', () => {
  it('should start stopped with no pass recorded', () => {
    expect(new OutboxRelayStatus().snapshot()).toEqual({
      running: false,
      lockHeld: false,
      lastPassAt: null,
      lastPassPublished: 0,
      consecutivePassFailures: 0,
      lastError: null,
    });
  });

  it('should report a completed pass and clear earlier failures', () => {
    const status = new OutboxRelayStatus();
    status.started();
    status.passFailed(new Error('db down'), NOW);

    status.passCompleted(true, 3, NOW);

    expect(status.snapshot()).toMatchObject({
      running: true,
      lockHeld: true,
      lastPassPublished: 3,
      lastPassAt: NOW.toISOString(),
      consecutivePassFailures: 0,
      lastError: null,
    });
  });

  it('should count consecutive failed passes and drop the lock flag', () => {
    const status = new OutboxRelayStatus();
    status.passCompleted(true, 1, NOW);

    status.passFailed(new Error('db down'), NOW);
    status.passFailed('boom', NOW);

    expect(status.snapshot()).toMatchObject({ lockHeld: false, consecutivePassFailures: 2, lastError: 'boom' });
  });

  it('should clear running and the lock flag on stop', () => {
    const status = new OutboxRelayStatus();
    status.started();
    status.passCompleted(true, 0, NOW);

    status.stopped();

    expect(status.snapshot()).toMatchObject({ running: false, lockHeld: false });
  });

  it('should hand out a copy, not its live state', () => {
    const status = new OutboxRelayStatus();
    const snapshot = status.snapshot();
    snapshot.running = true;

    expect(status.snapshot().running).toBe(false);
  });
});
