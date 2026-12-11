import { Semaphore, SemaphoreQueueFullError } from './semaphore';

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('Semaphore', () => {
  it('should run at most `permits` tasks at once and start the next as one finishes, in order', async () => {
    const sem = new Semaphore(2, 10);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    const runs = gates.map((g, i) => sem.run(async () => { started.push(i); await g.promise; }));

    await tick();
    expect(started).toEqual([0, 1]);
    expect(sem.running).toBe(2);
    expect(sem.queued).toBe(2);
    gates[0]!.resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates[1]!.resolve(); gates[2]!.resolve(); gates[3]!.resolve();
    await Promise.all(runs);
    expect(started).toEqual([0, 1, 2, 3]);
    expect(sem.running).toBe(0);
    expect(sem.queued).toBe(0);
  });

  it('should reject without running the task when the queue is full', async () => {
    const sem = new Semaphore(1, 1);
    const gate = deferred();
    const first = sem.run(() => gate.promise);
    const second = sem.run(() => Promise.resolve());
    const task = jest.fn();

    await expect(sem.run(task)).rejects.toBeInstanceOf(SemaphoreQueueFullError);
    expect(task).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([first, second]);
  });

  it('should release the permit when a task throws', async () => {
    const sem = new Semaphore(1, 0);

    await expect(sem.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(sem.run(() => Promise.resolve(7))).resolves.toBe(7);
  });

  it('should refuse nonsensical sizes', () => {
    expect(() => new Semaphore(0, 1)).toThrow();
    expect(() => new Semaphore(1, -1)).toThrow();
  });
});
