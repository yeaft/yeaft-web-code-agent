/** Time-addressable playlist. All finishes stay on the court. */
import { choreograph } from './choreography.js';
import { classics } from './classics.js';
import { CAPTURE } from './capture.js';
import floater from './floater.js';
import layup from './layup.js';
import pullup from './pullup.js';

const replay = {
  ...CAPTURE, id: 'replay', worth: 3,
  stills: [8, 40, 72, 92, 110, 126, 138, 146].map(f => f * 1000 / CAPTURE.fps),
  beats: [[0, 'handle'], [68, 'hesitation'], [84, 'escape'], [118, 'gather'], [137, 'rise']]
    .map(([f, beat]) => [f * 1000 / CAPTURE.fps, beat]),
};

let totalMs = 0;
let totalPoints = 0;
const playlist = [pullup, floater, layup, replay, ...classics].map(spec => {
  const play = choreograph(spec);
  const entry = { ...play, start: totalMs, points: totalPoints };
  totalMs += play.make + 835;
  totalPoints += play.worth;
  return entry;
});
export const HOOPS_LOOP_MS = totalMs;
export const HOOPS_POSTER_MS = pullup.stills[4];
export const HOOPS_STILLS = playlist.flatMap(play => [
  ...play.stills, play.make + 48,
].map(ms => ms + play.start));

export function resolveHoopsPlay(elapsedMs) {
  const time = Math.max(0, elapsedMs);
  const loop = Math.floor(time / HOOPS_LOOP_MS);
  const at = time - loop * HOOPS_LOOP_MS;
  let index = playlist.length - 1;
  while (index > 0 && at < playlist[index].start) index -= 1;
  const play = playlist[index];
  const local = at - play.start;
  const sinceMake = (local - play.make) / 1000;
  const points = loop * totalPoints + play.points + (sinceMake >= 0 ? play.worth : 0);
  let next = play.beats.length - 1;
  while (next > 0 && local < play.beats[next][0]) next -= 1;
  let beat = play.beats[next][1];
  if (sinceMake >= 0) beat = 'swish';
  else if (local >= play.fire) {
    if (sinceMake >= -0.16) beat = 'drop';
    else beat = local >= play.bankAt ? 'bank' : 'release';
  }
  return { id: play.id, worth: play.worth, points, shot: 'court', beat, sinceMake, capture: play.sample(local) };
}
