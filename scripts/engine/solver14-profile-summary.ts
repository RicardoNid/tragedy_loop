/** Extract sampled CPU evidence; raw profiles may be removed after inspection. */
import { readFileSync, writeFileSync } from 'node:fs';
type Frame = { functionName: string; url: string; lineNumber: number };
type Node = { id: number; callFrame: Frame; children?: number[] };
const p = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as {
  startTime: number; endTime: number; nodes: Node[]; samples: number[]; timeDeltas: number[];
};
const byId = new Map(p.nodes.map(n => [n.id, n])), parent = new Map<number, number>();
for (const n of p.nodes) for (const id of n.children ?? []) parent.set(id, n.id);
const self = new Map<string, number>(), inclusive = new Map<string, number>();
const key = (n: Node) => JSON.stringify([n.callFrame.functionName, n.callFrame.url]);
for (let i = 0; i < p.samples.length; i++) {
  const id = p.samples[i]!, dt = p.timeDeltas[i] ?? 0, n = byId.get(id)!;
  self.set(key(n), (self.get(key(n)) ?? 0) + dt);
  const seen = new Set<string>();
  let cursor: number | undefined = id;
  while (cursor !== undefined) {
    const k = key(byId.get(cursor)!);
    if (!seen.has(k)) { inclusive.set(k, (inclusive.get(k) ?? 0) + dt); seen.add(k); }
    cursor = parent.get(cursor);
  }
}
const rank = (values: Map<string, number>) => [...values].sort((a, b) => b[1] - a[1]).slice(0, 30)
  .map(([k, us]) => { const [functionName, file] = JSON.parse(k); return { ms: Math.round(us / 1000), functionName, file }; });
const result = { durationMs: Math.round((p.endTime - p.startTime) / 1000), self: rank(self), inclusive: rank(inclusive),
  note: 'CPU sampling, not exact timings. tsx source locations are transformed; function/file attribution is retained.' };
writeFileSync(process.argv[3]!, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ durationMs: result.durationMs, top: result.self.slice(0, 8) }));
