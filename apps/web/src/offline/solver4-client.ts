import SolverWorker from './solver4.worker?worker&inline';
import { awaitingFirstPlacement } from '../../../../packages/contracts/src/game';
import { freezeSolver4Result } from './solver4-result';
import {
  pendingSolver4,
  awaitingCardReveal,
  deferredSolver4,
  type Solver4ReviewInput,
  type Solver4ReviewView,
} from '../../../../packages/contracts/src/solver4-review';
let worker: Worker | undefined,
  gameId = '',
  revision = -1;
let latest = freezeSolver4Result(pendingSolver4(-1));
export function closeSolver4() {
  worker?.terminate();
  worker = undefined;
  gameId = '';
  revision = -1;
  latest = freezeSolver4Result(pendingSolver4(-1));
}
export function localSolver4(id: string, input: Solver4ReviewInput) {
  if (gameId !== id) {
    closeSolver4();
    gameId = id;
  }
  if (awaitingFirstPlacement(input.current)) {
    revision = input.current.revision;
    if (latest.revision !== revision || latest.status !== 'waiting')
      latest = freezeSolver4Result(pendingSolver4(revision, 'waiting'));
    return latest;
  }
  if (['FS', 'BTX'].includes(input.opening.module) && awaitingCardReveal(input.current)) {
    // A busy worker cannot receive a pause message until its synchronous slice ends.
    // Terminate that slice; the next reveal supplies the complete history again.
    if (latest.status === 'running' || latest.status === 'partial') {
      worker?.terminate();
      worker = undefined;
    }
    revision = input.current.revision;
    latest = freezeSolver4Result(deferredSolver4(revision, latest));
    return latest;
  }
  if (!worker) {
    revision = -1;
    worker = new SolverWorker();
    const current = worker;
    worker.onmessage = ({ data }: MessageEvent<Solver4ReviewView>) => {
      if (worker === current && data.revision === revision) latest = freezeSolver4Result(data);
    };
    worker.onerror = () => {
      if (worker === current)
        latest = freezeSolver4Result({
          ...pendingSolver4(revision, 'error'), message: '求解进程已停止，请重新开局。',
        });
    };
  }
  if (input.current.revision !== revision) {
    revision = input.current.revision;
    latest = freezeSolver4Result(pendingSolver4(revision));
    worker.postMessage(input);
  }
  return latest;
}
