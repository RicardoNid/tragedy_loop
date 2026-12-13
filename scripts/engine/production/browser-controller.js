// Host lifecycle mirrors solver4-client.ts gates/revision deduplication. The
// deterministic per-input slices deliberately replace its 100ms wall timer.
globalThis.installSolver14Benchmark = workerSource => {
  globalThis.solver14Benchmark = (prepared, options = { work: 4096, slices: 1, joint: true }, limits = { stageMs: 60000, pathMs: 300000 }) => new Promise(resolve => {
    const events = [], started = performance.now();
    let progress = started, finished = false, worker, pending, latest = 'waiting', revision = -1, generation = 0;
    let dispatchedAt = 0, awaitingFirstStage = false;
    const retain = event => events.push({ ...event, receivedAtMs: performance.now() - started });
    const done = (status, error) => {
      if (finished) return; finished = true; clearInterval(timer); worker?.terminate();
      pending?.(); pending = undefined;
      resolve({ status, error, events, wallMs: performance.now() - started, options, limits, userAgent: navigator.userAgent,
        lifecycle: 'actual Worker.terminate/new Worker per generation; fixed slices, not the automatic 100ms timer' });
    };
    const timer = setInterval(() => {
      const now = performance.now();
      if (now - started > limits.pathMs) done('timeout', 'path limit');
      else if (now - progress > limits.stageMs) done('timeout', 'stage limit');
    }, 100);
    function createWorker() {
      generation++; revision = -1;
      const born = performance.now(), currentGeneration = generation;
      const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      const current = new Worker(url); URL.revokeObjectURL(url); worker = current;
      retain({ type: 'lifecycle', action: 'worker-created', generation });
      current.onmessage = ({ data }) => {
        if (worker !== current || finished) return;
        retain({ ...data, generation: data.generation ?? currentGeneration });
        if (data.type === 'worker-ready') retain({ type: 'transport', name: 'worker-startup', generation: currentGeneration, ms: performance.now() - born });
        if (data.type === 'stage' || data.type === 'measurement') progress = performance.now();
        if (data.type === 'stage' && awaitingFirstStage) {
          awaitingFirstStage = false;
          retain({ type: 'transport', name: 'dispatch-to-first-stage-including-queue', generation: currentGeneration, ms: performance.now() - dispatchedAt });
        }
        if (data.type === 'step-done') {
          latest = data.status;
          retain({ type: 'transport', name: 'command-roundtrip-including-evidence', frame: data.frame, generation: currentGeneration, ms: performance.now() - dispatchedAt });
          pending?.(); pending = undefined;
        }
        if (data.type === 'joint-done') { pending?.(); pending = undefined; }
        if (data.type === 'error') done('error', data.error);
      };
      current.onerror = event => done('error', event.message);
    }
    void (async () => {
      try {
        for (const [frame, item] of prepared.frames.entries()) {
          if (finished) return;
          const through = item.current.observations.length;
          const base = { type: 'dispatch', frame, command: item.command, choice: item.choice, through,
            engineRevision: item.engineRevision, publicRevision: item.current.revision, phase: item.current.phase };
          if (item.gate === 'first-placement') {
            revision = item.current.revision; latest = 'waiting'; retain({ ...base, action: 'gate-first-placement', generation }); continue;
          }
          if (item.gate === 'card-reveal') {
            const terminated = !!worker && (latest === 'running' || latest === 'partial');
            if (terminated) {
              worker.terminate(); worker = undefined;
              retain({ type: 'lifecycle', action: 'worker-terminated', frame, generation });
            }
            revision = item.current.revision; latest = 'awaiting-reveal';
            retain({ ...base, action: 'gate-card-reveal', terminated, generation }); continue;
          }
          let created = false;
          if (!worker) { createWorker(); created = true; }
          if (item.current.revision === revision) { retain({ ...base, action: 'skip-same-public-revision', generation }); continue; }
          revision = item.current.revision;
          retain({ ...base, action: 'deliver', created, generation, work: options.work, slices: options.slices });
          await new Promise(resolveStep => {
            pending = resolveStep; dispatchedAt = performance.now(); awaitingFirstStage = true;
            worker.postMessage({ type: 'step', opening: prepared.opening, truth: prepared.truth, options, item, frame, generation });
          });
        }
        if (finished) return;
        if (options.joint && worker) await new Promise(resolveJoint => { pending = resolveJoint; worker.postMessage({ type: 'joint' }); });
        if (finished) return;
        retain({ type: 'done', through: prepared.through, generation, elapsedMs: performance.now() - started,
          note: 'All fixed-budget inputs completed; native coverage may remain partial.' });
        done('complete');
      } catch (error) { done('error', String(error)); }
    })();
  });
};
