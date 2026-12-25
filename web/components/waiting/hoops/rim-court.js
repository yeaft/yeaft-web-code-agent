/** Floor markings are ribbons on the hardwood, not screen-space strokes.
 * Units are feet from the middle of the near baseline, +y towards midcourt. */
import { blend, rgb } from '../stage.js';

const pi = Math.PI;
const arc = (cx, cy, r, a = 0, b = 2 * pi, n = 64) => Array.from({ length: n + 1 }, (_, i) => {
  const t = a + (b - a) * i / n;
  return [cx + r * Math.cos(t), cy + r * Math.sin(t)];
});
const stripe = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
function ring(x, y, r, width, a = 0, b = 2 * pi, n) {
  return [...arc(x, y, r + width / 2, a, b, n), ...arc(x, y, r - width / 2, b, a, n)];
}

// Draw the far side of the three-point arc, not a circle under the baseline.
const corner = Math.acos(22 / 23.75);
const lines = [
  stripe(-25, 46.92, 50, 0.16), ring(0, 5.25, 23.75, 0.175, corner, pi - corner),
  stripe(-8, 18.92, 16, 0.16), ring(0, 19, 6, 0.16, 0, pi, 40),
  ring(0, 5.25, 4, 0.155, 0, pi, 44),
];
for (let i = 0; i < 6; i++) {
  const mid = pi + (i + 0.5) * pi / 6;
  lines.push(ring(0, 19, 6, 0.16, mid - 0.094, mid + 0.094, 5));
}
for (const s of [-1, 1]) {
  lines.push(stripe(s * 22 - 0.08, 0, 0.16, 5.25 + 23.75 * Math.sin(corner)),
    stripe(s * 8 - 0.08, 0, 0.16, 19), stripe(s * 6 - 0.08, 0, 0.16, 19),
    stripe(s * 4 - 0.08, 4, 0.16, 1.25), stripe(s * 8, 6.9, s * 0.92, 1),
    stripe(s * 6, 6.9, -s * 0.92, 1), stripe(s * 22, 27.9, s * 3, 0.17));
  for (const y of [11, 14.16, 17.4]) {
    lines.push(stripe(8 * s, y, s, 0.16), stripe(6 * s, y, -0.5 * s, 0.16));
  }
}

// Arced rows of stadium-light reflections. Keep them on the floor when
// the view pans: they run across the wood and stop at the edge of the lane.
const lamps = [], gleams = [], boards = [];
for (let i = -25; i < 25; i++) {
  boards.push(stripe(i, 0, 0.38 + (i & 3) * 0.075, 74));
  boards.push(stripe(i - 0.36, 4 + ((i + 25) * 53 % 41), 0.35, 7));
}
for (let i = -7; i <= 7; i++) {
  const x = i * 2.85;
  const y = 31.32 - x * x * 0.007;
  for (const off of [0, 0.47, 1.13, 1.6]) {
    const quad = stripe(x - 1 + off, y, 0.4, 1.32).map(([a, b]) => [a, b - 0.027 * x * (a - x)]);
    lamps.push(quad);
  }
  if (i % 3) {
    gleams.push(stripe(x - 0.16, y + 2.72, 1.86, 0.8), stripe(x, y + 3.63, 1.67, 1.13));
    gleams.push(stripe(x + 0.65, y + 4.86, 0.67, 0.4));
  }
}

