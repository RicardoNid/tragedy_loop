import type { PlayerView } from '../../../packages/contracts/src/game';

/** Presentation snapshots only: partial simultaneous groups must not reach a solver. */
export function announcementPlayback(before: PlayerView | undefined, after: PlayerView): PlayerView[] {
  if (!before || 'secret' in after || before.observations.length >= after.observations.length) return [];
  const count = before.observations.length;
  if (JSON.stringify(before.observations) !== JSON.stringify(after.observations.slice(0, count))) return [];
  let current = structuredClone(before);
  const frames: PlayerView[] = [];
  for (const observation of after.observations.slice(count)) {
    current = structuredClone(current);
    delete current.decision;
    current.observations.push(structuredClone(observation));
    current.loop = observation.loop;
    current.day = observation.day;
    current.phase = observation.phase;
    const data = observation.data;
    if (observation.type === 'character') {
      const index = current.characters.findIndex(c => c.id === data.character);
      const definition = current.characters[index] ?? after.characters.find(c => c.id === data.character);
      if (definition) {
        const character = { ...structuredClone(definition), area: data.area, status: data.status,
          counters: structuredClone(data.counters) } as PlayerView['characters'][number];
        if (index < 0) current.characters.push(character);
        else current.characters[index] = character;
      }
    }
    if (observation.type === 'board') {
      if (typeof data.board === 'string' && data.board in current.boards)
        current.boards[data.board as keyof PlayerView['boards']] = data.intrigue as number;
      if ('ex' in data) current.ex = data.ex as number;
      if ('territory' in data) current.territory = data.territory as PlayerView['territory'];
      if ('curses' in data) current.curses = structuredClone(data.curses) as PlayerView['curses'];
      for (const [field, key] of [['communicatedMarker', 'communicated'], ['diedMarker', 'died']] as const) {
        if (typeof data[field] === 'string') {
          current.markers ??= { communicated: [], died: [] };
          if (!current.markers[key].includes(data[field])) current.markers[key].push(data[field]);
        }
      }
    }
    if (observation.type === 'boundary' && data.captain) current.captain = data.captain as PlayerView['captain'];
    if (observation.type === 'cards' && Array.isArray(data.placements))
      current.placements = structuredClone(data.placements) as PlayerView['placements'];
    if (observation.type === 'victory') {
      current.winner = data.winner as PlayerView['winner'];
      current.winners = data.winners as PlayerView['winners'];
    }
    frames.push(current);
  }
  // Only after the last announcement expose the current decision and full view.
  frames.push(after);
  return frames;
}
