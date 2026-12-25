/** Ink and paper, just as on the sideline. The action is drawn in individual
 * cels. A smaller vocabulary of brush shapes follows the off-ball players. */
import { blend, rgb } from '../stage.js';
import { ballTrack, cast } from './floater.js';
import { drive, contest, closeout, pass, retreat, seal, rebound } from './rim-ink.js';

const sheets = { hero: drive, help: contest, guard: closeout, pass, wing: retreat, box: seal, rebound };
const paths = new WeakMap();
const unit = Math.PI / 180;

// Contact points on a drawing are in tenths of a pixel, just like its paths.
// A fast switch can travel 20 film pixels between two consecutive cels.
const palms = new Map(cast.hero.map(([frame, x, y]) => {
  const [u, v, r] = ballTrack[frame];
  return [frame, [(u - x) * 10, (v - y) * 10, r * 10]];
}));

// Only the two forearm layers move inside a cel. Their paths use a small
// absolute subset of SVG, one command per segment. Bind once: translate
// the wrist with the ball and taper the displacement towards the shoulder.
const methods = { M: 'moveTo', L: 'lineTo', Q: 'quadraticCurveTo', C: 'bezierCurveTo', Z: 'closePath' };
function bindArm(curve, [x, y, r]) {
  return curve.match(/[MLQCZ][^MLQCZ]*/g).map(segment => {
    const points = (segment.match(/-?\d+/g) || []).map(Number);
    const weights = [];
    for (let i = 0; i < points.length; i += 2) {
      const d = Math.hypot(points[i] - x, points[i + 1] - y) / r;
      weights.push(Math.max(0, Math.min(1, (3.3 - d) / 2)));
    }
    return { method: methods[segment[0]], points, weights };
  });
}

function flex(base, strokes, dx, dy) {
  if (!strokes) return base;
  const result = new Path2D(base);
  for (const { method, points, weights } of strokes) {
    result[method](...points.map((v, i) => v + weights[i >> 1] * (i % 2 ? dy : dx)));
  }
  return result;
}

function drawing(cel, frame) {
  if (!paths.has(cel)) {
    const layers = {};
    for (const [key, curve] of Object.entries(cel)) {
      layers[key] = key === 'reach' || key === 'crease' ? bindArm(curve, palms.get(frame)) : new Path2D(curve);
    }
    paths.set(cel, layers);
  }
  return paths.get(cel);
}

const brushes = new Map();
function brush(path, d, x, y, w, h, angle) {
  if (!brushes.has(d)) brushes.set(d, new Path2D(d));
  const c = Math.cos(angle), s = Math.sin(angle);
  path.addPath(brushes.get(d), { a: w * c, b: w * s, c: -h * s, d: h * c, e: x, f: y });
}

const deltoid = 'M-1 0C-1.08-.32 1.12-.33 1 0Q1.04.45.61 1Q0 1.2-.66 1C-.72.76-1.22.46-1 0Z';
const forearm = 'M-1 0Q.1-.27 1 0C1.01.52.58.57.57 1.03L-.54 1.03C-.6.7-1.31.36-1 0Z';
// Keep all the solid paths clockwise. Mirroring a brush by applying a
// negative scale would cancel the ink underneath at the wrist, jaw or heel.
const fingers = 'M.43-.13L.93.36Q1.06.47.9.48L.44.36L.53.85Q.5.95.36.88L.17.56L.1.96Q-.03 1.05-.1.96L-.11.55L-.25.89Q-.39.98-.42.88L-.33.55L-.48.72Q-.63.86-.65.73L-.56.42Q-.44.21-.42-.13Z';
const reverseHand = 'M.42-.13Q.44.21.56.42L.65.73Q.63.86.48.72L.33.55L.42.88Q.39.98.25.89L.11.55L.1.96Q.03 1.05-.1.96L-.17.56L-.36.88Q-.5.95-.53.85L-.44.36L-.9.48Q-1.06.47-.93.36L-.43-.13Z';
const calf = 'M-.95 0Q0-.28.92 0C1.18.39.62.58.59 1.04L-.56 1.04C-.59.63-1.31.51-.95 0Z';
const cuff = 'M-1-.12Q0-.38.99-.14L1.09.55L1 .79Q-.28.94-1.08.77L-.95.48Z';
const hem = 'M-1 .65Q0 .85 .99 .66L.99 .72Q0 .9-1 .7Z';
const shoe = 'M-.45-.4Q.04-.23.5-.56C.77-.18 1.19-.24 1.63-.1Q2.21-.06 2.12.28Q2.01.48.86.44L-.29.45Q-.69.41-.45-.4Z';
const reverseShoe = 'M-.45.4Q-.69-.41-.29-.45L.86-.44Q2.01-.48 2.12-.28Q2.21.06 1.63.1C1.19.24.77.18.5.56Q.04.23-.45.4Z';
const sole = 'M-.48 .19Q.54 .38 2.1 .18Q1.66 .5-.45 .3Z';
const face = 'M-.92-.05C-1.08-1.51 1.06-1.52.94-.09L.94.31Q.73.98.14 1.14Q-.4 1.17-.69.6Q-1.18.31-.92-.05Z';
const profile = 'M-.88-.01C-1.12-1.38.89-1.46.87-.46L.87-.14L1.15.17L.92.25L.77.86Q.57 1.18-.14.95Q-.88.61-.88-.01Z';
const reverseProfile = 'M.88-.01Q.88.61.14.95Q-.57 1.18-.77.86L-.92.25L-1.15.17L-.87-.14L-.87-.46C-.89-1.46 1.12-1.38.88-.01Z';
const jaw = 'M-.77.18Q-.17 1.64.85.51Q-.03 1.86-.77.18Z';
const bun = 'M-.86-.44C-1.35-.98-.71-1.59-.31-1.41Q.26-1.29-.1-.57Z';