// Stationary details share the same projection. Keep the geometry out of
// the frame loop: only its screen coordinates change as the lens tips.
const disc = [arc(0, 47, 7.6)];
const enamel = [arc(0, 47, 6.9)];
const bridge = [ring(0, 47, 7.1, 0.36), [[-6.5, 46.5], [2.4, 46], [3, 53.8], [4.2, 42], [2.8, 42], [2.6, 45]]];
for (let i = 0; i < 11; i++) {
  const start = -6.5 + i * 0.82;
  const rise = 0.074 * (start + 6.5) ** 2;
  bridge.push([[start, 46.4 + rise], [start + 0.79, 46.4 + 0.074 * (start + 7.32) ** 2], [start, 46.88 + rise]],
    stripe(start, 46.05 - 0.06 * start, 0.13, rise + 0.2));
}
const dial = [], flashes = [], blocks = [], bars = [];
for (const s of [-1, 1]) {
  for (let i = 0; i < 22; i++) {
    const t = s * pi / 2 - 1.25 + 0.115 * i;
    dial.push(ring(0, 47, 8.75, i % 3 ? 0.83 : 1.05, t, t + 0.072, 2));
  }
  flashes.push(stripe(19.2 * s, 30.8, -3.1 * s, 13.9));
  for (let i = 0; i < 6; i++) {
    const y = 32.45 + 2.1 * i;
    if (i % 3 === 0) blocks.push(ring(17.6 * s, y, 0.76, 0.38, 0, 2 * pi, 14));
    else blocks.push([[16.9 * s, y - 0.8], [18.4 * s, y - 0.54], [18.4 * s, y + 0.42],
      [18 * s, y + 0.74], [18 * s, y - 0.08], [17.36 * s, y - 0.18], [17 * s, y + 0.72]]);
  }
  for (let i = 0; i < 11; i++) bars.push(stripe(15.6 * s, 32 + i * 1.11, -0.87 * s, i % 3 === 1 ? 0.65 : 0.3));
}

