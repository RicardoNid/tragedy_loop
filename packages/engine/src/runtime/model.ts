import { copyStateValue, filterStateKeys } from './state-copy.js';
import { isImmutableData } from './immutable-data.js';
import type { Settlement } from './settlement.js';
import type {
  Actor,
  Area,
  Board,
  CardKind,
  Choice,
  Counters,
  Decision,
  GameSetup,
  Module,
  Observation,
  Phase,
} from '../../../contracts/src/game.js';

export const BOARDS: Board[] = ['hospital', 'shrine', 'city', 'school'];
export const COUNTERS = ['goodwill', 'paranoia', 'intrigue', 'guard', 'hope', 'despair'] as const;
export const zeroCounters = (): Counters => ({
  goodwill: 0,
  paranoia: 0,
  intrigue: 0,
  guard: 0,
  hope: 0,
  despair: 0,
});
export interface CharacterDefinition extends CharacterTraits {
  name: string;
  source: string;
  initial: Area[];
  forbidden: Board[];
  paranoia: number;
  attributes: string[];
  abilities: Ability[];
  supported: boolean;
}
export interface IdentityDefinition extends IdentityTraits {
  name: string;
  source: string;
  max?: number;
  ignore?: 'optional' | 'mandatory';
  puppet?: boolean;
  immortal?: boolean;
  abilities: Ability[];
  supported: boolean;
}
export interface PlotDefinition {
  name: string;
  source: string;
  type: 'Y' | 'X';
  identities: Record<string, number>;
  pair?: [string, string];
  abilities: Ability[];
  supported: boolean;
}
export interface IncidentDefinition {
  afterIncidentSteps?: Step[];
  name: string;
  source: string;
  steps: Step[];
  supported: boolean;
  thresholdOffset?: number;
  thresholdCounter?: 'goodwill' | 'intrigue';
  exGain?: number;
  crowdThreshold?: number;
}
export interface AbilityAreaRule {
  actor: Actor;
  modes: ('actual' | 'territory')[];
  publicMarker: 'territory';
  selection: 'before-declaration' | 'first-step';
}
export type IncidentAreaMode = 'actual' | 'diagonal' | 'clockwise';
export interface IncidentBehavior {
  execution?: 'cancel' | 'repeat' | 'proxy';
  privateTrigger?: boolean;
  maySuppress?: boolean;
  totalThreshold?: boolean;
  thresholdMultiplier?: number;
}
export interface CharacterTraits {
  /** Configuration declarations. These are not phase abilities or effects. */
  construction?: CharacterConstruction;
  /** Always-effective identity; the configured identity is retained for replacement/reveal rules. */
  fixedIdentity?: string;
  incident?: IncidentBehavior;
  loopShrineIntrigue?: true;
  mastermindGoodwill?: { ability?: string; minimum: number; overrideThreshold?: number };
  mandatoryFirstMastermindAbility?: true;
  forbiddenInitial?: 'civilian' | 'ignores-goodwill';
  abilityArea?: AbilityAreaRule;
  incidentAreaFromBase?: IncidentAreaMode;
  protects?: { characters: string[]; selectedTargetFlag: string };
}
export interface CharacterConstruction {
  allocation?: 'copy-other' | 'outside-selected-pool';
  forbiddenIdentities?: string[];
  singleFaceOnly?: boolean;
  replacementOnly?: boolean;
  initialArea?: 'any-board';
  arrival?: { parameter: 'enterDay' | 'enterLoop'; maximum: 'days' | 'loops';
    timing: 'day-start' | 'loop-start'; absentAtPreparation: boolean };
  parameter?: { key: 'x'; minimum: number; maximum?: number };
  replacement?: { character: string; idSuffix: string; area: Area; paranoiaLimit: number };
}
export interface IdentityTraits {
  /** Script construction, not an activation-time effect. Paired identities are exempt. */
  culpritRequirement?: 'required' | 'forbidden';
  /** Explicit coverage declaration for the ordinary public incident trigger model. */
  ordinaryIncidentTrigger?: true;
  /** On actual death, each living holder of this identity receives the amount. */
  partnerReaction?: { survivor: string; paranoia: number };
  baseIncidentArea?: IncidentAreaMode;
  sameAreaIncidentTrigger?: Condition;
  /** Mandatory incident qualification; $self owns the ability, $target is
   * the prospective culprit. Area selection follows Character.abilityArea. */
  sameAreaIncidentSuppression?: Condition;
}
export interface RulePack {
  setupRules: {
    xSlots: 1 | 2;
    optionalQuota: string;
    civilian?: string;
    anniversaryConversion?: { from: string; to: string };
    requirements?: { plot: string; character?: string; incident?: string; alternateY?: boolean }[];
    extraIdentity?: { plot: string; unlessIdentity: string; choices: string[] }[];
    oppositeAttributes?: { plot: string; identities: [string, string]; groups: [string[], string[]]; except: string[] }[];
    attribute?: { plot: string; identity: string; attribute: string; except: string };
    attributes?: { plot: string; identities: string[]; attribute: string; except: string }[];
  };
  moduleAbilities: { owner: string; ability: Ability }[];
  schema: 1;
  semanticVersion: string;
  digest: string;
  module: Module;
  anniversary: boolean;
  characters: Record<string, CharacterDefinition>;
  identities: Record<string, IdentityDefinition>;
  plots: Record<string, PlotDefinition>;
  incidents: Record<string, IncidentDefinition>;
}
export type Ref = string;
export interface Selector {
  kind: 'alive' | 'dead' | 'cards' | 'boards' | 'alive-or-boards';
  where?: Condition;
}
export type Value =
  | number
  | string
  | boolean
  | null
  | { ref: string }
  | {
      field:
        | 'area'
        | 'initialArea'
        | 'identity'
        | 'character'
        | 'status'
        | 'paranoiaLimit'
        | 'rawTotal'
        | 'kinds';
      target: Ref;
    }
  | { counter: keyof Counters; target: Ref; raw?: boolean }
  | { game: 'loop' | 'day' | 'days' | 'loops' | 'ex' | 'world' }
  | { gameFlag: string }
  | { count: Selector }
  | { sum: Selector; value: Value }
  | { op: 'add' | 'subtract' | 'min' | 'max'; args: Value[] };
