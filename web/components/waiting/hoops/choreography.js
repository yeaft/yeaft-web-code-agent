/** One court coordinate system for the drive, shot, net and first bounce. */
import { createTrackSampler } from './tracks.js';
import { BOARD_X, FOOT, HOOP } from './floor.js';
import { settleStride } from './footwork.js';

const BALL_RADIUS = 6.25;
const GRAVITY = 32.174 * FOOT;
const mix = (a, b, t) => a + (b - a) * t;
function ease(time, from, to) {
  const t = Math.max(0, Math.min(1, (time - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

// Angle above horizontal, then framing at release and after the bounce.
const shots = {
  pullup: { angle: 48, view: [108, -122, 325], settle: [116, -98, 277] },
  floater: { angle: 56, view: [163, -108, 310], settle: [179, -95, 282] },
  layup: { angle: 64, view: [252, -91, 296], settle: [265, -91, 296], bank: true },
  replay: { angle: 50, view: [56, -129, 351], settle: [67, -100, 285], offset: -111 },
  catch: { angle: 49, view: [48, -137, 369], settle: [59, -100, 285] },
  fade: { angle: 53, view: [145, -115, 306], settle: [148, -98, 275] },
  euro: { offset: -24, angle: 66, view: [232, -93, 285], settle: [258, -95, 282] },
};

// Solve for time of flight from the actual hand position. On glass only
// horizontal speed reverses; height and vertical velocity stay continuous.
function trajectory({ x, y }, shot) {
  const contactX = BOARD_X - BALL_RADIUS;
  const dx = shot.bank ? contactX - x + (contactX - HOOP[0]) / 0.65 : HOOP[0] - x;
  const rise = dx * Math.tan(shot.angle * Math.PI / 180);
  const flight = Math.sqrt(2 * (rise + HOOP[1] - y) / GRAVITY);
  const vx = dx / flight, vy = rise / flight;
  const bank = shot.bank ? (contactX - x) / vx : Infinity;
  return {
    flight: flight * 1000, bank: bank * 1000,
    position(ms) {
      const t = ms / 1000;
      if (t >= flight) return drop(t - flight, shot.bank ? -0.65 * vx : vx, GRAVITY * flight - vy);
      const left = t < bank ? x + vx * t : contactX - 0.65 * vx * (t - bank);
      return [left, y - vy * t + GRAVITY * t * t / 2];
    },
  };
}

/** Continue at the entry velocity. The cords arrest lateral motion and slow
 * the fall before gravity takes over below the net. Time is in seconds. */
function drop(t, vx, vy) {
  const exit = 0.145;
  const drag = Math.min(t, exit);
  const speed = Math.min(155, vy);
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
  const track = spec.sample || createTrackSampler(spec);
  const shot = shots[spec.id];
  const fire = spec.release * 1000 / spec.fps;
  function sample(frame) {
    const capture = track(frame);
    if (!spec.sample) settleStride(spec.id, frame, capture.players.hero);
    // Register the step-back outside the arc and the scoop short of the rim.
    if (shot.offset) {
      capture.ball.x += shot.offset;
      capture.view.x += shot.offset;
      for (const player of Object.values(capture.players)) {
        for (const point of player.points) point[0] += shot.offset;
      }
    }
    return capture;
  }
  const path = trajectory(sample(spec.release).ball, shot);

  return {
    ...spec, fire, make: fire + path.flight, bankAt: fire + path.bank,
    sample(ms) {
      const capture = sample(ms * spec.fps / 1000);
      const { players, ball, view } = capture;
      const elapsed = ms - fire;
      capture.sinceRelease = elapsed;
      // Open ahead of the release, then ease back towards the players as
      // the ball descends. Neither the board nor the shooter leaves frame.
      const open = ease(elapsed, -780, 0);
      const settle = ease(elapsed - path.flight, -290, 130);
      const target = i => mix(shot.view[i], shot.settle[i], settle);
      view.x = mix(view.x, target(0), open);
      view.y = mix(view.y, target(1), open);
      view.height = mix(view.height, target(2), open);
      ball.radius = mix(players.hero.size * 0.062, BALL_RADIUS, open);
      if (elapsed >= 0) {
        [ball.x, ball.y] = path.position(elapsed);
        ball.held = ball.hidden = false;
        ball.floor *= 1 - ease(elapsed, 0, path.flight);
      }
      return capture;
    },
  };
}
