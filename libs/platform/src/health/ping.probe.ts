import type { DependencyProbe, PingPort, ProbeOutcome } from './health.types';

/** Adapts a PingPort to a DependencyProbe: the ping resolving is `up`, any rejection is `down`. */
export class PingProbe implements DependencyProbe {
  constructor(
    readonly name: string,
    readonly fatal: boolean,
    private readonly port: PingPort,
  ) {}

  async check(signal: AbortSignal): Promise<ProbeOutcome | undefined> {
    await this.port.ping(signal);
    return undefined;
  }

  async close(): Promise<void> {
    await this.port.close?.();
  }
}
