/** The same quiet, open court as the sideline shots, projected from the
 * glass. Floor coordinates are feet from the middle of the near baseline. */
import { rgb } from '../stage.js';

const pi = Math.PI;
const corner = Math.acos(22 / 23.75);
const arc = (cy, r, a = 0, b = 2 * pi, n = 48) => Array.from({ length: n + 1 }, (_, i) => {
  const t = a + (b - a) * i / n;
  return [r * Math.cos(t), cy + r * Math.sin(t)];
});
const key = [[-8, 0], [-8, 19], [8, 19], [8, 0]];
const lines = [
  key, [[-25, 47], [25, 47]], arc(47, 6), arc(47, 2),
  arc(5.25, 23.75, corner, pi - corner), arc(19, 6, 0, pi), arc(5.25, 4, 0, pi),
];
for (let i = 0; i < 6; i++) {
  const mid = pi + (i + 0.5) * pi / 6;
  lines.push(arc(19, 6, mid - 0.094, mid + 0.094, 5));
}
for (const s of [-1, 1]) {
  lines.push([[s * 25, 0], [s * 25, 47]], [[s * 22, 0], [s * 22, 5.25 + 23.75 * Math.sin(corner)]],
    [[s * 4, 4], [s * 4, 5.25]], [[s * 22, 28], [s * 25, 28]]);
  for (const y of [7, 8, 11, 14.16, 17.4]) lines.push([[8 * s, y], [8.7 * s, y]]);
}

export function drawMarkings(ctx, matrix, colors, scale) {
  const [a, b, c, d, e, f, g, h] = matrix;
  ctx.beginPath();
  for (const points of lines) {
    for (let j = 0; j < points.length; j++) {
      const [x, y] = points[j];
      // During the initial pan the near corner goes behind the lens.
      const w = Math.max(0.18, 1 + g * x + h * y);
      const u = (a * x + b * y + c) / w, v = (d * x + e * y + f) / w;
      if (j === 0) ctx.moveTo(u, v);
      else ctx.lineTo(u, v);
    }
    if (points === key) {
      ctx.fillStyle = rgb(colors.line, 0.075);
      ctx.fill();
    }
  }
  ctx.lineWidth = Math.max(1.05, 0.66 / scale);
  ctx.strokeStyle = rgb(colors.line, 0.76);
  ctx.stroke();
}
