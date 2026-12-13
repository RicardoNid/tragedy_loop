import type { Solver4ReviewView } from '../../../../packages/contracts/src/solver4-review';

/** Worker messages already own their data. Freeze once on receipt so polling
 * can share a stable snapshot without copying or exposing mutable history. */
export function freezeSolver4Result(result: Solver4ReviewView): Solver4ReviewView {
  function freeze(value: unknown): void {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  freeze(result);
  return result;
}
