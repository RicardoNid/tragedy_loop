import assert from 'node:assert/strict';
import test from 'node:test';
import type { Choice, GameSetup, Observation } from '../../packages/contracts/src/game.js';
import { compileOfficial } from '../../packages/content/src/official/compile.js';
import { advance, initializeDiscussion } from '../../packages/engine/src/runtime/engine.js';
import { initialPlacementView } from '../../packages/engine/src/runtime/ports.js';
import { HistorySearch, type EvidenceLog } from '../../packages/engine/src/runtime/knowledge-history.js';
import { LiveKnowledge } from '../../packages/engine/src/runtime/knowledge-live.js';
import { normalizeHistory } from '../../packages/engine/src/runtime/observation-history.js';
import { fixtures } from './official-harness.js';

// Minimal saved command prefixes from the three actual campaign failures.
const regressions: { name: string; setup: GameSetup; commands: { actor: string; choice: Choice }[];
  candidate: GameSetup; through: number }[] = [
  {
    "name": "MZ+-20",
    "setup": {
      "module": "MZ",
      "anniversary": true,
      "loops": 1,
      "days": 1,
      "captain": "p0",
      "discussion": "between-loops",
      "y": "男子汉的战争",
      "x": [
        "X异因子",
        "死亡真人秀"
      ],
      "characters": [
        {
          "id": "a",
          "character": "男学生",
          "identity": "永生者"
        },
        {
          "id": "b",
          "character": "护士",
          "identity": "魔术师"
        },
        {
          "id": "c",
          "character": "刑警",
          "identity": "忍者"
        },
        {
          "id": "anniversary-civilian",
          "character": "黑猫",
          "identity": "不安定因子"
        }
      ],
      "incidents": [
        {
          "day": 1,
          "name": "失踪",
          "culprit": "anniversary-civilian"
        }
      ]
    },
    "commands": [
      {
        "actor": "p0",
        "choice": {
          "kind": "continue"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "mastermind-3",
              "target": "city"
            },
            {
              "card": "mastermind-5",
              "target": "school"
            },
            {
              "card": "mastermind-1",
              "target": "c"
            }
          ]
        }
      },
      {
        "actor": "p0",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p0-7",
              "target": "c"
            }
          ]
        }
      },
      {
        "actor": "p1",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p1-4",
              "target": "shrine"
            }
          ]
        }
      },
      {
        "actor": "p2",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p2-3",
              "target": "b"
            }
          ]
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "pass"
        }
      },
      {
        "actor": "p1",
        "choice": {
          "kind": "guess",
          "character": "anniversary-civilian",
          "identity": "关键人物"
        }
      }
    ],
    "candidate": {
      "module": "MZ",
      "anniversary": true,
      "loops": 1,
      "days": 1,
      "captain": "p0",
      "discussion": "between-loops",
      "y": "男子汉的战争",
      "x": [
        "X异因子",
        "死亡真人秀"
      ],
      "characters": [
        {
          "id": "a",
          "character": "男学生",
          "identity": "永生者"
        },
        {
          "id": "b",
          "character": "护士",
          "identity": "魔术师"
        },
        {
          "id": "c",
          "character": "刑警",
          "identity": "忍者"
        },
        {
          "id": "anniversary-civilian",
          "character": "黑猫",
          "identity": "不安定因子"
        }
      ],
      "incidents": [
        {
          "day": 1,
          "name": "失踪",
          "culprit": "anniversary-civilian"
        }
      ]
    },
    "through": 32
  },
  {
    "name": "MC-21",
    "setup": {
      "module": "MC",
      "anniversary": false,
      "loops": 1,
      "days": 1,
      "captain": "p0",
      "discussion": "between-loops",
      "y": "黑暗学园",
      "x": [
        "火药的味道",
        "绝对意志"
      ],
      "characters": [
        {
          "id": "a",
          "character": "偶像",
          "identity": "主谋"
        },
        {
          "id": "b",
          "character": "巫女",
          "identity": "强迫症"
        },
        {
          "id": "c",
          "character": "男学生",
          "identity": "杀人狂"
        }
      ],
      "incidents": [
        {
          "day": 1,
          "name": "可疑信件",
          "culprit": "b"
        }
      ]
    },
    "commands": [
      {
        "actor": "p0",
        "choice": {
          "kind": "continue"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "mastermind-7",
              "target": "hospital"
            },
            {
              "card": "mastermind-3",
              "target": "a"
            },
            {
              "card": "mastermind-9",
              "target": "b"
            }
          ]
        }
      },
      {
        "actor": "p0",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p0-7",
              "target": "school"
            }
          ]
        }
      },
      {
        "actor": "p1",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p1-4",
              "target": "c"
            }
          ]
        }
      },
      {
        "actor": "p2",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p2-7",
              "target": "shrine"
            }
          ]
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "ability",
          "owner": "a",
          "ability": "brain"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "select",
          "value": "city"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "select",
          "value": "city"
        }
      },
      {
        "actor": "p1",
        "choice": {
          "kind": "guess",
          "character": "a",
          "identity": "平民"
        }
      }
    ],
    "candidate": {
      "module": "MC",
      "anniversary": false,
      "loops": 1,
      "days": 1,
      "captain": "p0",
      "discussion": "between-loops",
      "y": "黑暗学园",
      "x": [
        "火药的味道",
        "绝对意志"
      ],
      "characters": [
        {
          "id": "a",
          "character": "偶像",
          "identity": "主谋"
        },
        {
          "id": "b",
          "character": "巫女",
          "identity": "杀人狂"
        },
        {
          "id": "c",
          "character": "男学生",
          "identity": "强迫症"
        }
      ],
      "incidents": [
        {
          "day": 1,
          "name": "可疑信件",
          "culprit": "c"
        }
      ]
    },
    "through": 33
  },
  {
    "name": "MC+-22",
    "setup": {
      "module": "MC",
      "anniversary": true,
      "loops": 1,
      "days": 1,
      "captain": "p0",
      "discussion": "between-loops",
      "y": "黑暗学园",
      "x": [
        "潜伏的杀人狂",
        "超越世界线"
      ],
      "characters": [
        {
          "id": "a",
          "character": "军人",
          "identity": "主谋"
        },
        {
          "id": "b",
          "character": "护士",
          "identity": "传谣人"
        },
        {
          "id": "c",
          "character": "异界人",
          "identity": "杀人狂"
        },
        {
          "id": "anniversary-civilian",
          "character": "黑猫",
          "identity": "亲友"
        }
      ],
      "incidents": [
        {
          "day": 1,
          "name": "希望之光",
          "culprit": "b"
        }
      ]
    },
    "commands": [
      {
        "actor": "p0",
        "choice": {
          "kind": "continue"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "mastermind-7",
              "target": "school"
            },
            {
              "card": "mastermind-6",
              "target": "b"
            },
            {
              "card": "mastermind-4",
              "target": "c"
            }
          ]
        }
      },
      {
        "actor": "p0",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p0-0",
              "target": "a"
            }
          ]
        }
      },
      {
        "actor": "p1",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p1-7",
              "target": "school"
            }
          ]
        }
      },
      {
        "actor": "p2",
        "choice": {
          "kind": "cards",
          "placements": [
            {
              "card": "p2-7",
              "target": "anniversary-civilian"
            }
          ]
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "ability",
          "owner": "a",
          "ability": "brain"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "select",
          "value": "a"
        }
      },
      {
        "actor": "mastermind",
        "choice": {
          "kind": "ability",
          "owner": "b",
          "ability": "gossip"
        }
      },
      {
        "actor": "p1",
        "choice": {
          "kind": "guess",
          "character": "b",
          "identity": "偏执狂"
        }
      }
    ],
    "candidate": {
      "module": "MC",
      "anniversary": true,
      "loops": 1,
      "days": 1,
      "captain": "p0",
      "discussion": "between-loops",
      "y": "黑暗学园",
      "x": [
        "潜伏的杀人狂",
        "超越世界线"
      ],
      "characters": [
        {
          "id": "a",
          "character": "军人",
          "identity": "主谋"
        },
        {
          "id": "b",
          "character": "护士",
          "identity": "传谣人"
        },
        {
          "id": "c",
          "character": "异界人",
          "identity": "杀人狂"
        },
        {
          "id": "anniversary-civilian",
          "character": "黑猫",
          "identity": "亲友"
        }
      ],
      "incidents": [
        {
          "day": 1,
          "name": "希望之光",
          "culprit": "b"
        }
      ]
    },
    "through": 36
  }
];

