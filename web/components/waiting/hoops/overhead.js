/** One camera for the pass, finish and rebound. The floor is in court feet;
 * the cast, ball and basket are already projected. Never reframe the apex. */
import { ballTrack, cast, floorMap, iron } from './floater.js';

// The film holds three exposures for 70, 60 and 70 ms. Between them move
// all layers by the same fraction, including in the quick pan off the pass.
function exposure(ms) {
  const t = ms % 200;
  const step = t < 70 ? t / 70 : t < 130 ? 1 + (t - 70) / 60 : 2 + (t - 130) / 70;
  return Math.min(60, Math.floor(ms / 200) * 3 + step);
}

function sample(track, time) {
  const i = Math.floor(time);
  const a = track[i], b = track[i + 1];
  return b ? a.map((v, j) => v + (b[j] - v) * (time - i)) : a;
}

function pose(track, time) {
  let i = 0;
  while (i + 2 < track.length && track[i + 1][0] < time) i++;
  const a = track[i], b = track[i + 1];
  const t = (time - a[0]) / (b[0] - a[0]);
  const mix = j => a[j] + (b[j] - a[j]) * t;
  const point = j => [mix(j), mix(j + 1)];
  const turn = j => a[j] + ((b[j] - a[j] + 540) % 360 - 180) * t;
  const side = (arm, leg) => ({
    shoulder: point(arm), elbow: point(arm + 2), wrist: point(arm + 4), tip: point(arm + 6),
    knee: point(leg), ankle: point(leg + 2), toe: point(leg + 4),
  });
  return {
    head: point(1), radius: mix(3), gaze: turn(4), pitch: mix(5), yaw: turn(6),
    right: side(7, 25), left: side(15, 31), waist: point(23),
  };
}

const fire = 3000;
export const overhead = {
  fire, make: 3830, duration: 4070,
  sample(local) {
    const time = exposure(local);
    const players = {};
    for (const [name, track] of Object.entries(cast)) {
      if (time >= track[0][0] && time <= track.at(-1)[0]) players[name] = pose(track, time);
    }
    const [x, y, radius] = sample(ballTrack, time);
    const [cx, cy, r, roll, depth] = sample(iron, Math.max(0, time - 39));
    return {
      players, ball: { x, y, radius, held: time >= 29 && time < 45 },
      view: { x: 240, y: 135, height: 270, baseline: true }, sinceRelease: local - fire,
      overhead: { time, floor: sample(floorMap, time), rim: { x: cx, y: cy, r, roll, depth } },
    };
  },
};
