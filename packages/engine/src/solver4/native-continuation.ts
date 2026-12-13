import type { Actor, Choice, Observation, PlayerView } from '../../../contracts/src/game.js';
import { advance, drive, optionalSourceActions, resolveOptionalIntent } from '../runtime/engine.js';
import { canElidePrivateAdvance } from '../runtime/continuation.js';
import {
  currentIdentityInput,
  currentIdentity,
  incidentLimitCeiling,
} from '../runtime/expressions.js';
import { assignDerivedValue } from '../runtime/state-copy.js';
import { canonical, clone, type EngineState, type RulePack } from '../runtime/model.js';
import { normalizeHistory } from '../runtime/observation-history.js';
import { matchesPlayerObservation } from '../runtime/knowledge-history.js';
import { enumerateChoices } from '../runtime/replay.js';
import {
  baseIdentity,
  shownIdentity,
  publicRoster,
  type Profile,
} from '../runtime/knowledge-domain.js';
import { initialState } from '../runtime/setup.js';
import type { ConstraintStore } from '../runtime/knowledge-constraints.js';
import type { ConstraintProgram } from '../runtime/knowledge-program.js';
import { NativeValues, NativeDemand, NativeWorkLimit } from './native-values.js';
import { immutableData } from '../runtime/immutable-data.js';

type OptionalAction = Choice | { kind: 'automatic' } | { kind: 'private-advance' };
interface Branch {
  state: EngineState;
  store: ConstraintStore;
  matched: number;
  action?: { actor: Actor; choice: OptionalAction };
  tried?: Set<string>;
}
class NativeOptionalWindow extends Error {
  constructor(
    readonly state: EngineState,
    readonly actor: Actor,
  ) {
    super('native optional window');
  }
}
export interface NativeContinuationResult {
  status: 'complete' | 'partial';
  work: number;
  branches: number;
  relation: Extract<ConstraintProgram, { kind: 'alternatives' }>;
  firstMismatch?: { index: number; expected: string; actual: string };
}
/** Symbolic continuation of already established native rule state. Only native
 * control-flow results and legal decisions branch. Unread setup identities
 * remain domains; no configurations()/complete script generator is used.
 * Every saved branch retains flags, usage, queued reactions and previous-loop
 * state, so later evidence must share the same historical explanation. */
