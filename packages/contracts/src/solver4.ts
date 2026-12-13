import type { Observation, Observer } from './game.js';
import type { CandidateClause, CandidateLiteral } from './candidate-relations.js';

export interface Solver4Dependency {
  kind: 'record' | 'assumption' | 'rules' | 'domain' | 'coverage' | 'conclusion';
  id: string;
  /** External dependencies are matched by value, not by arrival order. */
  version?: string;
}
export interface Solver4RuleReference {
  digest: string;
  kind: 'identity' | 'character' | 'plot' | 'module' | 'incident' | 'setup';
  owner: string;
  path: string;
}
export interface Solver4Branch {
  id: string;
  y: string;
  x: string[];
  domains: Record<string, string[]>;
  /** Native factors are evaluated by the existing ConstraintStore, not a new rule language. */
  factors: { name: string; inputs: string[]; program?: unknown; origin?: unknown }[];
}
export type Solver4Proposition =
  // Bound initial domains and native relations, without an execution proof journal.
  | { kind: 'baseline'; ordinal: number; through: 0 }
  // Proof provenance for S[n] = solve(S[n-1], announcement group n), not a game rule.
  | { kind: 'step'; ordinal: number; through: number; previous?: string }
  | {
      kind: 'factor';
      profile: string;
      hypotheses: CandidateLiteral[];
      name: string;
      program: unknown;
      inputs: Record<string, string[]>;
      outputs: Record<string, string[]>;
      consistent: boolean;
    }
  | { kind: 'candidate'; key: string; value: string; judgment: 'certain' | 'excluded' }
  | { kind: 'relation'; branches: Solver4Branch[]; clauses: CandidateClause[] }
  | { kind: 'contradiction' };
export interface Solver4Support {
  id: string;
  conclusion: string;
  dependencies: Solver4Dependency[];
  /** References into the native rule dependency inventory, shared between supports. */
  rules: string[];
  /** Actual structured deduction instances, distinct from native rule references. */
  inferences?: string[];
  binding: {
    observer: Observer;
    through: number;
    window?: Pick<Observation, 'loop' | 'day' | 'phase'>;
    producer: 'setup' | 'disclosure' | 'settlement' | 'projection';
    subjects: string[];
    records?: number[];
    choices?: { record: number; values: Record<string, unknown> }[];
  };
  valid: boolean;
}
export interface Solver4Conclusion {
  id: string;
  proposition: Solver4Proposition;
  /** A branch-local assertion must never become an unconditional assertion. */
  when: CandidateLiteral[];
  supports: string[];
  active: boolean;
}
export interface Solver4Coverage {
  /** Finite consistency checks, separate from native history coverage. Finished
   * means the scheduled checks stopped, not that a full history exists. */
  joint?: { status: 'pending' | 'finished' | 'limited'; pending: number; unknown: number; work: number; exclusions: number };
  /** Pending computation is distinct from an unsupported historical condition. */
  canRefine?: boolean;
  through: number;
  status: 'complete' | 'local' | 'partial';
  reasons: string[];
  /** These certificates are distinct from ordinary field reads. */
  closedWindows: number[];
  completeRosterUnderAssumptions: boolean;
  exhaustiveSources: boolean;
  /** Explicit gaps; a native declaration alone is not structured inference. */
  unstructuredFactors?: string[];
  rosterBasis?: 'public-roster' | 'observed-characters';
  pendingArrivalCharacters?: string[];
}

/** A source is an alternative in one joint rule branch, never an unconditional
 * assertion about the identity of its owner. Unknown premises stay unresolved. */
export interface Solver4SourceTrace {
  observation: number;
  field: string;
  profile?: string;
  sourceRules: string[];
  owner?: string;
  status: 'possible' | 'excluded' | 'unresolved';
  reason: string;
  gate?: string;
  requires: { key: string; value: string }[];
}
export interface Solver4View {
  observer: Observer;
  through: number;
  /** consistent means not refuted; it is not an existence certificate. */
  status: 'consistent' | 'contradiction';
  candidates: Record<string, Record<string, 'possible' | 'certain' | 'excluded'>>;
  relations: Solver4Conclusion[];
  conclusions: Solver4Conclusion[];
  supports: Solver4Support[];
  coverage: Solver4Coverage;
  assumptions: { id: string; version: string }[];
  stats: {
    transactions: number;
    rebuilds: number;
    reusedConclusions: number;
    reusedComponents?: number;
  };
}
