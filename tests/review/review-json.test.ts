import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewEngineTrace } from '../../packages/contracts/src/review.js';

test('a run keeps one filename when its first trace capture is unavailable', async () => {
  const files = new Map<string, string>();
  const directory = {
    name: 'test',
    getFileHandle: async (name: string) => ({
      createWritable: async () => {
        let value = '';
        return {
          write: async (data: string) => {
            value = data;
          },
          close: async () => {
            files.set(name, value);
          },
          abort: async () => {},
        };
      },
    }),
  };
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { showDirectoryPicker: async () => directory }),
  });
  const { chooseJsonDirectory, saveRunJson } = await import('../../apps/web/src/review-json.js');
  await chooseJsonDirectory();
  await saveRunJson({ id: 'same-game', calls: [{ inputError: 'trace unavailable' }] });
  const firstName = [...files.keys()][0]!;
  await saveRunJson({
    id: 'same-game',
    engine: { setup: { module: 'FS' } } as ReviewEngineTrace,
    calls: [{ inputError: 'trace unavailable' }, { status: 'completed' }],
  });
  assert.deepEqual([...files.keys()], [firstName]);
  assert.equal(JSON.parse(files.get(firstName)!).calls.length, 2);
});