export type Condition =
  | boolean
  | { cmp: 'eq' | 'ne' | 'ge' | 'gt' | 'le' | 'lt'; left: Value; right: Value }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { attribute: string; target: Ref }
  | { hasAbility: string; target: Ref }
  | { flag: string; target?: Ref }
  | { incidentOccurred: string };
export interface ChoiceSpec {
  key: string;
  actor?: Actor | 'captain' | `$${string}`;
  options: string[] | Selector;
  optional?: boolean;
  allowEmpty?: boolean;
}
export type Effect =
  | { op: 'counter'; target: Ref; counter: keyof Counters | '$counter'; amount: Value }
  | { op: 'clear'; target: Ref; counter?: keyof Counters }
  | { op: 'kill' | 'revive' | 'remove' | 'reveal-identity'; target: Ref }
  | { op: 'move'; target: Ref; area: Ref }
  | { op: 'move-corpse'; target: Ref; area: Ref }
  | { op: 'flag'; key: string; target?: Ref; value?: string }
  | {
      op: 'schedule';
      timing: Phase;
      day: Value;
      effects: Effect[];
      target?: Ref;
      loop?: Value;
      onlyIfMoved?: Ref;
    }
  | { op: 'protect-protagonists' | 'protagonist-death' | 'fail' | 'end-loop' }
  | { op: 'world-move' }
  | { op: 'grant'; side: 'mastermind' | 'protagonists'; card: 'hope+1' | 'despair+1' }
  | { op: 'ex'; amount: Value }
  | { op: 'reveal-rule'; rule: Ref }
  | { op: 'reveal-culprit'; day: Ref }
  | { op: 'recover-card'; card: Ref }
  | { op: 'transfer'; from: Ref; to: Ref; counter: Ref }
  | { op: 'replace'; target: Ref; from: keyof Counters; to: keyof Counters }
  | { op: 'place'; target: Ref; area: Ref }
  | { op: 'curse'; target: Ref; id?: string }
  | { op: 'same-identity'; target: Ref }
  | { op: 'invoke-goodwill'; target: Ref; ability: Ref }
  | { op: 'invoke-incident'; name: Ref; culprit: Ref }
  | { op: 'when'; condition: Condition; effects: Effect[] }
  | { op: 'each'; selector: Selector; effects: Effect[] };