export function hardwood(ctx, matrix, colors, apron = false) {
  const { maple, paint, white, navy, graphite, cobalt, rim } = colors;
  const [a, b, c, d, e, f, g, h] = matrix;
  function map(x, y) {
    // During the initial pan the near corner goes behind the lens.
    const w = Math.max(0.18, 1 + g * x + h * y);
    return [(a * x + b * y + c) / w, (d * x + e * y + f) / w];
  }
  function fill(color, shapes) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const points of shapes) {
      for (let j = 0; j < points.length; j++) {
        const [u, v] = map(...points[j]);
        if (!j) ctx.moveTo(u, v);
        else ctx.lineTo(u, v);
      }
      ctx.closePath();
    }
    ctx.fill();
  }
  if (apron) {
    fill(rgb(colors.line, 0.78), lines);
    return;
  }
  const stain = ctx.createLinearGradient(0, 0, 70, 270);
  stain.addColorStop(0, rgb(blend(maple, white, 0.09)));
  stain.addColorStop(0.56, rgb(blend(maple, white, 0.33)));
  stain.addColorStop(1, rgb(blend(maple, white, 0.16)));
  ctx.fillStyle = stain;
  ctx.fillRect(-57, 0, 594, 270);
  fill(rgb(white, 0.075), boards);
  fill(rgb(white, 0.4), lamps);
  fill(rgb(white, 0.58), gleams);
  const key = ctx.createLinearGradient(-40, 0, 170, 270);
  key.addColorStop(0, rgb(blend(paint, white, 0.05)));
  key.addColorStop(0.58, rgb(paint));
  key.addColorStop(1, rgb(blend(paint, rim, 0.074)));
  fill(key, [stripe(-8, 0, 16, 19)]);
  fill(rgb(white, 0.016), [stripe(-6, 0, 12, 19)]);
  fill(rgb(white, 0.21), [stripe(-5.4, 13.9, 0.46, 1.33), stripe(-4.84, 13.9, 0.49, 1.28),
    stripe(-3.12, 14.19, 0.6, 1.47), stripe(-2.41, 14.2, 0.63, 1.39), stripe(1.72, 14.2, 1.58, 1.21),
    stripe(5.29, 13.7, 0.6, 1.2), stripe(6.39, 13.48, 0.63, 1.27)]);
  fill(rgb(navy), lines);

  // Original centre medallion and sideline flashes, no lettering or sponsors.
  if (map(0, 37)[1] > -60) {
    fill(rgb(navy), disc);
    fill(rgb(cobalt), enamel);
    fill(rgb(paint), bridge);
    fill(rgb(navy, 0.86), dial);
  }
  if (map(-18, 28)[1] > -40 || map(18, 28)[1] > -40) {
    fill(rgb(blend(rim, colors.umber, 0.67)), flashes);
    fill(rgb(white, 0.92), blocks);
    fill(rgb(navy, 0.8), bars);
  }

  // The crowd is a shallow frieze, only visible beyond the two touchlines.
  for (const s of [1, -1]) {
    const x = s * 25;
    const [near, far] = [map(x, 8), map(x, 68)];
    if (s > 0 ? Math.min(near[0], far[0]) > 580 : Math.max(near[0], far[0]) < -100) continue;
    fill(rgb(paint), [stripe(x, 3, s * 4, 84)]);
    fill(rgb(navy), [stripe(x - 0.06, 3, 0.12, 84), stripe(28 * s, 3, 82 * s, 84)]);
    if (s < 0) {
      fill(rgb(cobalt), [stripe(-29, 12, 1.8, 51)]);
      fill(rgb(white, 0.65), Array.from({ length: 23 }, (_, i) => stripe(-28.5, 15 + i * 1.94, 0.63, 1.2)));
    }
    const shirts = [rgb(graphite), rgb(blend(navy, white, 0.28)), rgb(navy), rgb(blend(cobalt, navy, 0.58)), rgb(blend(white, navy, 0.29))];
    const faces = [rgb(colors.umber), rgb(blend(colors.copper, white, 0.38)), rgb(colors.copper)];
    const hair = rgb(graphite);
    for (let row = 5; row >= 0; row--) {
      for (let j = 31; j > 0; j--) {
        const y = 11 + j * 2.05 + (row % 2);
        const n = (j * 17 + row * 13 + (row + 1) * j * j) % 31;
        const [u, v] = map(s * (29.1 + row * 2.15), y);
        if (u < -90 || u > 570 || v < 0 || v > 401) continue;
        const k = Math.min(17, Math.hypot(a, d) * 0.8 / Math.max(0.3, 1 + g * x + h * y));
        const cy = v - (2.75 + (n % 4) * 0.13) * k;
        ctx.fillStyle = shirts[(n + row) % shirts.length];
        ctx.beginPath();
        ctx.moveTo(u - k, v - 0.93 * k);
        ctx.quadraticCurveTo(u - 1.23 * k, cy + 0.18 * k, u - 0.14 * k, cy + 0.29 * k);
        ctx.quadraticCurveTo(u + 1.23 * k, cy, u + 0.96 * k, v - 0.48 * k);
        ctx.lineTo(u + 0.58 * k, v);
        ctx.lineTo(u - 0.54 * k, v);
        ctx.fill();
        ctx.fillStyle = faces[(n + row) % 3];
        ctx.beginPath();
        ctx.ellipse(u - s * 0.6 * k, v - 0.92 * k, k * 0.51, k * 0.16, s * 0.45, 0, pi * 2);
        ctx.fill();
        ctx.fillStyle = faces[n % 3];
        ctx.beginPath();
        ctx.ellipse(u + 0.29 * s * k, cy, 0.42 * k, 0.58 * k, 0.21 * s, 0, pi * 2);
        ctx.fill();
        ctx.fillStyle = hair;
        ctx.beginPath();
        ctx.arc(u + 0.37 * s * k, cy - k * 0.19, k * 0.47, pi - 0.36, 2 * pi + 0.41);
        ctx.fill();
      }
    }
    if (s > 0) {
      fill(rgb(graphite, 0.91), [stripe(26.9, 29.5, 2.9, 40)]);
      fill(rgb(white, 0.64), Array.from({ length: 16 }, (_, i) => stripe(27.5, 29.9 + 1.95 * i, 1.7, 0.54)));
    }
  }
}
