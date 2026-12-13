import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, run } from './driver.js';
export { prepare, run } from './driver.js';
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, input, output, through] = process.argv.slice(2);
  try {
    if (mode === 'prepare') writeFileSync(output!, JSON.stringify(prepare(JSON.parse(readFileSync(input!, 'utf8')), Number(through))));
    else if (mode === 'run') {
      const options = JSON.parse(output ?? '{"work":4096,"slices":1,"joint":true}');
      run(JSON.parse(readFileSync(input!, 'utf8')), options, event => process.stdout.write(JSON.stringify(event) + '\n'));
    } else throw Error('Use prepare case.json output.json through, or run prepared.json options-json');
  } catch (error) { process.stdout.write(JSON.stringify({ type: 'error', error: String(error) }) + '\n'); process.exitCode = 1; }
}