function run(setup: GameSetup, choices: Choice[]) {
  const pack = compileOfficial(setup.module, setup.anniversary);
  const start = initializeDiscussion(pack, setup);
  assert(start.state, JSON.stringify(start.diagnostics));
  let state = start.state;
  const opening = initialPlacementView(state);
  opening.roster = setup.characters.map(({ id, character }) => ({ id, character }));
  for (const choice of choices) {
    assert(state.pending);
    const next = advance(pack, state, state.pending.actor, {
      id: `public-guess-${state.revision}`, expectedRevision: state.revision,
      decisionId: state.pending.id, choice,
    });
    assert.notEqual(next.status, 'rejected');
    state = next.state;
  }
  return { pack, opening, state, history: state.observations.protagonists };
}
function finish(search: HistorySearch) {
  for (let i = 0; i < 100000 && search.result === 'unknown' && !search.blocked; i++) search.step();
  return search.result;
}
function searchAt(setup: GameSetup, history: Observation[]) {
  const started = run(setup, []);
  const evidence: EvidenceLog = { observations: history, normalized: normalizeHistory(history), version: 1 };
  return { evidence, search: new HistorySearch(started.pack, setup, evidence, started.opening) };
}
const finalVote: Choice[] = [{ kind: 'request-final-guess' }, ...Array.from({ length: 3 },
  () => ({ kind: 'vote-final-guess', agree: true }) as Choice)];

