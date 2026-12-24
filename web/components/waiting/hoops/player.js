/** Baked contours. Each subpath is a count and that many unsigned XY pairs.
 * The local tile is 160 units square, with the head at (80,40); stature
 * is 100 units. Shape and nearArm are closed, seams and trim stay open. */
import { rgb } from '../stage.js';

export function contours(encoded) {
  const data = atob(encoded);
  const paths = [];
  let pos = 0;
  while (pos < data.length) {
    const count = data.charCodeAt(pos++);
    const points = [];
    for (let i = 0; i < count; i++) {
      points.push([data.charCodeAt(pos++) * 1.9 / 3 - 80, data.charCodeAt(pos++) * 1.9 / 3 - 40]);
    }
    paths.push(points);
  }
  return paths;
}

export function drawPlayer(ctx, camera, player, tone, surface) {
  if (player.opacity === 0) return;
  const unit = camera.k * player.scale;
  const body = outline(player.shape);
  const arm = player.nearArm && outline(player.nearArm);
  ctx.save();
  ctx.globalAlpha *= player.opacity ?? 1;
  ctx.translate(camera.x(player.x), camera.y(player.y));
  ctx.scale(unit, unit);
  ctx.fillStyle = rgb(tone);
  ctx.strokeStyle = rgb(surface);
  ctx.lineWidth = Math.max(1.6, 1.1 / unit);
  ctx.stroke(body);
  ctx.fill(body, 'evenodd');

  // Cut into the figure only: no floating white lines on the court or on
  // the other player. Omit the second hem when the two would read as one.
  ctx.save();
  ctx.clip(body, 'evenodd');
  ctx.lineWidth = Math.max(0.82, 0.79 / unit);
  drawCuts(ctx, player.seams);
  if (player.trim && unit >= 0.52) drawCuts(ctx, player.trim);
  // The sleeve opening follows the entire foreground arm, including the
  // shoulder. Fill outside the clip so the wrist can reach past the face.
  if (arm) {
    ctx.lineWidth *= 2.15;
    ctx.stroke(arm);
  }
  ctx.restore();
  if (arm) ctx.fill(arm, 'evenodd');
  ctx.restore();
}

function drawCuts(ctx, encoded) {
  ctx.beginPath();
  for (const [start, ...points] of contours(encoded)) {
    ctx.moveTo(...start);
    for (const point of points) ctx.lineTo(...point);
  }
  ctx.stroke();
}

function outline(encoded) {
  const path = new Path2D();
  for (const points of contours(encoded)) {
    const [x0, y0] = points[0];
    const [xn, yn] = points.at(-1);
    path.moveTo((xn + x0) / 2, (yn + y0) / 2);
    for (let i = 0; i < points.length; i++) {
      const [x, y] = points[i];
      const [u, v] = points[(i + 1) % points.length];
      path.quadraticCurveTo(x, y, (x + u) / 2, (y + v) / 2);
    }
    path.closePath();
  }
  return path;
}
