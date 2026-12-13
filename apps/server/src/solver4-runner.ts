import { awaitingFirstPlacement } from '../../../packages/contracts/src/game.js';
import {
  pendingSolver4,
  awaitingCardReveal,
  deferredSolver4,
  type Solver4ReviewInput,
  type Solver4ReviewView,
} from '../../../packages/contracts/src/solver4-review.js';
import { compileOfficial } from '../../../packages/content/src/official/compile.js';
import { Solver4 } from '../../../packages/engine/src/solver4/index.js';
import type { Deduction } from '../../../packages/engine/src/solver4/compiler.js';
import { nativeRecordRelations, setupRelationText } from './solver4-display.js';

/** Scheduling/transport adapter only: all deductions stay inside the unchanged Solver4. */
export class ReviewSolver4 {
  private solver?: Solver4;
  private revision = -1;
  private latest = pendingSolver4(-1);
  private setup?: Extract<Deduction, { kind: 'setup' }>;
  private rosterVersion = '';
  private input?: Solver4ReviewInput;
  private sourceRules?: Solver4ReviewView['sourceRules'];
  update(input: Solver4ReviewInput) {
    if (input.current.revision < this.revision) return this.latest;
    this.revision = input.current.revision;
    if (awaitingFirstPlacement(input.current))
      return (this.latest = pendingSolver4(this.revision, 'waiting'));
    if (!['FS', 'BTX'].includes(input.opening.module))
      return (this.latest = pendingSolver4(this.revision, 'unsupported'));
    if (awaitingCardReveal(input.current))
      return (this.latest = deferredSolver4(this.revision, this.latest));
    this.solver ??= new Solver4(
      compileOfficial(input.opening.module, input.opening.anniversary),
      input.opening,
      'protagonists',
      { nativeWorkLimit: 0 },
    );
    this.solver.update(input.current);
    this.input = input;
    return this.publish(this.solver.snapshot());
  }
  // A native step can read several symbolic values before it can commit. One
  // unit per profile repeatedly interrupts that same step without advancing.
  // Keep a real per-profile slice even when many plot combinations are active.
  refine(work = Math.max(4096, 64 * (this.latest.relation?.branches.length ?? 1))) {
    if (this.latest.status !== 'partial' || !this.solver) return this.latest;
    return this.publish(this.solver.refine(work));
  }
  private publish(snapshot: ReturnType<Solver4['snapshot']>): Solver4ReviewView {
    const sourceTrace = this.solver!.sourceTrace();
    const sourceIds = new Set(sourceTrace.flatMap(r => r.sourceRules));
    if (sourceIds.size) this.sourceRules ??= Object.fromEntries(this.solver!.sourceRules().map(r => [r.id, {
      owner: r.reference.owner, path: r.reference.path, evidence: r.evidence,
      deity: r.arrival.deity.affected, transferStudent: r.arrival.transferStudent.affected,
    }]));
    const rosterVersion = snapshot.assumptions.find((a) => a.id === 'roster')?.version ?? '';
    if (!this.setup || rosterVersion !== this.rosterVersion) {
      this.setup = this.solver!.inferenceRules()
        .map((i) => i.rule)
        .filter((r): r is Extract<Deduction, { kind: 'setup' }> => r.kind === 'setup')
        .at(-1);
      this.rosterVersion = rosterVersion;
    }
    const latest = snapshot.relations.at(-1)?.proposition;
    const relation =
      latest?.kind === 'relation'
        ? {
            ...latest,
            branches: latest.branches.map((b) => ({
              ...b,
              factors: b.factors.map(({ name, inputs, program }) => ({ name, inputs, program })),
            })),
          }
        : undefined;
    this.latest = {
      revision: this.revision,
      through: snapshot.through,
      status:
        snapshot.status === 'contradiction'
          ? 'contradiction'
          : snapshot.coverage.canRefine
            ? 'partial'
            : 'ready',
      candidates: snapshot.candidates,
      message: !snapshot.coverage.canRefine && snapshot.coverage.status === 'partial' && snapshot.status !== 'contradiction'
        ? '已更新；部分历史条件仍未覆盖，保留尚未排除的候选。' : undefined,
      joint: snapshot.coverage.joint,
      sourceTrace,
      sourceRules: Object.fromEntries([...sourceIds].flatMap(id => this.sourceRules![id] ? [[id, this.sourceRules![id]]] : [])),
      rosterBasis: snapshot.coverage.rosterBasis,
      pendingArrivalCharacters: snapshot.coverage.pendingArrivalCharacters,
      relation,
      setupRelations: this.setup
        ? setupRelationText(
            this.setup,
            snapshot.candidates,
            this.input!.current.roster ?? this.input!.current.characters,
          )
        : [],
      recordRelations:
        relation && this.setup
          ? [
              ...relation.clauses,
              ...nativeRecordRelations(
                relation,
                this.setup,
                snapshot.candidates,
                this.input!.current.observations.slice(0, snapshot.through),
              ),
            ]
          : [],
    };
    return this.latest;
  }
}
