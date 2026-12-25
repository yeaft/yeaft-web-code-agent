/** Baked contours. Each subpath is a count and that many unsigned XY pairs.
 * The local tile is 160 units square, with the head at (80,40); stature
 * is 100 units. Shape and nearArm are closed, seams and armEdge stay open. */
import { rgb } from '../stage.js';
import { stamps } from './floater.js';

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
  if (player.shape.layers) {
    drawPainting(ctx, camera, player, tone, surface, player.shape.layers);
    return;
  }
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
  // the other player. Keep fabric quieter than the crossing arm.
  ctx.save();
  ctx.clip(body, 'evenodd');
  ctx.lineWidth = Math.max(0.52, 0.42 / unit);
  drawCuts(ctx, player.seams);
  if (arm) {
    // The fill covers half the stroke. Leave the shoulder open so the
    // arm joins the torso instead of looking like a separate piece.
    ctx.lineWidth = Math.max(1.38, 1.24 / unit);
    drawCuts(ctx, player.armEdge);
  }
  ctx.restore();
  if (arm) ctx.fill(arm, 'evenodd');
  ctx.restore();
}

// Painted exposures use cubic and quadratic paths in tenths of a unit.
// Preserve the paint order: ink (0), negative space (-1), or an open
// highlight (positive stroke width). Parse each path only on first use.
// Repeated shapes (shoes, hands, etc.) store a stamp index plus a 2D
// matrix, in hundredths for the basis and tenths for the translation.
export function paintLayer([style, path, a, b, c, d, e, f]) {
  if (typeof path === 'string') return { style, path };
  return { style, path: stamps[path], matrix: { a: a / 100, b: b / 100, c: c / 100, d: d / 100, e, f } };
}

const paintedPaths = new WeakMap();
export function drawPainting(ctx, camera, player, tone, surface, layers) {
  const unit = camera.k * player.scale / 10;
  const ink = rgb(tone), paper = rgb(surface);
  let paths = paintedPaths.get(layers);
  if (!paths) {
    paths = layers.map(layer => {
      const { style, path, matrix } = paintLayer(layer);
      if (!matrix) return [style, new Path2D(path)];
      const placed = new Path2D();
      placed.addPath(new Path2D(path), matrix);
      return [style, placed];
    });
    paintedPaths.set(layers, paths);
  }
  ctx.save();
  ctx.translate(camera.x(player.x), camera.y(player.y));
  if (player.mirror) ctx.scale(-1, 1);
  if (player.rotation) ctx.rotate(player.rotation * Math.PI / 180);
  ctx.scale(unit, unit);
  ctx.globalAlpha *= player.opacity ?? 1;
  ctx.strokeStyle = paper;
  if (layers === player.shape.layers) {
    ctx.lineWidth = Math.max(12, 1 / unit);
    for (const [style, path] of paths) if (style === 0) ctx.stroke(path);
  }
  for (const [style, path] of paths) {
    if (style > 0) {
      ctx.lineWidth = style;
      ctx.stroke(path);
    } else {
      ctx.fillStyle = style === 0 ? ink : paper;
      ctx.fill(path);
    }
  }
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
