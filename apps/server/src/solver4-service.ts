import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { awaitingFirstPlacement } from '../../../packages/contracts/src/game.js';
import {
  pendingSolver4,
  awaitingCardReveal,
  deferredSolver4,
  type Solver4ReviewInput,
  type Solver4ReviewView,
} from '../../../packages/contracts/src/solver4-review.js';

export function solver4Service() {
  let worker: ChildProcess | undefined,
    gameId = '',
    revision = -1;
  let latest = pendingSolver4(-1);
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    worker?.kill();
    worker = undefined;
    gameId = '';
    clearTimeout(expiry);
  };
  return {
    close,
    get(id: string, input: Solver4ReviewInput): Solver4ReviewView {
      if (gameId !== id) {
        close();
        gameId = id;
        revision = -1;
        latest = pendingSolver4(-1);
      }
      clearTimeout(expiry);
      expiry = setTimeout(close, 30000);
      expiry.unref();
      if (awaitingFirstPlacement(input.current)) {
        revision = input.current.revision;
        if (latest.revision !== revision || latest.status !== 'waiting')
          latest = pendingSolver4(revision, 'waiting');
        return latest;
      }
      if (['FS', 'BTX'].includes(input.opening.module) && awaitingCardReveal(input.current)) {
        if (latest.status === 'running' || latest.status === 'partial') {
          const current = worker;
          worker = undefined;
          current?.kill();
        }
        revision = input.current.revision;
        return (latest = deferredSolver4(revision, latest));
      }
      if (!worker) {
        revision = -1;
        worker = spawn(
          process.execPath,
          ['--import', 'tsx', fileURLToPath(new URL('./solver4-worker.ts', import.meta.url))],
          { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
        );
        const current = worker;
        worker.on('message', (result: Solver4ReviewView) => {
          if (worker === current && result.revision === revision) latest = result;
        });
        const failed = () => {
          if (worker === current)
            latest = {
              ...pendingSolver4(revision, 'error'),
              message: '求解进程已停止，请重新开局。',
            };
        };
        worker.on('error', failed);
        worker.on('exit', failed);
      }
      if (input.current.revision !== revision) {
        revision = input.current.revision;
        latest = pendingSolver4(revision);
        worker.send(input);
      }
      return latest;
    },
  };
}