for (const example of regressions) test(`${example.name}: public answer before receipt is exact and remains resumable`, () => {
  const r = run(example.setup, example.commands.map(c => c.choice));
  const at = r.history.findIndex(o => o.type === 'identity' && o.data.guess !== undefined) + 1;
  assert.equal(at, example.through);
  const live = new LiveKnowledge(r.pack, r.opening, 100000);
  for (const through of [at - 1, at, at + 1, r.history.length]) {
    const prefix = r.history.slice(0, through);
    live.update(prefix, through);
    assert.equal(live.queryConfiguration(example.candidate), 'possible', `retained/${through}`);
    const fresh = new LiveKnowledge(r.pack, r.opening, 100000);
    fresh.update(prefix, through);
    assert.equal(fresh.queryConfiguration(example.candidate, false), 'possible', `fresh/${through}`);
  }
});

test('public reverseGuess is replayed as the exact native answer, including before its receipt', () => {
  const setup = structuredClone(fixtures.find(f => f.id === 'AHR-01G')!.setup);
  const c = setup.characters.find(c => c.reverseIdentity)!;
  assert(c);
  const r = run(setup, [...finalVote, { kind: 'guess', character: c.id,
    identity: c.identity, reverseIdentity: c.reverseIdentity }]);
  const at = r.history.findIndex(o => o.type === 'identity' && o.data.guess !== undefined) + 1;
  assert.equal(r.history[at - 1]!.data.reverseGuess, c.reverseIdentity);
  assert.equal(finish(searchAt(setup, r.history.slice(0, at)).search), 'possible');
  const wrong = structuredClone(r.history.slice(0, at));
  wrong.at(-1)!.data.reverseGuess = '不存在的反面身份';
  assert.equal(finish(searchAt(setup, wrong).search), 'excluded');
});

