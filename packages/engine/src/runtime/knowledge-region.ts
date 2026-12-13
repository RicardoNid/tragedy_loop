import type { PlayerView } from '../../../contracts/src/game.js';
import type { Condition, Value } from './model.js';
import type { PublicContext } from './knowledge-conditions.js';

type Character = PlayerView['characters'][number];
const field = (v: Value, target: string) =>
  v !== null && typeof v === 'object' && 'field' in v && v.field === 'area' && v.target === target;
const ref = (v: Value, target: string) =>
  v !== null && typeof v === 'object' && 'ref' in v && v.ref === target;

/** A snapshot-local index, derived from native selector conditions. Unsupported
 * predicates keep using the ordinary evaluator, including unknown/private state. */
export class PublicRegionIndex {
  readonly alive: Character[] = [];
  private readonly regions = new Map<string, Character[]>();
  private readonly others = new Map<string, Character[]>();
  private readonly order = new Map<string, number>();
  private readonly plans = new WeakMap<object, { excludeOwner: boolean } | null>();
  constructor(private readonly characters: PublicContext['characters']) {
    for (const actor of characters.values()) {
      if (actor.status !== 'alive') continue;
      this.alive.push(actor);
      this.order.set(actor.id, this.alive.length - 1);
      const region = this.regions.get(actor.area) ?? [];
      region.push(actor);
      this.regions.set(actor.area, region);
    }
  }
  private plan(where: Condition | undefined) {
    if (!where || typeof where !== 'object') return null;
    if (this.plans.has(where)) return this.plans.get(where)!;
    let sameArea = false,
      excludeOwner = false;
    const visit = (condition: Condition): boolean => {
      if (condition === true) return true;
      if (typeof condition !== 'object') return false;
      if ('all' in condition) return condition.all.every(visit);
      if (!('cmp' in condition)) return false;
      const { left, right } = condition;
      if (
        condition.cmp === 'eq' &&
        ((field(left, '$it') && field(right, '$self')) ||
          (field(right, '$it') && field(left, '$self')))
      ) {
        sameArea = true;
        return true;
      }
      if (
        condition.cmp === 'ne' &&
        ((ref(left, '$it') && ref(right, '$self')) || (ref(right, '$it') && ref(left, '$self')))
      ) {
        excludeOwner = true;
        return true;
      }
      return false;
    };
    const plan = visit(where) && sameArea ? { excludeOwner } : null;
    this.plans.set(where, plan);
    return plan;
  }
  private selection(where: Condition | undefined, context: PublicContext) {
    if (
      context.characters !== this.characters ||
      context.staticOnly ||
      (context.virtualArea && !context.effectiveArea) ||
      !context.owner
    )
      return undefined;
    const plan = this.plan(where);
    if (!plan) return undefined;
    const owner = this.characters.get(context.owner);
    if (!owner) return undefined;
    const area = context.effectiveArea ?? owner.area;
    const region = this.regions.get(area) ?? [];
    return { plan, owner, region, area };
  }
  count(where: Condition | undefined, context: PublicContext): number | undefined {
    const selection = this.selection(where, context);
    if (!selection) return undefined;
    const { plan, owner, region, area } = selection;
    // Counting must not materialize a target list for every crowded-area actor.
    return region.length - (owner.status === 'alive' && owner.area === area ? 1 : 0)
      + (!plan.excludeOwner && owner.status === 'alive' ? 1 : 0);
  }
  select(where: Condition | undefined, context: PublicContext): readonly Character[] | undefined {
    const selection = this.selection(where, context);
    if (!selection) return undefined;
    const { plan, owner, region, area } = selection;
    if (!plan.excludeOwner && owner.area === area) return region;
    const key = JSON.stringify([owner.id, area, plan.excludeOwner]);
    let others = this.others.get(key);
    if (!others) {
      others = region.filter((actor) => actor.id !== owner.id);
      // The native area override also applies when $it resolves to $self.
      if (!plan.excludeOwner && owner.status === 'alive') {
        others.push(owner);
        others.sort((a, b) => this.order.get(a.id)! - this.order.get(b.id)!);
      }
      this.others.set(key, others);
    }
    return others;
  }
}
