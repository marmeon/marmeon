// Type guarantees of Container.unbind() — checked by `tsc` (pnpm build / typecheck), never run.
import { Container, token } from './index.ts';

class Gateway {}
const Clock = token<{ now(): string }>('Clock');

export function containerTypes(): void {
  const container = new Container();

  // A token and a class are keys.
  container.unbind(Clock).unbind(Gateway);
  // @ts-expect-error a key is a class or a token, not its name
  container.unbind('Clock');
}
