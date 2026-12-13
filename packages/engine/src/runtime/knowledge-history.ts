import type { Choice, GameSetup, Observation, PlayerView } from '../../../contracts/src/game.js';
import { advanceSearchBranch, initializeDiscussion } from './engine.js';
import { canonical, type EngineState, type RulePack } from './model.js';
import { normalizeHistory, matchesObservation } from './observation-history.js';
import { enumerateChoices } from './replay.js';
import { hasUnsupportedDiagnostic } from './setup.js';

/** The public identity of a curse card persists, while its engine serial also counts private decisions.
 * Compare the trajectories of physical cards up to this prefix, allowing a consistent renaming.
 * Two cards first seen together on the same target need not acquire an arbitrary relative order. */
export function matchesPlayerObservation(
  actual: readonly string[],
  expected: readonly string[],
  index: number,
  delivered: Observation,
) {
  const left = actual[index]!,
    right = expected[index]!;
  const marker = '"curses":[';
  if (!left.includes(marker) || !right.includes(marker))
    return matchesObservation(left, right, delivered);
  function publicCurses(history: readonly string[]) {
    const paths = new Map<string, string[]>();
    let snapshot = 0;
    let last: Observation | undefined;
    for (let i = 0; i <= index; i++) {
      if (!history[i]!.includes(marker)) continue;
      const o = JSON.parse(history[i]!) as Observation;
      const cards = o.data.curses;
      if (
        o.type !== 'board' ||
        !Array.isArray(cards) ||
        !cards.every(
          (card) => card && typeof card.id === 'string' && typeof card.target === 'string',
        )
      )
        return;
      const unique = new Set(cards.map((c) => c.id));
      if (unique.size !== cards.length) return;
      for (const c of cards) {
        const visits = paths.get(c.id) ?? [];
        visits.push(JSON.stringify([snapshot, c.target]));
        paths.set(c.id, visits);
      }
      snapshot++;
      if (i === index) {
        const entries = cards
          .map((c) => ({ ...c, id: paths.get(c.id)!.join('/') }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        last = { ...o, data: { ...o.data, curses: entries } };
      }
    }
    return last && { last, paths: [...paths.values()].map((v) => JSON.stringify(v)).sort() };
  }
  const a = publicCurses(actual),
    b = publicCurses(expected);
  return Boolean(
    a &&
      b &&
      canonical(a.paths) === canonical(b.paths) &&
      matchesObservation(canonical(a.last), canonical(b.last), a.last),
  );
}
interface Node {
  state: EngineState;
  normalized: string[];
  matched: number;
  choices?: Generator<Choice>;
  choicesVersion?: number;
  tried?: Set<string>;
}
export interface EvidenceLog {
  observations: Observation[];
  normalized: string[];
  version: number;
}

/** An explicit public roster is complete; an omitted roster reveals only appeared pieces. */
export function matchesOpeningRoster(state: EngineState, opening: PlayerView) {
  const actual = Object.values(state.characters);
  const roster = opening.roster ?? opening.characters.filter((c) => c.character !== '临时工？');
  return (
    (!opening.territory || state.publicTerritory === opening.territory) &&
    (!opening.roster || actual.filter((c) => c.character !== '临时工？').length === roster.length) &&
    roster.every((c) => actual.some((a) => a.id === c.id && a.character === c.character)) &&
    opening.characters.every((c) =>
      actual.some(
        (a) =>
          a.id === c.id &&
          a.character === c.character &&
          a.area === c.area &&
          a.status === c.status,
      ),
    ) &&
    actual.every(
      (c) =>
        c.character === '临时工？' ||
        c.status === 'absent' ||
        opening.characters.some((v) => v.id === c.id),
    )
  );
}

/** One setup, persistent alternative-action stack. A witness is not the entire belief frontier. */
export class HistorySearch {
  private active: Node[] = [];
  // A public result can arrive before the corresponding own-choice receipt.
  // Keep a suspended input frontier so a later delivery can resume it.
  private waiting: Node[] = [];
  private witness?: Node;
  private version = -1;
  private uncertain = false;
  expansions = 0;
  compared = 0;
  constructor(
    private pack: RulePack,
    setup: GameSetup,
    private evidence: EvidenceLog,
    opening: PlayerView,
    private onMismatch?: (offset: number, expected: Observation) => void,
  ) {
    const result = initializeDiscussion(pack, setup);
    if (!result.state) {
      this.uncertain = hasUnsupportedDiagnostic(result.diagnostics);
      return;
    }
    if (!matchesOpeningRoster(result.state, opening)) return;
    this.active.push({
      state: result.state,
      normalized: normalizeHistory(result.state.observations.protagonists),
      matched: 0,
    });
  }
  private sync() {
    if (this.version === this.evidence.version) return;
    this.active.push(...this.waiting);
    this.waiting = [];
    // One engine action can emit several observations. If the saved witness
    // already spans the new prefix, only compare its previously unseen suffix.
    const node = this.witness;
    if (node && node.normalized.length >= this.evidence.normalized.length) {
      while (node.matched < this.evidence.normalized.length) {
        this.compared++;
        if (!matchesPlayerObservation(node.normalized,this.evidence.normalized,node.matched,
          node.state.observations.protagonists[node.matched]!)) break;
        node.matched++;
      }
      if (node.matched === this.evidence.normalized.length) {
        this.version = this.evidence.version;
        return;
      }
    }
    if (this.witness) this.active.push(this.witness);
    this.witness = undefined;
    this.version = this.evidence.version;
  }
  get result(): 'possible' | 'excluded' | 'unknown' {
    this.sync();
    return this.witness
      ? 'possible'
      : this.active.length || this.waiting.length || this.uncertain
        ? 'unknown'
        : 'excluded';
  }
  get blocked() {
    return (this.uncertain || this.waiting.length > 0) && !this.active.length;
  }
  step() {
    this.sync();
    if (this.witness) return;
    const node = this.active.at(-1);
    if (!node) return;
    const end = Math.min(node.normalized.length, this.evidence.normalized.length);
    while (node.matched < end) {
      this.compared++;
      if (!matchesPlayerObservation(node.normalized,this.evidence.normalized,node.matched,
          node.state.observations.protagonists[node.matched]!)) {
        this.onMismatch?.(node.matched, node.state.observations.protagonists[node.matched]!);
        this.active.pop();
        return;
      }
      node.matched++;
    }
    if (node.normalized.length >= this.evidence.normalized.length) {
      this.witness = this.active.pop();
      return;
    }
    const pending = node.state.pending;
    if (!pending || node.state.winner) {
      if (!node.state.winner) this.uncertain = true;
      this.active.pop();
      return;
    }
    if (!node.choices || node.choicesVersion !== this.evidence.version) {
      const guess = pending.kind === 'guess'
        ? this.publicGuess(node.state, node.normalized.length)
        : undefined;
      if (pending.kind === 'guess' && !guess) {
        this.waiting.push(this.active.pop()!);
        return;
      }
      const known = this.evidence.observations
        .slice(node.normalized.length)
        .find((o) => o.type === 'own-choice');
      node.choices =
        pending.kind === 'guess'
          ? (function* () { if (guess!.choice) yield guess!.choice; })()
          : pending.actor !== 'mastermind' && known
          ? (function* () {
              if (known.data.actor === pending.actor) yield known.data.choice as Choice;
            })()
          : this.hiddenChoices(node.state, node.normalized.length);
      node.choicesVersion = this.evidence.version;
      node.tried ??= new Set();
    }
    const choice = node.choices.next();
    if (choice.done) {
      this.active.pop();
      return;
    }
    const choiceKey = canonical(choice.value);
    if (node.tried!.has(choiceKey)) return;
    node.tried!.add(choiceKey);
    this.expansions++;
    const next = advanceSearchBranch(this.pack, node.state, pending.actor, {
      id: `knowledge-${node.state.revision}`,
      expectedRevision: node.state.revision,
      decisionId: pending.id,
      choice: choice.value,
    });
    if (next.status === 'rejected') return;
    if (next.status === 'paused') this.uncertain = true;
    const observations = next.state.observations.protagonists;
    this.active.push({
      state: next.state,
      matched: node.matched,
      normalized: [
        ...node.normalized,
        ...normalizeHistory(observations.slice(node.normalized.length)),
      ],
    });
  }
  /** Recover only an answer already stated in this pending guess's public output.
   * A receipt wins when present; native execution still checks every published field.
   * Never borrow input from another answer, day, loop, or announcement window. */
  private publicGuess(state: EngineState, offset: number): { choice?: Choice } | undefined {
    const tail = this.evidence.observations.slice(offset), first = tail[0];
    if (!first || first.loop !== state.loop || first.day !== state.day ||
      first.phase !== state.phase || state.phase !== 'final-guess') return;
    const receipt = (o: Observation) => ({
      ...(o.data.actor === state.pending!.actor && { choice: o.data.choice as Choice }),
    });
    if (first.type === 'own-choice') return receipt(first);
    if (first.type !== (state.flags['c-guess'] ? 'culprit' : 'identity')) return;
    let finished = false;
    for (const o of tail.slice(1)) {
      if (o.loop !== state.loop || o.day !== state.day) break;
      if (o.type === 'identity' || o.type === 'culprit') break;
      if (o.type === 'boundary') {
        const closure = o.completion;
        if (finished || o.phase !== 'finished' || closure?.scope !== 'window' ||
          closure.loop !== state.loop || closure.day !== state.day || closure.phase !== state.phase) break;
        finished = true;
      }
      if (o.phase !== (finished ? 'finished' : state.phase)) break;
      if (o.type === 'own-choice') return receipt(o);
    }
    if (state.flags['c-guess']) {
      const answers = first.data.guesses;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
        !Object.values(answers).every((answer) => typeof answer === 'string')) return;
      return { choice: { kind: 'guess-culprits', answers: answers as Record<string, string> } };
    }
    const { character, guess, reverseGuess } = first.data;
    if (typeof character !== 'string' || typeof guess !== 'string' ||
      (reverseGuess !== undefined && typeof reverseGuess !== 'string')) return;
    return { choice: { kind: 'guess', character, identity: guess,
      ...(reverseGuess === undefined ? {} : { reverseIdentity: reverseGuess }) } };
  }
  private *hiddenChoices(state: EngineState, offset: number): Generator<Choice> {
    if (state.pending?.kind !== 'cards' || state.pending.actor !== 'mastermind') {
      yield* enumerateChoices(state);
      return;
    }
    const records = this.evidence.observations
      .slice(offset)
      .filter((o) => o.type === 'cards' && o.loop === state.loop && o.day === state.day);
    const known = records.find(
      (o) =>
        Array.isArray(o.data.placements) &&
        o.data.placements.every((p) => p.owner === 'mastermind'),
    );
    if (!Array.isArray(known?.data.placements)) {
      yield* enumerateChoices(state);
      return;
    }
    const targets: string[] = known.data.placements.map((p) => p.target);
    const revealed = records.find((o) => o.phase === 'card-resolution');
    const reveal = Array.isArray(revealed?.data.placements) ? revealed.data.placements : [];
    const cards = state.cards.filter((c) => c.owner === 'mastermind' && c.status === 'hand');
    function* place(i: number, placements: { card: string; target: string }[]): Generator<Choice> {
      if (i === targets.length) {
        yield {
          kind: 'cards',
          placements: placements
            .slice()
            .sort(
              (a, b) =>
                cards.findIndex((c) => c.id === a.card) - cards.findIndex((c) => c.id === b.card),
            ),
        };
        return;
      }
      const target = targets[i]!;
      const face = reveal.find((p) => p.owner === 'mastermind' && p.target === target)?.kind;
      for (const card of cards)
        if ((!face || card.kind === face) && !placements.some((p) => p.card === card.id))
          yield* place(i + 1, [...placements, { card: card.id, target }]);
    }
    yield* place(0, []);
  }
  get nodes() {
    return this.active.length + this.waiting.length + (this.witness ? 1 : 0);
  }
  /** Trusted simulation only. Prefix compatibility can stop in the middle of
   * a delivery. Such a state cannot be used as a decision checkpoint. */
  copyMatchedState() {
    if (this.result !== 'possible' || !this.witness ||
        this.witness.normalized.length !== this.evidence.normalized.length) return;
    return structuredClone(this.witness.state);
  }
}
