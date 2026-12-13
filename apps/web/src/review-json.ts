import type { ReviewEngineTrace } from '../../../packages/contracts/src/review';

type JsonRun = { id: string; engine?: ReviewEngineTrace; [key: string]: unknown };
type DirectoryPicker = (options: {
  id: string;
  mode: 'readwrite';
  startIn: 'downloads';
}) => Promise<FileSystemDirectoryHandle>;
const picker = () =>
  (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
let directory: FileSystemDirectoryHandle | undefined;
let tail = Promise.resolve();
const latest = new Map<string, { name: string; json: string }>();
const pending = new Set<string>();
let status = {
  supported: !!picker(),
  directory: '',
  filename: '',
  saving: false,
  savedAt: 0,
  pending: 0,
  error: '',
};
export const getJsonSaveStatus = () => status;
function notify(update: Partial<typeof status>) {
  status = { ...status, ...update, pending: pending.size };
  window.dispatchEvent(new CustomEvent('tragedy-json-save'));
}
function serial(work: () => Promise<void>) {
  const next = tail.then(work);
  tail = next.catch(() => {});
  return next;
}
async function flush() {
  if (!directory || !pending.size) return;
  notify({ saving: true, error: '' });
  try {
    for (const id of pending) {
      const snapshot = latest.get(id)!;
      const file = await directory.getFileHandle(snapshot.name, { create: true });
      const writer = await file.createWritable();
      try {
        await writer.write(snapshot.json);
        await writer.close(); // Commit only a complete JSON, replacing the previous file contents.
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
      pending.delete(id);
      notify({ filename: snapshot.name, savedAt: Date.now() });
    }
    notify({ saving: false });
  } catch (error) {
    notify({ saving: false, error: `JSON 写入失败：${String(error)}` });
  }
}
/** Called once per engine operation; polling never enters this writer. */
export function saveRunJson(data: JsonRun) {
  const json = JSON.stringify(data, null, 2);
  return serial(async () => {
    // An input-capture failure on the first operation must not rename this
    // game's file once later operations can read the module successfully.
    const name =
      latest.get(data.id)?.name ??
      `测试诊断-${data.engine?.setup.module ?? '未开局'}-${data.id}.json`;
    latest.set(data.id, { name, json });
    pending.add(data.id);
    notify({});
    await flush();
  });
}
export async function chooseJsonDirectory() {
  const choose = picker();
  if (!choose) throw Error('此浏览器不支持直接更新本地文件，请用 Edge 或 Chrome 打开测试页。');
  // The picker must run directly in the button gesture, before queued or async work.
  let selected: FileSystemDirectoryHandle;
  try {
    selected = await choose.call(window, {
      id: 'tragedy-review-json',
      mode: 'readwrite',
      startIn: 'downloads',
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw error;
  }
  await serial(async () => {
    directory = selected;
    for (const id of latest.keys()) pending.add(id);
    notify({ directory: selected.name, filename: '', savedAt: 0, error: '' });
    await flush();
  });
}
export function retryJsonSave() {
  return serial(flush);
}