export interface Step {
  choices?: ChoiceSpec[];
  effects: Effect[];
  condition?: Condition;
  moveOthersFromEffectiveArea?: boolean;
}
export interface Ability {
  id: string;
  source: string;
  timing: Phase | 'death' | 'incident-completed' | 'goodwill-completed';
  mandatory?: boolean;
  threshold?: number;
  cannotRefuse?: boolean;
  loopLimit?: number;
  sharedKey?: string;
  declarationArea?: string;
  condition?: Condition;
  steps: Step[];
}
/** Shared rule representation; interpreters remain independent. */
export type ProgramKind = 'identity' | 'character' | 'plot' | 'module' | 'incident';
export interface RuleProgram {
  owner: string;
  kind: ProgramKind;
  source: string;
  id: string;
  timing: Ability['timing'];
  activation: 'mandatory' | 'optional' | 'incident';
  ability: Ability;
  /** Derived opcode inventory, never a second effect definition. */
  effects: string[];
}
export interface CharacterState {
  id: string;
  character: string;
  initialIdentity: string;
  identity: string;
  area: Area;
  initialArea: Area;
  status: 'alive' | 'dead' | 'removed' | 'absent';
  counters: Counters;
  flags: Record<string, string>;
  forbidden: Board[];
  attributes: string[];
  paranoiaLimit: number;
  revealed: boolean;
}
export interface Card {
  id: string;
  owner: Actor;
  kind: CardKind;
  once: boolean;
  status: 'hand' | 'set' | 'used' | 'removed';
}
export interface Frame {
  id: string;
  source: string;
  owner: string;
  actor: Actor;
  kind: 'ability' | 'incident' | 'mandatory';
  steps: Step[];
  step: number;
  choices: Record<string, string>;
  bound: Record<string, string>;
  ability?: Ability;
  incident?: string;
  occurrence?: boolean;
  nestedIncident?: boolean;
  /** Transform the current position at each step, preserving the mode chosen for the event. */
  incidentAreaModes?: Record<string, IncidentAreaMode[]>;
  /** Saved frames from earlier versions stored absolute boards. */
  incidentAreas?: Record<string, Area>;
  /** Mandatory cleanup can run after a latched loop end. */
  cleanup: boolean;
  awaiting?: string[];
}
export interface BatchWork {
  /** Effects already published; completion and reaction sources remain due. */
  settled?: Settlement;
  frames: Frame[];
  snapshot: ResolutionSnapshot;
}
export interface ResolutionSnapshot {
  characters: Record<string, CharacterState>;
  boards: Record<Board, number>;
  ex: number;
}
export interface EngineState {
  /** Public projection held while the mastermind resolves a phase privately. */
  announcementHold?: {
    snapshot: Pick<EngineState, 'characters' | 'boards' | 'ex' | 'curses' | 'll' | 'appeared' | 'publicTerritory' | 'cards' | 'placements'>;
    publicLength: number;
    protagonistLength: number;
  };
  schema: 1;
  ruleDigest: string;
  setup: GameSetup;
  revision: number;
  loop: number;
  day: number;
  phase: Phase;
  phaseEntered: boolean;
  captain: 'p0' | 'p1' | 'p2';
  characters: Record<string, CharacterState>;
  boards: Record<Board, number>;
  ex: number;
  cards: Card[];
  placements: { card: string; target: string; owner?: Actor }[];
  failed: boolean;
  protagonistDead: boolean;
  endRequested: boolean;
  protected: boolean;
  flags: Record<string, string>;
  uses: Record<string, number>;
  previousLoop: ResolutionSnapshot | null;
  incidents: { loop: number; day: number; name: string; publicName: string; culprit: string }[];
  revealedIdentities: { character: string; identity: string; loop: number }[];
  appeared: string[];
  publicTerritory?: Board;
  frames: Frame[];
  batch: BatchWork | null;
  pending: Decision | null;
  refusal: Frame | null;
  winner?: 'mastermind' | 'protagonists' | 'p0' | 'p1' | 'p2';
  winners?: Actor[];
  latchedWinner?: 'p0' | 'p1' | 'p2';
  ll?: {
    roles: Record<'p0' | 'p1' | 'p2', 'A' | 'B' | 'C'>;
    communicated: string[];
    died: string[];
    finalTraitorsDisabled: boolean;
    finalEligible?: ('p0' | 'p1' | 'p2')[];
    cAnswered?: boolean;
  };
  observations: Record<'public' | 'protagonists' | 'mastermind', Observation[]>;
  audit: { kind: string; data: unknown }[];
  choices: { actor: Actor; decisionId: string; choice: Choice }[];
  /** Complete receipt contents, not only ID, are retained for safe retries. */
  receipts: Record<string, { command: string; revision: number }>;
  serial: number;
  diagnostic?: string;
  delayed?: { loop: number; day: number; timing: Phase; effects: Effect[]; env: Environment }[];
  curses?: { id: string; target: string }[];
}
export interface Diagnostic {
  code: string;
  path: string;
  message: string;
}
export type Environment = Record<string, string>;
export const clone = copyStateValue;
/** Internal working copy. Completed log entries are read-only; each branch owns its arrays. */
export function forkWorkingState(state: EngineState): EngineState {
  // Copy stored fields without evaluating them. Object rest/spread would read
  // every root field and select unrelated retained serials, queues and flags.
  const result = clone(filterStateKeys(state as unknown as Record<string, unknown>,
    key => !['observations', 'choices', 'receipts', 'audit'].includes(key))) as unknown as EngineState;
  result.observations = {
    public: state.observations.public.slice(),
    protagonists: state.observations.protagonists.slice(),
    mastermind: state.observations.mastermind.slice(),
  };
  result.choices = state.choices.slice();
  result.receipts = { ...state.receipts };
  result.audit = state.audit.slice();
  return result;
}
const immutableCanonical = new WeakMap<object, string>();
export function canonical(value: unknown): string {
  if (value !== null && typeof value === 'object' && isImmutableData(value)) {
    const cached = immutableCanonical.get(value);
    if (cached !== undefined) return cached;
    const encoded = canonicalBody(value);
    immutableCanonical.set(value, encoded);
    return encoded;
  }
  return canonicalBody(value);
}
function canonicalBody(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
