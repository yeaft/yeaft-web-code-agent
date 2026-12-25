/** Time-addressable playlist. All finishes stay on the court. */
import { choreograph } from './choreography.js';
import side from './side.js';
import front from './front.js';
import { overhead } from './overhead.js';
import crossover from './crossover.js';
import deep from './deep.js';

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
    gather: 158, release: 184, angle: 50, pan: 590,
    close: [389, -128, 180], wide: [373, -128, 332], settle: [369, -102, 254],
    beats: [[0, 'handle'], [58, 'hesitation'], [82, 'escape'], [146, 'bounce'], [158, 'gather'], [168, 'rise']],
    stills: [12, 42, 64, 78, 102, 115, 146, 158, 168, 182, 207],
  },
  {
    ...crossover, id: 'crossover', worth: 3, baseline: false, guardScale: 1.055, guardInFront: true, guardStride: 1,
    gather: 97, release: 184, angle: 47.8, pan: 1460, corner: true,
    close: [-122, -40, 153], wide: [112, -103, 224], settle: [111, -103, 266],
    beats: [[0, 'handle'], [57, 'hesitation'], [72, 'escape'], [97, 'gather'], [164, 'rise']],
    stills: [4, 33, 45, 67, 82, 89, 105, 129, 158, 177, 190, 212],
  },
  {
    ...overhead, id: 'floater', worth: 2,
    beats: [[0, 'pass'], [32, 'handle'], [72, 'escape'], [116, 'gather'], [156, 'rise']],
    stills: [0, 20, 32, 60, 80, 104, 124, 144, 164, 176, 192, 220],
  },
  {
    ...deep, id: 'deep', worth: 3, baseline: false, guardScale: 1.025,
    gather: 28, release: 68, angle: 48, pan: 730,
    close: [-305, -48, 151], wide: [-10, -142, 408], settle: [310, -102, 247],
    follow: { y: -282, height: 306 },
    beats: [[0, 'handle'], [21, 'bounce'], [28, 'gather'], [57, 'rise']],
    stills: [2, 12, 21, 31, 42, 53, 65, 79, 109],
  },
];

let totalMs = 0;
let totalPoints = 0;
const playlist = possessions.map(spec => {
  const play = spec.sample ? spec : choreograph(spec);
  const entry = {
    ...play, start: totalMs, points: totalPoints,
    beats: play.beats.map(([frame, beat]) => [frame * 1000 / 60, beat]),
    stills: play.stills.map(frame => frame * 1000 / 60),
  };
  totalMs += play.duration ?? (play.make + 835);
  totalPoints += play.worth;
  return entry;
});
export const HOOPS_LOOP_MS = totalMs;
export const HOOPS_POSTER_MS = playlist[0].stills[6];
export const HOOPS_STILLS = playlist.flatMap(play => [
  ...play.stills, play.make + 48,
].map(ms => ms + play.start));

function slot(elapsedMs) {
  const time = Math.max(0, elapsedMs);
  const loop = Math.floor(time / HOOPS_LOOP_MS);
  const at = time - loop * HOOPS_LOOP_MS;
  let index = playlist.length - 1;
  while (index > 0 && at < playlist[index].start) index -= 1;
  const play = playlist[index];
  return { loop, play, local: at - play.start };
}

export const isRimView = elapsedMs => slot(elapsedMs).play.id === 'floater';

export function resolveHoopsPlay(elapsedMs) {
  const { loop, play, local } = slot(elapsedMs);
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
