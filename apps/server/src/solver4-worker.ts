import type { Solver4ReviewInput } from '../../../packages/contracts/src/solver4-review.js';
import { ReviewSolver4 } from './solver4-runner.js';
const runner = new ReviewSolver4();
let timer: ReturnType<typeof setTimeout> | undefined;
let revision = -1;
function send(result: ReturnType<ReviewSolver4['update']>) {
  process.send?.(result);
  if (result.status === 'partial') timer = setTimeout(work, 100);
}
function work() {
  try {
    send(runner.refine());
  } catch (error) {
    process.send?.({
      revision,
      status: 'error',
      through: 0,
      candidates: {},
      message: String(error),
    });
  }
}
process.on('message', (input: Solver4ReviewInput) => {
  if (input.current.revision < revision) return;
  revision = input.current.revision;
  clearTimeout(timer);
  try {
    send(runner.update(input));
  } catch (error) {
    process.send?.({
      revision,
      status: 'error',
      through: 0,
      candidates: {},
      message: String(error),
    });
  }
});
