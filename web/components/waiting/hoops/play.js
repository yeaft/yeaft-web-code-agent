/** Time-addressable playlist. All finishes stay on the court. */
import { choreograph } from './choreography.js';
import side from './side.js';
import front from './front.js';

// Keep the lens planted through the change of direction. Only pull back
// for the shot. On the sideline, follow the ball as the players leave frame.
const possessions = [
  {
    ...side, id: 'stepback', worth: 3, baseline: false, guardScale: 0.9,
    gather: 100, release: 134, angle: 49, pan: 625,
    close: [-52, -62, 157], wide: [50, -129, 342], settle: [315, -102, 242],
    follow: { y: -211, height: 180 },
    beats: [[0, 'handle'], [64, 'hesitation'], [76, 'escape'], [100, 'gather'], [122, 'rise']],
    stills: [4, 24, 48, 72, 84, 96, 116, 132, 153],
  },
  {
    ...front, id: 'pullup', worth: 2, baseline: true, guardScale: 0.87,
    gather: 46, release: 72, angle: 50, pan: 590,
    close: [411, -123, 174], wide: [373, -128, 332], settle: [369, -102, 254],
    beats: [[0, 'handle'], [34, 'bounce'], [46, 'gather'], [56, 'rise']],
    stills: [3, 21, 34, 46, 56, 70, 95],
  },
];

let totalMs = 0;
let totalPoints = 0;
const playlist = possessions.map(spec => {
  const play = choreograph(spec);
  const entry = {
    ...play, start: totalMs, points: totalPoints,
    beats: play.beats.map(([frame, beat]) => [frame * 1000 / 60, beat]),
    stills: play.stills.map(frame => frame * 1000 / 60),
  };
  totalMs += play.make + 835;
  totalPoints += play.worth;
  return entry;
});
export const HOOPS_LOOP_MS = totalMs;
export const HOOPS_POSTER_MS = playlist[0].stills[6];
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
    else beat = 'release';
  }
  return { id: play.id, worth: play.worth, points, shot: 'court', beat, sinceMake, capture: play.sample(local) };
}
