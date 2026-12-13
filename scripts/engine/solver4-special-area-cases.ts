import type { Observation, PlayerView } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';
import { Solver4 } from '../../packages/engine/src/solver4/index.js';

export function specialAreaCases() {
  const cases = [];
  for (const character of ['大人物', 'UP主', '仙人'])
    for (const remote of [0, 1, 2])
      for (const closure of ['closed', 'open', 'interrupted'] as const) {
        const pack = compileOfficial('FS');
        const opening: PlayerView = {
          revision: 0, module: 'FS', anniversary: false, loops: 2, days: 3,
          loop: 1, day: 1, phase: 'discussion', captain: 'p0', discussionAllowed: true,
          territory: 'city', boards: { hospital: 0, school: 0, shrine: 0, city: 0 },
          characters: [character, '女学生', '巫女', '大小姐'].map((name, i) => ({
            id: String(i), character: name, status: 'alive' as const, counters: zeroCounters(),
            area: i < 2 ? 'school' as const : i - 2 < remote ? 'city' as const : 'shrine' as const,
          })),
          incidents: [], hands: {}, placements: [], observations: [],
        };
        const observations: Observation[] = [
          { sequence: 1, loop: 1, day: 1, phase: 'day-end', type: 'boundary', data: {} },
          { sequence: 2, loop: 1, day: 2, phase: 'day-start', type: 'boundary', data: {},
            ...(closure === 'open' ? {} : { completion: { scope: 'window' as const, loop: 1,
              day: 1, phase: 'day-end' as const, interrupted: closure === 'interrupted' } }) },
        ];
        cases.push({ id: `${character}-${remote}-${closure}`, pack, opening, observations });
      }
  return cases;
}
export function runSpecialAreaCases() {
  return specialAreaCases().map(({ id, pack, opening, observations }) => {
    const solver = new Solver4(pack, opening, 'protagonists', { nativeWorkLimit: 0 });
    solver.append(observations);
    return { id, opening, observations, digest: pack.digest, result: {
      snapshot: solver.snapshot(), inferences: solver.inferenceRules(), trace: solver.sourceTrace(),
      joint: solver.compatible([{ key: 'identity:0', value: '杀人狂' },
        { key: 'identity:1', value: '平民' }, { key: 'identity:2', value: '平民' }]),
    } };
  });
}