export class NativeContinuation {
  readonly values = new NativeValues();
  private frontier: Branch[];
  private suspended: Branch[] = [];
  private evidence: Observation[] = [];
  private expected: string[] = [];
  private readonly keys: string[];
  private readonly initialLength: number;
  private firstMismatch?: NativeContinuationResult['firstMismatch'];
  constructor(
    readonly pack: RulePack,
    root: EngineState,
    profile: Profile,
    readonly audience: keyof EngineState['observations'] = 'protagonists',
  ) {
    const store = profile.store.clone({ checks: 0, removed: 0, branches: 0 });
    this.keys = [...store.domains.keys()];
    this.initialLength = root.observations[audience].length;
    this.frontier = [{ state: this.values.object(root), store, matched: 0 }];
  }
  /** Bind a public-position root to candidate fields. Forward setup declarations
   * still determine fixed identities and replacement sharing. */
  bindIdentities(opening: PlayerView) {
    for (const branch of this.frontier) {
      const state = branch.state;
      for (const c of Object.values(state.characters)) {
        const original = (opening.roster ?? opening.characters).find(
          (o) =>
            o.id +
              (this.pack.characters[o.character]?.construction?.replacement?.idSuffix ?? '\0') ===
            c.id,
        );
        const key = 'identity:' + (original?.id ?? c.id);
        if (!branch.store.domains.has(key)) continue;
        c.initialIdentity = this.values.variable(key, shownIdentity) as string;
        c.identity =
          this.pack.characters[c.character]?.fixedIdentity ??
          (this.values.variable(key, shownIdentity) as string);
        const config = state.setup.characters.find((t) => t.id === c.id);
        if (config) config.identity = this.values.variable(key, baseIdentity) as string;
        assignDerivedValue(
          currentIdentityInput(state, c.id),
          c,
          'identity',
          (snapshot) => currentIdentity(snapshot, c.id),
          'current-identity:' + c.id,
        );
      }
    }
  }
  bindParameters(opening: PlayerView, profile: Profile, history: Observation[]) {
    for (const b of this.frontier)
      for (const config of b.state.setup.characters)
        if (this.pack.characters[config.character]?.construction?.parameter) {
          const key = '@parameter:' + config.id;
          b.store.domains.set(
            key,
            new Set(nativeParameterPartition(this.pack, opening, profile, history)),
          );
          config.x = this.values.variable(
            key,
            (v) => (JSON.parse(v) as { min: number }).min,
          ) as number;
          b.state.characters[config.id]!.paranoiaLimit = this.values.variable(
            key,
            (v) => (JSON.parse(v) as { min: number }).min,
          ) as number;
        }
  }
  static opening(pack: RulePack, opening: PlayerView, profile: Profile, history: Observation[]) {
    const state = initialState(pack, {
      module: pack.module,
      anniversary: pack.anniversary,
      y: profile.y,
      x: profile.x,
      captain: opening.captain,
      loops: opening.loops,
      days: opening.days,
      discussion: opening.discussionAllowed ? 'allowed' : 'between-loops',
      characters: publicRoster(pack, opening).map((c) => ({
        id: c.id,
        character: c.character,
        identity: '平民',
        initialArea: c.area,
      })),
      incidents: opening.incidents.map((e) => ({
        day: e.day,
        name: e.name,
        publicName: e.name,
        culprit: '',
      })),
    });
    for (const c of publicRoster(pack, opening)) Object.assign(state.characters[c.id]!, clone(c));
    state.phase = 'briefing';
    state.phaseEntered = false;
    const search = new NativeContinuation(pack, state, profile);
    search.bindIdentities(opening);
    search.bindParameters(opening, profile, history);
    for (const b of search.frontier) {
      const root = b.state;
      for (const config of root.setup.characters) {
        const character = root.characters[config.id]!;
        const bind = (
          field: 'initialArea' | 'enterDay' | 'enterLoop' | 'copiedFrom' | 'territory',
          prefix: string,
          numeric = false,
        ) => {
          const key = prefix + ':' + config.id;
          if (b.store.domains.has(key))
            Reflect.set(config, field, search.values.variable(key, numeric ? Number : (v) => v));
        };
        bind('initialArea', 'area');
        bind('enterDay', 'enterDay', true);
        bind('enterLoop', 'enterLoop', true);
        bind('copiedFrom', 'copy');
        bind('territory', 'territory');
        if (b.store.domains.has('area:' + config.id)) {
          character.initialArea = search.values.variable(
            'area:' + config.id,
          ) as typeof character.area;
          if (!opening.characters.some((c) => c.id === config.id))
            character.area = search.values.variable('area:' + config.id) as typeof character.area;
        }
      }
      for (const incident of root.setup.incidents) {
        incident.name = search.values.variable('event:' + incident.day) as string;
        incident.culprit = search.values.variable('culprit:' + incident.day) as string;
      }
      if (opening.territory) root.publicTerritory = opening.territory;
    }
    return search;
  }
  append(records: Observation[], workLimit = 10000): NativeContinuationResult {
    this.evidence.push(...immutableData(records));
    this.expected = normalizeHistory(this.evidence);
    return this.resume(workLimit);
  }
  resume(workLimit = 10000): NativeContinuationResult {
    if (!Number.isSafeInteger(workLimit) || workLimit < 0)
      throw Error('Invalid native continuation budget');
    const budget = { remaining: workLimit };
    const work = [...this.frontier, ...this.suspended];
    this.frontier = [];
    this.suspended = [];
    while (work.length && budget.remaining > 0) {
      const b = work.pop()!;
      try {
        this.values.run(b.store, budget, () => {
          if (!b.store.propagate()) return;
          const observations = b.state.observations[this.audience].slice(this.initialLength);
          const normalized = normalizeHistory(observations);
          while (b.matched < Math.min(normalized.length, this.expected.length)) {
            if (
              !matchesPlayerObservation(
                normalized,
                this.expected,
                b.matched,
                observations[b.matched]!,
              )
            ) {
              this.firstMismatch ??= {
                index: b.matched,
                expected: this.expected[b.matched]!,
                actual: normalized[b.matched]!,
              };
              return;
            }
            b.matched++;
          }
          if (b.matched === this.expected.length) {
            this.frontier.push(b);
            return;
          }
          if (b.state.diagnostic) {
            this.suspended.push(b);
            return;
          }
          if (b.state.winner) return;
          if (b.action) {
            --budget.remaining;
            const state = clone(b.state);
            if (resolveOptionalIntent(this.pack, state, b.action.actor, b.action.choice))
              work.push({ state, store: b.store.clone(), matched: b.matched });
            return;
          }
          if (b.state.pending) {
            const choices = this.choices(b.state, normalized.length);
            b.tried ??= new Set();
            for (const choice of choices) {
              const signature = canonical(choice);
              if (b.tried.has(signature)) continue;
              if (--budget.remaining < 0) throw new NativeWorkLimit();
              // advance copies its input before applying a choice. Keep the
              // retained root for the next alternative instead of copying twice.
              const state = b.state,
                pending = state.pending!;
              const next = advance(
                this.pack,
                state,
                pending.actor,
                {
                  id: 'native-' + state.revision,
                  expectedRevision: state.revision,
                  decisionId: pending.id,
                  choice,
                },
                0,
              );
              b.tried.add(signature);
              if (next.status !== 'rejected')
                work.push({ state: next.state, store: b.store.clone(), matched: b.matched });
            }
          } else {
            --budget.remaining;
            const state = clone(b.state);
            drive(this.pack, state, 1, {
              optionalStep: (s, actor) => {
                throw new NativeOptionalWindow(s, actor);
              },
            });
            work.push({ state, store: b.store.clone(), matched: b.matched });
          }
        });
      } catch (error) {
        if (error instanceof NativeOptionalWindow) {
          this.values.run(b.store, budget, () => {
            const tail = this.evidence.slice(b.matched);
            const known =
              error.actor !== 'mastermind' &&
              tail.find(
                (o) =>
                  o.type === 'own-choice' &&
                  o.loop === error.state.loop &&
                  o.day === error.state.day &&
                  o.phase === error.state.phase,
              );
            const privateAdvance =
              error.actor === 'mastermind' && canElidePrivateAdvance(this.pack);
            const actions: OptionalAction[] = [
              ...(privateAdvance
                ? [{ kind: 'private-advance' as const }]
                : [{ kind: 'automatic' as const }]),
              ...(known
                ? [known.data.choice as Choice]
                : [
                    ...(!privateAdvance ? [{ kind: 'pass' as const }] : []),
                    ...optionalSourceActions(this.pack, error.state, error.state.phase),
                  ]),
            ];
            for (const choice of actions)
              work.push({
                state: error.state,
                store: b.store.clone(),
                matched: b.matched,
                action: { actor: error.actor, choice },
              });
          });
        } else if (error instanceof NativeDemand) {
          // One branch per *native projection result*. The relation connecting
          // that result to its inputs is already stored in b.store.
          for (const value of b.store.values(error.key)) {
            const store = b.store.clone();
            store.narrow(error.key, [value]);
            work.push({ ...b, store, ...(b.tried ? { tried: new Set(b.tried) } : {}) });
          }
        } else if (error instanceof NativeWorkLimit) {
          this.suspended.push(b);
          break;
        } else throw error;
      }
    }
    this.suspended.push(...work);
    const branches = [...this.frontier, ...this.suspended];
    return {
      status: this.suspended.length ? 'partial' : 'complete',
      work: workLimit - budget.remaining,
      branches: branches.length,
      firstMismatch: this.firstMismatch,
      relation: {
        kind: 'alternatives',
        keys: this.keys,
        branches: branches.map((b) => ({
          domains: Object.fromEntries([...b.store.domains].map(([k, v]) => [k, [...v]])),
          programs: b.store.constraints.flatMap((c) =>
            c.program && c.program.kind !== 'source-support-projection' ? [c.program] : [],
          ),
        })),
      },
    };
  }
  private *choices(state: EngineState, offset: number): Generator<Choice> {
    const pending = state.pending!;
    const tail = this.evidence.slice(offset);
    const known = tail.find(
      (o) =>
        o.type === 'own-choice' &&
        o.loop === state.loop &&
        o.day === state.day &&
        o.phase === state.phase,
    );
    if (pending.actor !== 'mastermind' && known) {
      if (known.data.actor === pending.actor) yield known.data.choice as Choice;
      return;
    }
    if (pending.kind === 'guess') {
      // Only answers already in the observed prefix can constrain candidates.
      const report = tail[0];
      if (
        report?.type === 'identity' &&
        typeof report.data.guess === 'string' &&
        typeof report.data.character === 'string'
      )
        yield { kind: 'guess', character: report.data.character, identity: report.data.guess };
      return;
    }
    if (pending.kind === 'cards') {
      const placement = tail.find(
        (o) =>
          o.type === 'cards' &&
          o.loop === state.loop &&
          o.day === state.day &&
          Array.isArray(o.data.placements) &&
          o.data.placements.every((p) => p.owner === pending.actor),
      );
      if (Array.isArray(placement?.data.placements)) {
        const revealed = tail.find(
          (o) =>
            o.type === 'cards' &&
            o.phase === 'card-resolution' &&
            o.loop === state.loop &&
            o.day === state.day,
        );
        const faces = Array.isArray(revealed?.data.placements) ? revealed.data.placements : [];
        const cards = state.cards.filter((c) => c.owner === pending.actor && c.status === 'hand');
        const targets = placement.data.placements.map((p) => p.target);
        function* visit(
          i: number,
          selected: { card: string; target: string }[],
        ): Generator<Choice> {
          const target = targets[i];
          if (target === undefined) {
            yield { kind: 'cards', placements: selected };
            return;
          }
          const face = faces.find((p) => p.owner === pending.actor && p.target === target)?.kind;
          for (const c of cards)
            if ((!face || c.kind === face) && !selected.some((p) => p.card === c.id))
              yield* visit(i + 1, [...selected, { card: c.id, target }]);
        }
        yield* visit(0, []);
        return;
      }
    }
    yield* enumerateChoices(state);
  }
  retainedStateCount() {
    return this.frontier.length + this.suspended.length;
  }
}

