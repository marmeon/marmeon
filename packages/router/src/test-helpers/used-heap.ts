import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** The heap in use once the garbage is gone. */
export function usedHeap(): number {
  gc();

  return getHeapStatistics().used_heap_size;
}
