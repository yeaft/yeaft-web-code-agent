/** Time-addressable, offline rotoscoped motion. No bitmap decode, model or
 * skeleton on the render path. Coordinates share the court's 15.5 units/ft. */
import { CORNER_DEPTH, FOOT, HOOP } from './floor.js';

const RADIUS = 6.25;
const GRAVITY = 32.174 * FOOT;
const mix = (a, b, t) => a + (b - a) * t;
function ease(time, from, to) {
  const t = Math.max(0, Math.min(1, (time - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

// Measure the shot along the court, not the foreshortened screen distance.
// Orthographic projection is linear, so gravity is unchanged in either shot.
function trajectory({ x, y, floor }, { angle, corner }) {
  const dx = HOOP[0] - x;
  const distance = Math.hypot(dx, floor / (corner ? CORNER_DEPTH : 0.24));
  const rise = distance * Math.tan(angle * Math.PI / 180);
  const flight = Math.sqrt(2 * (rise + HOOP[1] - y + floor) / GRAVITY);
  const vx = dx / flight, vy = (rise + floor) / flight;
  return {
    flight: flight * 1000,
    position(ms) {
      const t = ms / 1000;
      if (t >= flight) return drop(t - flight, vx, GRAVITY * flight - vy);
      return [x + vx * t, y - vy * t + GRAVITY * t * t / 2];
    },
  };
}

/** The cords arrest lateral motion and slow the fall before gravity takes
 * over below the net. Time is in seconds. */
function drop(t, vx, vy) {
  const exit = 0.145;
  const drag = Math.min(t, exit);
  const speed = Math.min(155, vy);
  const depth = vy * drag + (speed - vy) * drag ** 2 / (2 * exit);
  const fall = t - drag;
  const floor = -HOOP[1] - RADIUS;
  const hit = (Math.sqrt(speed ** 2 + 2 * GRAVITY * (floor - depth)) - speed) / GRAVITY;
  const bounce = fall - hit;
  const y = bounce < 0 ? depth + speed * fall + GRAVITY * fall ** 2 / 2
    : floor - 0.62 * (speed + GRAVITY * hit) * bounce + GRAVITY * bounce ** 2 / 2;
  const x = Math.sign(vx) * 3 * (1 - Math.exp(-Math.abs(vx) * t / 3)) + vx * 0.08 * fall;
  return [HOOP[0] + x, HOOP[1] + y];
}

// Head, floor, contact shadow and (for the shooter) ball centre are in
// quarter units. Interpolate anchors even on high-refresh displays; never
// crossfade silhouettes or interpolate vertices across topology changes.
function sampleContour(rows, frame, scale, withBall = false, paintings) {
  const f = Math.min(frame, rows.length - 1);
  const i = Math.floor(f);
  const next = rows[Math.min(i + 1, rows.length - 1)];
  const at = k => mix(rows[i][k], next[k], f - i) / 4;
  const player = { x: at(0), y: at(1), floor: at(2), shadow: at(3), scale };
  // Entire paintings change at 15 fps while the court tracks run at 60/30.
  if (paintings) {
    player.shape = paintings[Math.round(f / (withBall ? 4 : 2))];
  } else {
    const pose = rows[Math.round(f)];
    const art = withBall ? 6 : 4;
    player.shape = pose[art];
    player.seams = pose[art + 1];
    player.nearArm = pose[art + 2];
    player.armEdge = pose[art + 3];
  }
  if (withBall) player.ball = { x: at(4), y: at(5), floor: player.floor, radius: paintings ? at(6) : RADIUS };
  return player;
}

export function choreograph(spec) {
  const fire = spec.release * 1000 / 60;
  const { paintings } = spec;
  const release = sampleContour(spec.hero, spec.release, 1, true, paintings?.hero).ball;
  const path = trajectory(release, spec);
  return {
    ...spec, fire, make: fire + path.flight,
    sample(ms) {
      const frame = ms * 0.06;
      const elapsed = ms - fire;
      const { ball, ...hero } = sampleContour(spec.hero, frame, 1, true, paintings?.hero);
      const guard = sampleContour(spec.guard, frame / (spec.guardStride ?? 2), spec.guardScale, false, paintings?.guard);
      if (spec.guardInFront) guard.foreground = true;
      // The trailing defender leaves the overhead clip before the shot.
      if (spec.fadeGuard) {
        const guardEnd = 2 * (spec.guard.length - 1);
        guard.opacity = 1 - ease(frame, guardEnd - 15, guardEnd);
      }
      const open = ease(elapsed, -spec.pan, spec.corner ? 0 : 120);
      ball.held = frame >= spec.gather && elapsed < 0;
      if (elapsed >= 0) {
        [ball.x, ball.y] = path.position(elapsed);
        ball.radius = mix(release.radius, RADIUS, ease(elapsed, 0, 280));
        ball.floor *= 1 - Math.min(1, elapsed / path.flight);
      }
      // The sideline footage ends on the landing. Tilt up with the shot,
      // leaving room ahead of the ball until the rim takes over as focal point.
      const { follow, close, wide } = spec;
      const pan = follow ? ease(elapsed, 245, 740) : 0;
      const settle = ease(elapsed - path.flight, follow ? -495 : -310, 170);
      const sweep = follow ? ease(elapsed, 65, path.flight + 175) : settle;
      const target = (i, peak) => {
        const high = follow ? mix(wide[i], peak, pan) : wide[i];
        return mix(close[i], mix(high, spec.settle[i], settle), open);
      };
      const view = {
        x: mix(close[0], mix(wide[0], spec.settle[0], sweep), open),
        y: target(1, follow?.y), height: target(2, follow?.height), baseline: spec.baseline,
      };
      if (spec.corner) {
        // Follow the drive and keep both players framed until the shooter
        // rises. Open vertically for the apex without panning past the ball.
        const climb = ease(frame, 31, 119);
        const gather = ease(frame, 90, 137);
        const rise = ease(frame, 166, spec.release);
        const lift = ease(elapsed, -135, 515) * (1 - ease(elapsed, 620, 1330));
        view.corner = true;
        view.y = mix(close[1] - 25 * climb - 17 * gather, view.y, rise) - 40 * lift;
        view.height = mix(close[2] + 25 * gather, view.height, rise) + 108 * lift;
      }
      const players = { hero, guard };
      // The baseline view picks up the rim defender as the drive enters the lane.
      if (spec.help) {
        const local = Math.max(0, frame - spec.helpStart);
        players.help = sampleContour(spec.help, local / 2, spec.helpScale, false, paintings?.help);
        players.help.opacity = ease(local, 0, 15);
      }
      return { players, ball, view, sinceRelease: elapsed };
    },
  };
}
