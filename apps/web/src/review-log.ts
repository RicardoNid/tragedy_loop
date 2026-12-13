import type { KnowledgeView } from '../../../packages/contracts/src/knowledge';
import type { ReviewEngineTrace, ReviewSolverInputs } from '../../../packages/contracts/src/review';
import type { Solver4ReviewView } from '../../../packages/contracts/src/solver4-review';
import { saveRunJson } from './review-json';

type SolverResults = { solver1?: KnowledgeView; solver4?: Omit<Solver4ReviewView, 'relation'> };
const solverResults = new Map<string, Record<number, SolverResults>>();
const uiState = new Map<string, Record<string, unknown>>();
export function getReviewSolverResults(gameId: string) {
  return structuredClone(solverResults.get(gameId) ?? {});
}

interface Entry {
  id: string;
  updated: number;
  started?: number;
  engine?: ReviewEngineTrace;
  solverInputs?: ReviewSolverInputs;
  solverResults?: Record<number, SolverResults>;
  checkpoints: {
    command: number;
    revision: number;
    auditThrough: number;
    observationThrough: number;
  }[];
  calculations: NonNullable<KnowledgeView['calculationTrace']>;
  passes: Record<number, KnowledgeView>;
  ui?: Record<string, unknown>;
}
interface RunCall {
  id: string;
  gameId: string;
  sequence: number;
  started: number;
  finished: number;
  status?: 'pending' | 'completed' | 'error';
  sessionId?: string;
  context?: { page: string; userAgent: string; build: string };
  method: string;
  input: unknown[];
  solverInput?: ReviewSolverInputs['solver1'] | ReviewSolverInputs['solver4'];
  solverInputMode?: 'full-history-replay';
  inputError?: string;
  inputMatchesOutput?: boolean;
  output?: unknown;
  error?: string;
  engine?: ReviewEngineTrace;
  solverInputs?: ReviewSolverInputs;
  solverResults?: Record<number, SolverResults>;
  ui?: Record<string, unknown>;
}
type Transport = {
  engineTrace(id: string): Promise<ReviewEngineTrace>;
  solverInputs(id: string): Promise<ReviewSolverInputs>;
};
let database: Promise<IDBDatabase> | undefined;
let sequence = 0;
let tail = Promise.resolve();
const sessionId = crypto.randomUUID();
const context = {
  page: location.href,
  userAgent: navigator.userAgent,
  build: import.meta.env.VITE_REVIEW_BUILD ?? 'development',
};
export interface SaveStatus {
  saving: boolean;
  savedAt: number;
  error: string;
  captureError: string;
}
let saveStatus: SaveStatus = { saving: false, savedAt: 0, error: '', captureError: '' };
export const getSaveStatus = () => saveStatus;
const entries = new Map<string, Entry>();
const dirty = new Set<string>();
const pending = new Map<string, RunCall>();
const sessionCalls = new Map<string, RunCall[]>();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work);
  tail = next.then(
    () => {},
    () => {},
  );
  return next;
}
function open() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open('tragedy-review-log', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('games'))
        db.createObjectStore('games', { keyPath: 'id' }).createIndex('updated', 'updated');
      if (!db.objectStoreNames.contains('calls'))
        db.createObjectStore('calls', { keyPath: 'id' }).createIndex('gameId', 'gameId');
    };
    request.onsuccess = () => {
      if (blocked) {
        request.result.close();
        return;
      }
      request.result.onversionchange = () => {
        request.result.close();
        database = undefined;
      };
      resolve(request.result);
    };
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
    request.onblocked = () => {
      blocked = true;
      database = undefined;
      reject(Error('请关闭旧版测试页后重试保存。'));
    };
  }).catch((error) => {
    database = undefined;
    throw error;
  }));
}
function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function entryFor(id: string) {
  let entry = entries.get(id);
  if (!entry) {
    const db = await open();
    entry = await read<Entry | undefined>(db.transaction('games').objectStore('games').get(id));
    entry ??= { id, updated: 0, checkpoints: [], calculations: [], passes: {} };
    entries.set(id, entry);
  }
  return entry;
}
function updateEntry(entry: Entry, call: RunCall) {
  if (call.ui) entry.ui = call.ui;
  if (call.solverInputs) entry.solverInputs = call.solverInputs;
  if (call.solverResults) entry.solverResults = call.solverResults;
  entry.started = Math.min(entry.started ?? call.started, call.started);
  entry.updated = Math.max(entry.updated, call.finished || call.started);
  if (call.method.startsWith('ui:'))
    entry.ui = { ...entry.ui, [call.method.slice(3)]: call.input[0] };
  if (call.engine) {
    entry.engine = call.engine;
    if (entry.checkpoints.at(-1)?.command !== call.engine.choices.length)
      entry.checkpoints.push({
        command: call.engine.choices.length,
        revision: call.engine.revision,
        auditThrough: call.engine.audit.length,
        observationThrough: call.engine.observations.length,
      });
  }
  if ((call.method === 'knowledge' || call.method === 'verifyKnowledge') && call.output) {
    const result = call.output as KnowledgeView;
    entry.passes[result.revision] = result;
    if (result.calculationTrace) entry.calculations = result.calculationTrace;
  }
}
async function flush() {
  // Retain failed writes in memory and retry them with the next successful transaction.
  for (const call of pending.values()) {
    const entry = await entryFor(call.gameId);
    updateEntry(entry, call);
    dirty.add(entry.id);
  }
  if (!dirty.size && !pending.size) return;
  const db = await open();
  const tx = db.transaction(['games', 'calls'], 'readwrite');
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? Error('运行记录事务中止。'));
    tx.onerror = () => reject(tx.error ?? Error('运行记录写入失败。'));
    try {
      for (const id of dirty) tx.objectStore('games').put(entries.get(id)!);
      for (const call of pending.values()) tx.objectStore('calls').put(call);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
  dirty.clear();
  pending.clear();
  notify({ saving: false, savedAt: Date.now(), error: '' });
}
function notify(update: Partial<SaveStatus>) {
  saveStatus = { ...saveStatus, ...update };
  window.dispatchEvent(new CustomEvent('tragedy-run-log', { detail: saveStatus }));
}
function failedSave(error: unknown) {
  notify({ saving: false, error: '运行记录保存失败：' + String(error) });
}
export async function retrySave() {
  try {
    await serial(flush);
  } catch (error) {
    failedSave(error);
  }
}
// One automatic write per explicit engine operation. Polls and UI inspection
// only update memory; a later operation or explicit export can capture them.
async function record(call: RunCall) {
  const snapshot = structuredClone(call);
  const calls = sessionCalls.get(call.gameId) ?? [];
  calls.push(snapshot);
  sessionCalls.set(call.gameId, calls);
  const entry: Entry = { id: call.gameId, updated: 0, checkpoints: [], calculations: [], passes: {} };
  for (const item of calls) updateEntry(entry, item);
  // File persistence is independent of the browser backup. A quota failure in
  // IndexedDB must not prevent the requested JSON from being written.
  await saveRunJson({ version: 4, ...entry, calls });
  notify({ saving: true });
  try {
    await serial(async () => {
      pending.set(call.id, snapshot);
      await flush();
    });
  } catch (error) {
    failedSave(error);
  }
}
export function saveUiEvent(gameId: string, kind: string, value: unknown) {
  if (gameId) uiState.set(gameId, { ...uiState.get(gameId), [kind]: structuredClone(value) });
}
function rememberResult(gameId: string, method: string, output: unknown) {
  if (!output || typeof output !== 'object' || !('revision' in output)) return;
  const revision = Number(output.revision);
  const history = solverResults.get(gameId) ?? {};
  const current = history[revision] ?? {};
  if (method === 'solver4') {
    const { relation: _internal, ...summary } = output as Solver4ReviewView;
    current.solver4 = structuredClone(summary);
  } else if (method === 'knowledge' || method === 'verifyKnowledge') {
    current.solver1 = structuredClone(output as KnowledgeView);
  } else return;
  history[revision] = current;
  solverResults.set(gameId, history);
}
export function withRunLog<T extends Transport>(transport: T): T {
  let transportTail = Promise.resolve();
  return new Proxy(transport, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function' || typeof property !== 'string') return method;
      return (...args: unknown[]) => {
        const operation = transportTail.then(async () => {
          const advancing = ['create', 'submit', 'fixture'].includes(property);
          if (!advancing) {
            const output = await Reflect.apply(method, target, args);
            rememberResult(String(args[0]), property, output);
            return output;
          }
          const call: RunCall = {
            id: crypto.randomUUID(),
            gameId: String(args[0] ?? ''),
            sequence: ++sequence,
            started: Date.now(),
            finished: 0,
            sessionId,
            context,
            method: property,
            input: structuredClone(args),
          };
          if (property === 'create') call.gameId = 'attempt-' + call.id;
          let output: unknown, failure: unknown;
          let rejected = false;
          try {
            output = await Reflect.apply(method, target, args);
            call.output = structuredClone(output);
            if (property === 'create') call.gameId = (output as { id: string }).id;
          } catch (error) {
            rejected = true;
            failure = error;
            call.error = String(error);
          }
          if (!call.gameId.startsWith('attempt-')) {
            try {
              call.engine = await target.engineTrace(call.gameId);
              call.solverInputs = await target.solverInputs(call.gameId);
            } catch (error) {
              call.inputError = String(error);
            }
          }
          call.solverResults = getReviewSolverResults(call.gameId);
          call.ui = structuredClone(uiState.get(call.gameId));
          call.finished = Date.now();
          call.status = rejected ? 'error' : 'completed';
          await record(call);
          notify({
            captureError: call.inputError ? '运行记录输入采集失败：' + call.inputError : '',
          });
          if (rejected) throw failure;
          return output;
        });
        transportTail = operation.then(
          () => {},
          () => {},
        );
        return operation;
      };
    },
  });
}
export async function listLogs() {
  return serial(async () => {
    const db = await open();
    const saved = await read<Entry[]>(db.transaction('games').objectStore('games').getAll());
    return saved
      .sort((a, b) => (b.started ?? b.updated) - (a.started ?? a.updated))
      .map((entry) => ({
        id: entry.id,
        updated: entry.updated,
        module: entry.engine?.setup.module ?? '未开局',
        revision: entry.engine?.revision ?? 0,
      }));
  });
}
export async function exportLog(id?: string) {
  const data = await serial(async () => {
    await flush();
    const db = await open();
    const store = db.transaction('games').objectStore('games');
    let entry: Entry | undefined;
    if (id) entry = await read<Entry | undefined>(store.get(id));
    else
      entry = (await read<Entry[]>(store.getAll())).sort(
        (a, b) => (b.started ?? b.updated) - (a.started ?? a.updated),
      )[0];
    if (!entry) throw Error('当前浏览器还没有保存测试运行记录。');
    const calls = await read<RunCall[]>(
      db.transaction('calls').objectStore('calls').index('gameId').getAll(entry.id),
    );
    calls.sort((a, b) => a.started - b.started || a.sequence - b.sequence);
    return {
      version: 4,
      ...entry,
      ui: uiState.get(entry.id) ?? entry.ui,
      solverResults: solverResults.get(entry.id) ?? entry.solverResults,
      calls,
    };
  });
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = `测试诊断-${data.engine?.setup.module ?? '未开局'}-${data.id}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
