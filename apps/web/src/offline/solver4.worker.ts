import type { Solver4ReviewInput } from '../../../../packages/contracts/src/solver4-review';
import { ReviewSolver4 } from '../../../server/src/solver4-runner';
const runner = new ReviewSolver4();
let timer: ReturnType<typeof setTimeout> | undefined;
let revision = -1;
function send(result: ReturnType<ReviewSolver4['update']>) {
  self.postMessage(result);
  if (result.status === 'partial') timer = setTimeout(work, 100);
}
function work() {
  try {
    send(runner.refine());
  } catch (error) {
    self.postMessage({
      revision,
      status: 'error',
      through: 0,
      candidates: {},
      message: String(error),
    });
  }
}
self.onmessage = ({ data }: MessageEvent<Solver4ReviewInput>) => {
  if (data.current.revision < revision) return;
  revision = data.current.revision;
  clearTimeout(timer);
  try {
    send(runner.update(data));
  } catch (error) {
    self.postMessage({
      revision,
      status: 'error',
      through: 0,
      candidates: {},
      message: String(error),
    });
  }
};