// A brush is placed in the plane of the film, not stretched along a
// skeleton in court space. Limb thickness is independent of foreshortening.
function supportingPlayer(name, p) {
  const ink = new Path2D(), cut = new Path2D();
  const r = p.radius, size = r * (name === 'box' ? 1.1 : 1);
  const [x, y] = p.waist;
  const [u, v] = p.right.shoulder, [s, t] = p.left.shoulder;
  const neck = [(u + s) / 2, (v + t) / 2];
  const tilt = Math.atan2(neck[0] - x, y - neck[1]);
  const facing = Math.cos(p.yaw * unit);
  function down(path, shape, a, b, width, minimum) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const length = Math.max(minimum, Math.hypot(dx, dy));
    brush(path, shape, ...a, width, length, Math.atan2(-dx, dy));
  }
  for (const side of [p.left, p.right]) {
    const offset = (side === p.left ? 1 : -1) * size * 0.66 * facing;
    const hip = [x + Math.cos(tilt) * offset, y + Math.sin(tilt) * offset];
    const { knee, ankle, toe, shoulder, elbow, wrist, tip } = side;
    down(ink, deltoid, hip, knee, size * 0.8, size);
    down(ink, cuff, hip, knee, size * 0.92, size);
    down(cut, hem, hip, knee, size * 0.92, size);
    const dx = toe[0] - ankle[0], dy = toe[1] - ankle[1];
    const length = Math.hypot(dx, dy);
    if (length > 0.6 * r && Math.hypot(ankle[0] - knee[0], ankle[1] - knee[1]) > 0.54 * r) {
      down(ink, calf, knee, ankle, size * 0.54, 0);
      const h = (dx < 0 ? -1 : 1) * r;
      const w = Math.max(0.52 * r, length * 0.46);
      brush(ink, dx < 0 ? reverseShoe : shoe, ...ankle, w, r, Math.atan2(dy, dx));
      brush(cut, sole, ...ankle, w, h, Math.atan2(dy, dx));
    }
    down(ink, deltoid, shoulder, elbow, size * 0.58, 0);
    down(ink, forearm, elbow, wrist, size * 0.42, 0);
    down(ink, side === p.left ? reverseHand : fingers, wrist, tip, r * 0.62, r * 0.6);
  }
  // One outer contour through the shoulders and waist, even when the spine
  // is seen almost end-on. Keep the armholes and waistband as open cuts.
  const left = u < s ? [u, v] : [s, t], right = u < s ? [s, t] : [u, v];
  const [a, b] = left, [c, d] = right;
  const w = size * 1.27;
  ink.moveTo(a, b - 0.47 * r);
  ink.quadraticCurveTo(neck[0], neck[1] - 0.96 * r, c, d - 0.51 * r);
  ink.bezierCurveTo(c + r * 0.3, d + r, x + w * 0.86, y - r, x + w, y + r * 0.27);
  ink.quadraticCurveTo(x, y + 1.68 * r, x - w, y + 0.3 * r);
  ink.bezierCurveTo(x - w * 0.9, y - r, a - 0.42 * r, b + r, a, b - 0.47 * r);
  ink.closePath();
  brush(cut, 'M-1 0Q0 .41 1-.09Q.02 .69-1 0Z', x, y - 0.15 * r, w, r, tilt);
  for (const [sx, sy, sign] of [[a, b, 1], [c, d, -1]]) {
    brush(cut, 'M0-.31Q.84.19.32 1.39Q.65.21 0-.31Z', sx, sy, sign * r, r, tilt);
  }
  down(ink, deltoid, neck, p.head, size * 0.75, 0);
  const look = Math.sin(p.gaze * unit);
  const angle = tilt * 0.3 - look * p.pitch;
  const dir = look < 0 ? -r : r;
  const head = Math.abs(look) > 0.87 ? (look < 0 ? reverseProfile : profile) : face;
  brush(ink, head, ...p.head, r, r, angle);
  brush(cut, jaw, ...p.head, dir, r, angle);
  if (name === 'guard') brush(ink, bun, ...p.head, r, r, angle);
  return { ink, cut };
}

