import type { Observation, PlayerView } from '../../../contracts/src/game.js';
import { incidentThresholdMet } from './expressions.js';
import { configuredIdentityKey, effectiveIdentity, NativeConditionCompiler, type Term } from './knowledge-native-condition.js';
import type { PublicContext } from './knowledge-conditions.js';
import { possibleForms, type Profile } from './knowledge-domain.js';
import type { ChoiceSpec, RulePack } from './model.js';
import { sourceRuleId } from './source-rules.js';

/** Compile the forward suppression Condition and abilityArea declaration into
 * ordinary bound tables. Every source at this incident window shares its one
 * area ChoiceSpec. Neither the owner nor the event culprit is moved. */
export class IncidentSuppression {
  private readonly c: NativeConditionCompiler;
  private readonly roles = new Map<string, Term>();
  private readonly areas = new Map<string, Term>();
  private readonly suppression = new Map<string, Term>();
  private readonly inputs = new Map<string, Term>();
  private livingProphet?: Term;
  readonly sourceRules: string[];
  private readonly definitions;
  constructor(private readonly pack: RulePack, private readonly p: Profile,
    private readonly opening: PlayerView, private readonly context: PublicContext,
    private readonly o: Observation) {
    this.definitions = Object.values(pack.identities).filter(d => d.sameAreaIncidentSuppression !== undefined);
    this.sourceRules = [
      ...this.definitions.map(d => sourceRuleId('identity', d.name, '/sameAreaIncidentSuppression')),
      ...[...context.characters.values()].flatMap(actor => pack.characters[actor.character]?.abilityArea ?
        [sourceRuleId('character', actor.character, '/abilityArea')] : []),
    ];
    this.c = new NativeConditionCompiler(p, context, opening, `incident-qualification:${o.sequence}`, {
      kind: 'native-incident-suppression', sourceRules: this.sourceRules,
      conditions: this.definitions.map(d => ({ owner: d.name, condition: d.sameAreaIncidentSuppression })),
      areaDeclarations: [...context.characters.values()].flatMap(actor => {
        const rule = pack.characters[actor.character]?.abilityArea;
        return rule ? [{ owner: actor.id, rule, choice: this.areaChoice(actor.id, rule) }] : [];
      }), binding: { observation: o.sequence, clock: context.clock, characters: [...context.characters.values()] },
    });
  }
  private areaChoice(id: string, rule: NonNullable<RulePack['characters'][string]['abilityArea']>): ChoiceSpec {
    return { key: `incident-trigger-area:${this.o.loop}:${this.o.day}:${id}`, actor: rule.actor, options: rule.modes };
  }
  private role(id: string): Term {
    const prior = this.roles.get(id); if (prior) return prior;
    const actor = this.context.characters.get(id)!, key = configuredIdentityKey(this.pack, this.opening, id);
    const fixed = this.pack.characters[actor.character]?.fixedIdentity;
    // Fixed effective identity does not constrain the inherited configuration.
    const result = this.c.alternatives(key, slot => fixed
      ? [effectiveIdentity(this.pack, this.p, actor, slot, this.context.ex)]
      : possibleForms(this.p, slot, this.context.ex));
    this.roles.set(id, result); return result;
  }
  private area(id: string): Term {
    const prior = this.areas.get(id); if (prior) return prior;
    const actor = this.context.characters.get(id)!, rule = this.pack.characters[actor.character]?.abilityArea;
    let result: Term = { constant: actor.area };
    if (rule?.actor === 'mastermind' && this.opening.territory !== actor.area) {
      const choice = this.c.choice(this.areaChoice(id, rule));
      const territory = this.opening.territory ? { constant: this.opening.territory } : this.c.domain('territory:' + id);
      result = this.c.apply([choice, territory], (mode, area) => mode === 'territory' ? area : actor.area);
    } else if (actor.character === 'UP主') {
      // The selected proxy is private. Preserve one shared area choice rather
      // than treating its absence from the public view as a negative fact.
      result = this.c.choice({ key: `incident-trigger-area:${this.o.loop}:${this.o.day}:${id}`,
        actor: 'mastermind', options: [...new Set([...this.context.characters.values()].map(c => c.area))] });
    }
    this.areas.set(id, result); return result;
  }
  sources(id: string): Term {
    const prior = this.suppression.get(id); if (prior) return prior;
    const actor = this.context.characters.get(id)!;
    const sources = [...this.context.characters.values()].filter(c => c.status === 'alive').flatMap(owner => {
      const area = this.c.apply([this.area(owner.id)], area => area === actor.area);
      if ('constant' in area && !area.constant) return [];
      return this.definitions.flatMap(def => {
        const condition = this.c.condition(def.sameAreaIncidentSuppression, { ...this.context, owner: owner.id, bindings: { target: id } });
        if ('constant' in condition && !condition.constant) return [];
        return [this.c.all([this.c.apply([this.role(owner.id)], role => role === def.name), condition, area])];
      });
    });
    const result = this.c.any(sources); this.suppression.set(id, result); return result;
  }
  possible(id: string) { return this.c.values(this.sources(id)).includes(true); }
  mayReach(id: string, area: string) { return this.c.values(this.area(id)).includes(area); }
  private input(key: string) {
    let term = this.inputs.get(key);
    if (!term) { term = this.c.domain(key); this.inputs.set(key, term); }
    return term;
  }
  qualify(name: string, id: string, occurred: boolean, maySuppress: boolean) {
    const actor = this.context.characters.get(id)!, c = this.c;
    const suppressed = this.sources(id);
    let allowed = c.not(suppressed);
    if (!occurred) {
      const prophetAlive = this.livingProphet ??= c.any([...this.context.characters.values()].filter(t => t.status === 'alive')
        .map(t => c.apply([this.role(t.id)], role => role === '预言家')));
      const ordinary = c.apply([this.role(id), prophetAlive], (role, prophet) => role === '强迫症' || name === '次元转换' ||
        incidentThresholdMet(this.pack, name, actor.character, String(role), actor.counters,
          this.pack.characters[actor.character]!.paranoia, this.context.ex ?? 0, this.p.y, this.p.x, Boolean(prophet)));
      allowed = c.any([suppressed, c.not(ordinary), { constant: maySuppress }]);
    }
    const selected = c.all([
      c.apply([this.input('event:' + this.o.data.day)], event => event === name),
      c.apply([this.input('culprit:' + this.o.data.day)], culprit => culprit === id),
    ]);
    c.require(c.any([c.not(selected), allowed]));
  }
}
