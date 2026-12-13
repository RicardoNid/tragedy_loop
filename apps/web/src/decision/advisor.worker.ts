import type { FirstInput } from '../../../../packages/decision/src/first-game';
import { compileOfficial } from '../../../../packages/content/src/official/compile';
import { evaluateFirst } from '../../../../packages/decision/src/first-search';

export type Request = { input: FirstInput; seed: number };
self.onmessage = ({ data }: MessageEvent<Request>) => {
  const post = (message: unknown) => self.postMessage(message);
  try {
    post(evaluateFirst(compileOfficial('FS', false), data.input, post, { seed: data.seed }));
  } catch {
    post({ status: 'waiting', message: '推演中断，未产生建议。可以重新计算或自行行动。' });
  }
};