test('public culprit answers are replayed exactly before their receipt (legacy LL compatibility only)', () => {
  const setup = structuredClone(fixtures.find(f => f.id === 'LL-01G')!.setup);
  setup.privateRoles = { p0: 'A', p1: 'B', p2: 'C' };
  setup.x = ['我才是名侦探', '捏造的秘密'];
  setup.characters.find(c => c.identity === '网络名流')!.identity = '监视者';
  const answers = Object.fromEntries(setup.incidents.map(i => [String(i.day), i.culprit]));
  const r = run(setup, [...finalVote, { kind: 'guess-culprits', answers }]);
  const at = r.history.findIndex(o => o.type === 'culprit' && o.data.guesses !== undefined) + 1;
  assert.equal(finish(searchAt(setup, r.history.slice(0, at)).search), 'possible');
  const wrong = structuredClone(r.history.slice(0, at));
  wrong.at(-1)!.data.guesses = { ...answers, extra: 'not-a-character' };
  assert.equal(finish(searchAt(setup, wrong).search), 'excluded');
});

test('native output comparison rejects forged result fields and gives a matching receipt priority', () => {
  const setup = regressions[1]!.setup;
  const r = run(setup, [...finalVote, { kind: 'guess', character: 'a', identity: '平民' }]);
  const at = r.history.findIndex(o => o.type === 'identity') + 1;
  for (const patch of [{ correct: true }, { unexpected: 'forged' }, { character: 'not-a-character' }]) {
    const wrong = structuredClone(r.history.slice(0, at));
    Object.assign(wrong.at(-1)!.data, patch);
    assert.equal(finish(searchAt(setup, wrong).search), 'excluded', JSON.stringify(patch));
  }
  const wrongReceipt = structuredClone(r.history);
  wrongReceipt.at(-1)!.data.choice = { kind: 'guess', character: 'a', identity: '主谋' };
  assert.equal(finish(searchAt(setup, wrongReceipt).search), 'excluded');
});

test('incomplete public input suspends the frontier; a later receipt resumes native comparison', () => {
  const setup = regressions[1]!.setup;
  const r = run(setup, [...finalVote, { kind: 'guess', character: 'a', identity: '平民' }]);
  const at = r.history.findIndex(o => o.type === 'identity') + 1;
  const incomplete = structuredClone(r.history.slice(0, at));
  delete incomplete.at(-1)!.data.guess;
  const { evidence, search } = searchAt(setup, incomplete);
  assert.equal(finish(search), 'unknown');
  assert.equal(search.blocked, true);
  assert(search.nodes > 0, 'the input frontier must not be discarded');
  evidence.observations.push(...r.history.slice(at));
  evidence.normalized = normalizeHistory(evidence.observations);
  evidence.version++;
  // The now-known input exposes the malformed earlier report instead of leaving stale unknown.
  assert.equal(finish(search), 'excluded');
});

test('an answer or receipt from another day, loop, or completed window cannot fill missing input', () => {
  const setup = regressions[1]!.setup;
  const r = run(setup, [...finalVote, { kind: 'guess', character: 'a', identity: '平民' }]);
  const at = r.history.findIndex(o => o.type === 'identity') + 1;
  for (const coordinate of ['day', 'loop', 'phase'] as const) {
    const wrong = structuredClone(r.history.slice(0, at));
    if (coordinate === 'phase') wrong.at(-1)!.phase = 'day-end';
    else wrong.at(-1)![coordinate]++;
    assert.equal(finish(searchAt(setup, wrong).search), 'unknown', coordinate);
  }
  for (const mode of ['day', 'loop', 'window', 'next-answer']) {
    const prefix = structuredClone(r.history.slice(0, at));
    delete prefix.at(-1)!.data.guess;
    const receipt = structuredClone(r.history.at(-1)!);
    if (mode === 'day') receipt.day++;
    if (mode === 'loop') receipt.loop++;
    if (mode === 'window') prefix.push({ sequence: prefix.length + 1, loop: 1, day: 1,
      phase: 'discussion', type: 'boundary', data: { phase: 'discussion' } });
    if (mode === 'next-answer') prefix.push({ ...r.history[at - 1]!, sequence: prefix.length + 1 });
    receipt.sequence = prefix.length + 1;
    receipt.phase = mode === 'window' ? 'discussion' : 'final-guess';
    prefix.push(receipt);
    assert.equal(finish(searchAt(setup, prefix).search), 'unknown', mode);
  }
});
