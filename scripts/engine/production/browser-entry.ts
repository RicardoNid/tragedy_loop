import { createWorkerSession } from './driver.js';
let session: ReturnType<typeof createWorkerSession> | undefined;
self.onmessage = ({ data }) => {
  try {
    if (data.type === 'step') {
      session ??= createWorkerSession(data.opening, data.truth, data.options, event => self.postMessage(event));
      const status = session.step(data.item, data.frame, data.generation);
      self.postMessage({ type: 'step-done', frame: data.frame, status });
    } else if (data.type === 'joint') {
      session?.joint(); self.postMessage({ type: 'joint-done' });
    } else throw Error('Unknown benchmark worker request');
  }
  catch (error) { self.postMessage({ type: 'error', error: String(error) }); }
};
self.postMessage({ type: 'worker-ready' });
