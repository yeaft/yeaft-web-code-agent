/** Release corrections in the same camera plane as the tracked joints. */
import { JOINT as J } from './tracks.js';

function ramp(t, a, b) {
  const u = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return u * u * (3 - 2 * u);
}

// Wrist flexion relative to the moving forearm, not a screen-space target.
// [peak bend, time to peak, held until, relaxed by] in radians and ms.
const follow = {
  pullup: [1.01, 70, 105, 235],
  floater: [0.76, 86, 145, 280],
  layup: [0.31, 112, 165, 295],
  replay: [1.12, 106, 235, 450],
};

export function settleRelease(id, ms, { players: { hero }, ball }) {
  const { points: p, size } = hero;
  const wrist = p[J.wristR], elbow = p[J.elbowR];
  const [bend, peak, hold, relax] = follow[id];
  const gather = ramp(ms, -390, -275);
  const flick = ramp(ms, -48, peak);
  const fade = 1 - ramp(ms, hold, relax);
  hero.delivery = {
    weight: gather * fade,
    flex: (id === 'layup' ? 0.85 : 0.46) * (1 - flick) + bend * flick,
    curl: flick * bend,
  };
  if (ms < -465 || ms > 355) return;

  // The head is a little larger than in the source. Keep a sliver of air
  // beside the forehead while the two hands carry the ball past it.
  if (id === 'pullup' && ms < 0) {
    const x = (p[J.top][0] + p[J.neck][0]) / 2;
    const y = (p[J.top][1] + p[J.neck][1]) / 2;
    const radius = size * 0.091 + ball.radius;
    const dx = Math.max(0, Math.sqrt(Math.max(0, radius ** 2 - (ball.y - y) ** 2)) - (ball.x - x));
    ball.x += dx;
    p[J.wristL][0] += dx;
    p[J.elbowL][0] += dx * 0.45;
    elbow[0] += dx * 0.45;
  }

  // In the floater the defender masks the chest during the pickup. The
  // tracker briefly doubles the torso length and swaps the two hands.
  if (id === 'floater') {
    const w = ramp(ms, -390, -305) * (1 - ramp(ms, -165, -70));
    const hipY = (p[J.hipL][1] + p[J.hipR][1]) / 2;
    const dy = (hipY - size * 0.29 - p[J.shoulderR][1]) * w;
    for (let j = J.nose; j <= J.shoulderR; j++) p[j][1] += dy;
    const rise = ramp(ms, -368, -90);
    ball.x += (p[J.shoulderR][0] + size * (0.225 - rise * 0.12) - ball.x) * w;
    ball.y += (p[J.shoulderR][1] + size * (0.01 - rise * 0.32) - ball.y) * w;
    elbow[0] += (p[J.shoulderR][0] + size * 0.14 - elbow[0]) * w;
    elbow[1] += (p[J.shoulderR][1] + size * (0.105 - rise * 0.23) - elbow[1]) * w;
    // Let the guide hand fall clear of the face instead of folding into it.
    const off = ramp(ms, -330, -100) * (1 - ramp(ms, 75, 355));
    for (const [j, dx, dy] of [[J.elbowL, -0.115, 0.07], [J.wristL, -0.18, -0.025]]) {
      p[j][0] += (p[J.shoulderL][0] + size * dx - p[j][0]) * off;
      p[j][1] += (p[J.shoulderL][1] + size * dy - p[j][1]) * off;
    }
  }
  // The scoop is palm-up. In the oblique projection the ball was crossing
  // the wrist and briefly occluding the entire hand on its way up.
  if (id === 'layup') {
    const lift = ramp(ms, -465, -275);
    const carry = lift * (1 - ramp(ms, -95, 0));
    ball.x += (wrist[0] + size * 0.075 - ball.x) * carry;
    ball.y += (wrist[1] - size * 0.076 - ball.y) * carry;
    // Roll around the outside during the change from an overhand gather
    // to an underhand lift. Linear interpolation would go through the ball.
    const roll = -0.75 + 2.9 * lift;
    const grip = ramp(ms, -465, -410) * (1 - gather);
    wrist[0] += (ball.x + size * 0.097 * Math.cos(roll) - wrist[0]) * grip;
    wrist[1] += (ball.y + size * 0.097 * Math.sin(roll) - wrist[1]) * grip;
    // The hand rises past the back of the ball, not through its centre.
    const trail = ramp(ms, 0, 100) * (1 - ramp(ms, 155, 320));
    wrist[0] -= size * 0.055 * trail;
    wrist[1] += size * 0.056 * trail;
    elbow[0] -= size * 0.04 * trail;
    elbow[1] += size * 0.035 * trail;
  }
  // Keep the heel of the palm outside the ball. Ease off contact as soon
  // as it leaves the fingers; never chase a ball already in flight.
  const contact = gather * (1 - ramp(ms, -45, 0));
  wrist[0] += (ball.x - size * (id === 'layup' ? 0.055 : 0.002) - wrist[0]) * contact;
  wrist[1] += (ball.y + ball.radius + size * 0.025 - wrist[1]) * contact;
  if (id === 'layup' || id === 'floater') {
    // Foreshortened forearms turn towards the camera at the gather. Keep
    // the elbow below the palm as it travels from waist to shoulder.
    const support = id === 'layup' ? ramp(ms, -465, -370) : gather;
    const w = support * (1 - ramp(ms, -210, -65));
    elbow[0] += (wrist[0] - size * 0.05 - elbow[0]) * w;
    elbow[1] += (wrist[1] + size * 0.107 - elbow[1]) * w;
  }
}
