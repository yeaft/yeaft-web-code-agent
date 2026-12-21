/** One court coordinate system for the drive, shot, net and first bounce. */
import { createTrackSampler } from './tracks.js';

export const HOOP = [286, -155];
export const HOOP_RADIUS = 12;
const BALL_RADIUS = 6.25;
const GRAVITY = 820;
const mix = (a, b, t) => a + (b - a) * t;
function ease(time, from, to) {
  const t = Math.max(0, Math.min(1, (time - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

// Release-to-contact times. The bank hits glass before crossing the rim.
const shots = {
  pullup: { flight: 810, view: [114, -114, 308], settle: [130, -100, 268] },
  floater: { flight: 775, view: [163, -101, 305], settle: [179, -95, 282] },
  layup: { flight: 495, view: [259, -91, 296], settle: [265, -91, 296], bank: [275, 299, -179] },
  replay: { flight: 945, view: [115, -123, 332], settle: [110, -100, 272] },
};

function arc(a, b, ms) {
  const seconds = (b[0] - a[0]) / 1000;
  const u = (ms - a[0]) / (b[0] - a[0]);
  return [mix(a[1], b[1], u), mix(a[2], b[2], u) - GRAVITY * seconds ** 2 * u * (1 - u) / 2];
}

/** Continue at the entry velocity. The cords arrest lateral motion and slow
 * the fall before gravity takes over below the net. Time is in seconds. */
function drop(t, vx, vy) {
  const exit = 0.145;
  const drag = Math.min(t, exit);
  const speed = 155;
  const depth = vy * drag + (speed - vy) * drag ** 2 / (2 * exit);
  const fall = t - drag;
  const floor = -HOOP[1] - BALL_RADIUS;
  const hit = (Math.sqrt(speed ** 2 + 2 * GRAVITY * (floor - depth)) - speed) / GRAVITY;
  const bounce = fall - hit;
  const y = bounce < 0 ? depth + speed * fall + GRAVITY * fall ** 2 / 2
    : floor - 0.62 * (speed + GRAVITY * hit) * bounce + GRAVITY * bounce ** 2 / 2;
  const x = Math.sign(vx) * 3 * (1 - Math.exp(-Math.abs(vx) * t / 3)) + vx * 0.08 * fall;
  return [HOOP[0] + x, HOOP[1] + y];
}

export function choreograph(spec) {
  const sample = createTrackSampler(spec);
  const shot = shots[spec.id];
  const fire = spec.release * 1000 / spec.fps;
  const end = [shot.flight, ...HOOP];
  let release;

  function airborne(ms) {
    if (!release) {
      const { ball } = sample(spec.release);
      release = [0, ball.x, ball.y];
    }
    const from = shot.bank || release;
    if (shot.bank && ms < shot.bank[0]) return arc(release, shot.bank, ms);
    if (ms < shot.flight) return arc(from, end, ms);
    const dt = (end[0] - from[0]) / 1000;
    return drop((ms - end[0]) / 1000, (end[1] - from[1]) / dt, (end[2] - from[2]) / dt + GRAVITY * dt / 2);
  }

  return {
    ...spec, fire, make: fire + shot.flight,
    sample(ms) {
      const capture = sample(ms * spec.fps / 1000);
      const { players, ball, view } = capture;
      const elapsed = ms - fire;
      // Open ahead of the release, then ease back towards the players as
      // the ball descends. Neither the board nor the shooter leaves frame.
      const open = ease(elapsed, -780, 0);
      const settle = ease(elapsed - shot.flight, -290, 130);
      const target = i => mix(shot.view[i], shot.settle[i], settle);
      view.x = mix(view.x, target(0), open);
      view.y = mix(view.y, target(1), open);
      view.height = mix(view.height, target(2), open);
      ball.radius = mix(players.hero.size * 0.062, BALL_RADIUS, open);
      if (elapsed >= 0) {
        [ball.x, ball.y] = airborne(elapsed);
        ball.held = ball.hidden = false;
        ball.floor *= 1 - ease(elapsed, 0, shot.flight);
      }
      return capture;
    },
  };
}