/** FS/BTX's unbounded X is read only as an incident threshold and a single
 * nonnegative goodwill increment. Split at every observed threshold and every
 * observed goodwill difference; integers inside each remaining interval are
 * indistinguishable over this recorded prefix. The final interval is unbounded,
 * not a guessed maximum. New observations rebuild this partition and replay. */
export function nativeParameterPartition(
  pack: RulePack,
  opening: PlayerView,
  profile: Profile,
  history: Observation[],
): string[] {
  const snapshots = [
    ...opening.characters.map((c) => c.counters),
    ...history.flatMap((o) =>
      o.type === 'character' && o.data.counters && typeof o.data.counters === 'object'
        ? [o.data.counters as PlayerView['characters'][number]['counters']]
        : [],
    ),
  ];
  const cuts = new Set<number>([0]);
  const goodwill = new Set(snapshots.map((c) => c.goodwill));
  for (const a of goodwill) for (const b of goodwill) if (a >= b) cuts.add(a - b);
  for (const counters of snapshots)
    for (const name of Object.keys(pack.incidents))
      for (const identity of Object.keys(pack.identities)) {
        const n = incidentLimitCeiling(
          pack,
          name,
          '仙人',
          identity,
          counters,
          0,
          profile.y,
          profile.x,
          false,
        );
        if (Number.isSafeInteger(n) && n >= 0) cuts.add(n);
      }
  const values: string[] = [];
  let cursor = 0;
  for (const n of [...cuts].sort((a, b) => a - b)) {
    if (cursor < n) values.push(JSON.stringify({ min: cursor, max: n - 1 }));
    values.push(JSON.stringify({ min: n, max: n }));
    cursor = n + 1;
  }
  if (Number.isSafeInteger(cursor)) values.push(JSON.stringify({ min: cursor, max: 'unbounded' }));
  return values;
}
