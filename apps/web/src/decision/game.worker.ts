import {
  FirstGame,
  type Screen,
  type Turn,
  type Agreement,
} from '../../../../packages/decision/src/first-game';
import type { Mode } from '../../../../packages/decision/src/seat';
import type { GameSetup, Actor, Choice } from '../../../../packages/contracts/src/game';
import script from '../../../server/src/fixtures/fs-01g.json';

export type Request =
  | { type: 'open'; mode: Mode }
  | { type: 'play'; number: number; actor: Actor; choice: Choice; agreement?: Agreement }
  | { type: 'reveal'; number: number };
export type Response =
  | { type: 'screen'; value: Screen }
  | { type: 'cover'; turn: Turn }
  | { type: 'error'; message: string };

let game: FirstGame | undefined;
let covered = false;
function handle(req: Request): Response {
  if (req.type === 'open') {
    game = new FirstGame(script.setup as GameSetup, req.mode);
    covered = false;
  } else {
    if (!game || req.number !== game.turn.number) throw Error('操作已过期。');
    if (req.type === 'play') {
      if (covered) throw Error('请先确认当前席位。');
      const t = game.submit(req.number, req.actor, req.choice, req.agreement);
      covered =
        !!t.actor &&
        t.phase !== 'discussion' &&
        t.actor !== req.actor &&
        (t.mode === 'seat' || t.actor === 'mastermind' || req.actor === 'mastermind');
      if (covered) return { type: 'cover', turn: t };
    } else {
      if (!covered) throw Error('当前无需换席。');
      covered = false;
    }
  }
  return { type: 'screen', value: game.screen() };
}
self.onmessage = ({ data }: MessageEvent<Request>) => {
  try {
    self.postMessage(handle(data));
  } catch {
    self.postMessage({
      type: 'error',
      message: '未能核验当前操作。请确认行动有效，必要时重新开局。',
    });
  }
};
