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
