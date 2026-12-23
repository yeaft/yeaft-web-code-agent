/** NBA Rule 1, in feet. The rim is the origin of the right half court.
 * Project depth towards the viewer along the same axis as the backboard. */
import { rgb } from '../stage.js';

export const FOOT = 15.5;
export const HOOP = [286, -10 * FOOT];
export const BOARD_X = HOOP[0] + 1.25 * FOOT;
const baseline = 5.25;
const mid = 47 - baseline;
export const MID_X = HOOP[0] - mid * FOOT;
const free = 19 - baseline;
const corner = Math.acos(22 / 23.75);
const tau = Math.PI * 2;

// Build the markings once, not once per frame per compositing layer.
function markings() {
  const paths = [];
  const line = (...points) => paths.push(points);
  function arc(x, radius, from = 0, to = tau) {
    const n = Math.ceil(12 * (to - from));
    const points = [];
    for (let i = 0; i <= n; i++) {
      const a = from + (to - from) * i / n;
      points.push([x + radius * Math.cos(a), radius * Math.sin(a)]);
    }
    line(...points);
  }
  line([mid, -25], [mid, 25]);
  arc(mid, 6);
  arc(mid, 2);
  line([-baseline, -25], [-baseline, 25]);
  line([free, -8], [free, 8]);
  arc(free, 6, -tau / 4, tau / 4);
  for (let i = 0; i < 6; i++) arc(free, 6, tau * (0.25 + i / 12), tau * (0.29 + i / 12));
  arc(0, 4, -tau / 4, tau / 4);
  arc(0, 23.75, corner - tau / 4, tau / 4 - corner);
  for (const sign of [-1, 1]) {
    line([-baseline, sign * 25], [mid, sign * 25]);
    line([-baseline, sign * 22], [23.75 * Math.sin(corner), sign * 22]);
    line([-baseline, sign * 8], [free, sign * 8]);
    line([-1.25, sign * 4], [0, sign * 4]);
    line([28 - baseline, sign * 25], [28 - baseline, sign * 22]);
    for (const d of [7, 8, 11, 14, 17]) line([d - baseline, sign * 8], [d - baseline, sign * 8.6]);
  }
  return paths;
}
const lines = markings();

// Basis vectors of the two court planes (length and width). The basket
// and floor must rotate together, including the depth of the support.
const side = [-1, 0, -0.18, 0.24];
const sin = Math.sqrt(1 - 0.52 ** 2);
const baselineView = [0.52, -sin * 0.24, sin, 0.52 * 0.24];
// The far-corner replay looks diagonally down the sideline. Use an
// orthogonal basis before compressing depth so the corner stripe, basket
// and projected shooting distance agree.
export const CORNER_DEPTH = 0.30;
const yawSin = 0.56;
const yawCos = Math.sqrt(1 - yawSin ** 2);
const cornerView = [-yawCos, yawSin * CORNER_DEPTH, yawSin, yawCos * CORNER_DEPTH];
export const courtAxes = camera => camera.corner ? cornerView : camera.baseline ? baselineView : side;

export function drawFloor(ctx, camera, colors) {
  const scale = camera.k * FOOT;
  ctx.save();
  ctx.translate(camera.x(HOOP[0]), camera.y(0));
  const [a, b, c, d] = courtAxes(camera);
  ctx.transform(a * scale, b * scale, c * scale, d * scale, 0, 0);
  // Stroke in screen space so the foreshortened lines don't vanish.
  ctx.fillStyle = rgb(colors.line, 0.15);
  ctx.beginPath();
  for (const other of [false, true]) {
    if (other) ctx.transform(-1, 0, 0, 1, 2 * mid, 0);
    ctx.fillRect(-baseline, -8, 19, 16);
    for (const points of lines) {
      ctx.moveTo(...points[0]);
      for (let i = 1; i < points.length; i++) ctx.lineTo(...points[i]);
    }
  }
  ctx.restore();
  ctx.strokeStyle = rgb(colors.line, 0.84);
  ctx.lineWidth = Math.max(0.7, scale * 0.155);
  ctx.stroke();
}
