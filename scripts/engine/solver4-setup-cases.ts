import { officialModules, type PlayerView, type Observation } from '../../packages/contracts/src/game.js';
import { zeroCounters } from '../../packages/engine/src/runtime/model.js';

export function setupCases() {
  return officialModules.flatMap(module => [false, true].flatMap(anniversary =>
    [3, 6, 10].map(count => {
      const characters = ['男学生', '女学生', '巫女', '刑警', '偶像', '大小姐', '模仿犯', '局外人', '转校生', '神灵']
        .slice(0, count).map((character, i) => ({ id: `c${i}`, character,
          area: 'school' as const, status: (i >= 8 ? 'absent' : 'alive') as 'absent' | 'alive', counters: zeroCounters() }));
      const view: PlayerView = { revision: 0, module, anniversary, loops: 3, days: 3, loop: 1, day: 1,
        phase: 'discussion', captain: 'p0', discussionAllowed: true,
        boards: { hospital: 0, shrine: 0, city: 0, school: 0 }, characters,
        roster: characters.map(({ id, character }) => ({ id, character })),
        incidents: count === 3 ? [] : [{ day: 1, name: '医院事故' }, { day: 2, name: '医院事故' }],
        placements: [], hands: {}, observations: [] };
      return { id: `${module}/${anniversary}/${count}`, view };
    })));
}

export function setupEvidence(): Observation[] {
  return [
    { sequence: 1, type: 'rule', loop: 1, day: 1, phase: 'discussion', data: { rule: '流言四起' } },
    { sequence: 2, type: 'boundary', loop: 1, day: 1, phase: 'day-end', data: {} },
    { sequence: 3, type: 'boundary', loop: 1, day: 2, phase: 'day-start', data: {},
      completion: { scope: 'window', loop: 1, day: 1, phase: 'day-end', interrupted: false } },
  ];
}