export function tones(c) {
  const ink = rgb(c.ink), grey = rgb(c.soft);
  const second = rgb(blend(c.soft, c.surface, 0.34));
  const team = rgb(blend(c.ink, c.soft, 0.65));
  return {
    hero: ink, pass: ink, guard: grey, help: grey, wing: grey,
    wide: second, box: second, cutter: team, rebound: team, corner: team,
    paper: rgb(c.surface),
  };
}

/** A cel moves with the player's head. Its outlines are never cross-faded:
 * a moving hand must not be visible on both sides of the ball at once. */
export function figure(ctx, name, p, colors, capture, k) {
  const { ball, overhead: { time } } = capture;
  const exposure = Math.round(time);
  const cel = sheets[name]?.[exposure];
  const layers = cel ? drawing(cel, exposure) : supportingPlayer(name, p);
  const { grip, edge, loose, rimCut, front } = layers;
  let dx = 0, dy = 0;
  // Interpolate a held ball, never drag a wrist along on a bounce or flight.
  const touching = (time >= 8 && time <= 18) || (time >= 21 && time <= 26) || (time >= 28 && time <= 45);
  if (layers.reach && touching) {
    const [x, y] = palms.get(exposure);
    dx = (ball.x - p.head[0]) * 10 - x;
    dy = (ball.y - p.head[1]) * 10 - y;
  }
  const ink = flex(layers.ink, layers.reach, dx, dy);
  const cut = flex(layers.cut, layers.crease, dx, dy);
  const weight = Math.max(0.85, 0.96 / k);
  const place = () => {
    ctx.save();
    if (cel) {
      ctx.translate(...p.head);
      ctx.scale(0.1, 0.1);
    }
    ctx.fillStyle = colors[name];
    ctx.strokeStyle = colors.paper;
    ctx.lineWidth = weight * (cel ? 10 : 1);
  };
  place();
  ctx.stroke(ink);
  ctx.fill(ink);
  ctx.save();
  ctx.clip(ink);
  ctx.fillStyle = colors.paper;
  ctx.fill(cut);
  if (k < 0.8) {
    ctx.lineWidth = (cel ? 10 : 1) * (0.13 / k);
    ctx.stroke(cut);
  }
  if (edge || rimCut) {
    ctx.lineWidth = exposure > 45 ? 12 : 7;
    if (edge) ctx.stroke(edge);
    if (rimCut) {
      ctx.translate(dx, dy);
      ctx.stroke(rimCut);
    }
  }
  ctx.restore();
  if (loose) ctx.fill(loose);
  ctx.restore();
  if (!grip && !front) return;
  // The cut for the arm across the face is inside the main silhouette.
  // Only restore the part of the trailing arm that the help defender covers;
  // stroking it twice in full would detach the shoulder from the chest.
  return {
    grip() {
      if (!grip) return;
      place();
      ctx.translate(dx, dy);
      ctx.fill(grip);
      ctx.restore();
    },
    contact(defender) {
      if (!front || !defender || !contest[exposure]) return;
      ctx.save();
      ctx.translate(...defender.head);
      ctx.scale(0.1, 0.1);
      ctx.clip(drawing(contest[exposure], exposure).ink);
      ctx.translate((p.head[0] - defender.head[0]) * 10, (p.head[1] - defender.head[1]) * 10);
      ctx.strokeStyle = colors.paper;
      ctx.lineWidth = weight * 10;
      ctx.stroke(front);
      ctx.restore();
      place();
      ctx.fill(front);
      ctx.clip(front);
      ctx.fillStyle = colors.paper;
      ctx.fill(cut);
      ctx.restore();
    },
  };
}
