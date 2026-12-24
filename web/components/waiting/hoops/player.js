/** Baked contours, including the negative space between crossing limbs.
 * Each subpath is a count and that many unsigned XY pairs. The local tile
 * is 160 units square, with the head at (80,40); stature is 100 units. */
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
  const unit = camera.k * player.scale;
  if (player.opacity === 0) return;
  ctx.save();
  ctx.globalAlpha *= player.opacity ?? 1;
  ctx.translate(camera.x(player.x), camera.y(player.y));
  ctx.scale(unit, unit);
  ctx.fillStyle = rgb(tone);
  ctx.strokeStyle = rgb(surface);
  ctx.lineWidth = Math.max(1.6, 1.1 / unit);
  drawContour(ctx, player.shape);
  // A baked profile shares its outline with the neck and shoulders.
  // The circular overlay would cut that connection at the jaw.
  if (!player.integratedHead) {
    ctx.beginPath();
    ctx.arc(0, 0, 7.65, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fill();
  }
  // The shooting arm crosses the chest and face. Keep its silhouette
  // in front of both, with the held ball drawn last by drawHoopsFrame.
  if (player.nearArm) drawContour(ctx, player.nearArm, !player.seams);
  // Open cut lines instead of a ring that detaches the deltoid.
  if (player.seams) {
    ctx.lineWidth = Math.max(0.7, 0.62 / unit);
    ctx.beginPath();
    for (const [start, ...points] of contours(player.seams)) {
      ctx.moveTo(...start);
      for (const point of points) ctx.lineTo(...point);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawContour(ctx, encoded, outline = true) {
  ctx.beginPath();
  for (const points of contours(encoded)) {
    const [x0, y0] = points[0];
    const [xn, yn] = points.at(-1);
    ctx.moveTo((xn + x0) / 2, (yn + y0) / 2);
    for (let i = 0; i < points.length; i++) {
      const [x, y] = points[i];
      const [u, v] = points[(i + 1) % points.length];
      ctx.quadraticCurveTo(x, y, (x + u) / 2, (y + v) / 2);
    }
    ctx.closePath();
  }
  if (outline) ctx.stroke();
  ctx.fill('evenodd');
}
