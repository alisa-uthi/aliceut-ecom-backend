/* eslint-disable no-console, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- fixture: the bundle prints its own decorator metadata for build-entry.spec.ts */
// Fixture for build-entry.spec.ts: a decorated class with an interface-typed and a class-typed constructor param.
export interface Port {
  run(): void;
}

export class Dep {}

function Marker(): ClassDecorator {
  return () => undefined;
}

@Marker()
export class Consumer {
  constructor(
    readonly port: Port,
    readonly dep: Dep,
  ) {}
}

// Printed by the bundle so the spec can read the emitted metadata back.
console.log(JSON.stringify((Reflect as any).getMetadata('design:paramtypes', Consumer).map((t: { name: string }) => t.name)));
