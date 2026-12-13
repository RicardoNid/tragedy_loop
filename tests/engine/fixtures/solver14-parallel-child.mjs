// Permanent watchdog regression fixture: simulates a blocked synchronous solver operation.
if (process.argv[2] === 'utf8') {
  const line = Buffer.from(JSON.stringify({ type: 'point', point: { name: '巨大定时炸弹X' } }) + '\n');
  const split = line.indexOf(Buffer.from('定')) + 1;
  process.stdout.write(line.subarray(0, split));
  setTimeout(() => { process.stdout.write(line.subarray(split)); process.stdout.write('{"type":"done"}\n'); }, 100);
} else {
  process.stdout.write(JSON.stringify({ type: 'point', point: { batch: 0, through: 0 } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'stage', name: 'blocked-append', through: 3 }) + '\n');
  while (true) { /* Must be killed by the external watchdog, never by a same-process timer. */ }
}
