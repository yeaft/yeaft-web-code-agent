/** Floor, players, net, ball and glass in depth order for the overhead shot. */
import { rgb } from '../stage.js';
import { drawBall } from './ball.js';
import { drawPainting, drawPlayer } from './player.js';

const turn = Math.PI * 2;
function floor(ctx, camera, colors, [x, y, u, v]) {
  const w = Math.hypot(u - x, v - y);
  const scale = camera.k * w;
  ctx.save();
  ctx.translate(camera.x((x + u) / 2), camera.y((y + v) / 2));
  ctx.rotate(Math.atan2(v - y, u - x));
  ctx.scale(scale, scale);
  ctx.fillStyle = rgb(colors.line, 0.29);
  ctx.strokeStyle = rgb(colors.line);
  ctx.lineWidth = Math.max(0.006, 0.86 / scale);
  ctx.beginPath();
  ctx.moveTo(-0.74, 1.6);
  ctx.lineTo(-0.5, 0);
  ctx.lineTo(0.5, 0);
  ctx.lineTo(0.74, 1.6);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(0, 0, 0.375, 0.25, 0, Math.PI, turn);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(0, 0, 0.375, 0.29, 0, 0, Math.PI);
  ctx.setLineDash([0.068, 0.064]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  // Depth contracts as the lens tips down over the paint.
  const top = 0.67 - Math.min(0.23, Math.max(0, (w - 245) / 1000));
  ctx.ellipse(0, top + 0.22, 0.27, 0.22, 0, Math.PI, turn);
  ctx.lineTo(0.27, 1.2);
  ctx.moveTo(-0.27, top + 0.22);
  ctx.lineTo(-0.27, 1.2);
  for (const sign of [-1, 1]) {
    ctx.moveTo(sign * 0.375, 0);
    ctx.lineTo(sign * 0.47, 1.6);
    for (const t of [0.09, 0.27, 0.46, 0.68]) {
      const a = sign * (0.5 + 0.15 * t);
      ctx.moveTo(a, t);
      ctx.lineTo(a + sign * 0.04, t);
      ctx.moveTo(sign * (0.375 + t * 0.059), t);
      ctx.lineTo(sign * (0.336 + t * 0.059), t);
    }
  }
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(0, 0.93, 1.46, 1.3, 0, Math.PI, turn);
  ctx.moveTo(-7, -0.75);
  ctx.lineTo(7, -0.75);
  ctx.moveTo(0.32, -0.75);
  ctx.ellipse(0, -0.75, 0.32, 0.14, 0, 0, turn);
  ctx.stroke();
  ctx.restore();
}

function basket(ctx, camera, colors, { rim, time }, foreground) {
  const r = camera.k * rim.r;
  if (time < 37) return;
  ctx.save();
  ctx.translate(camera.x(rim.x), camera.y(rim.y));
  ctx.rotate(rim.roll * Math.PI / 180);
  ctx.scale(r, r);
  if (foreground) {
    // The top edge of the glass cuts across the near side of the picture.
    const width = 5.9;
    ctx.fillStyle = rgb(colors.rig, 0.8);
    ctx.fillRect(-width, 1.23, width * 2, 0.22);
    ctx.fillRect(-0.17, 0.94, 0.34, 0.31);
    ctx.fillRect(-0.34, 1.45, 0.68, 0.39);
    ctx.strokeStyle = rgb(colors.rig);
    ctx.lineWidth = 0.065;
    ctx.strokeRect(-1.25, 1.47, 2.5, 1.47);
    ctx.strokeRect(-width + 0.7, 1.47, 2 * width - 1.4, 3.2);
  }
  // Looking through the rim, the mesh recedes toward a smaller opening.
  // It follows the impact, then springs back as the ball passes below it.
  const stretch = Math.max(0, Math.min(1, (time - 57) / 2, (65 - time) / 6));
  const point = (angle, t) => {
    const radius = 0.96 - (0.46 - 0.14 * stretch) * t;
    return [radius * Math.cos(angle) - stretch * t * 0.15,
      radius * 0.94 * Math.sin(angle) + (0.1 + stretch * 0.37) * t];
  };
  ctx.beginPath();
  for (let i = 0; i < 12; i++) {
    const angle = turn * i / 12;
    for (let j = 0; j < 3; j++) {
      const a = angle + (j % 2) * turn / 24;
      if (foreground !== (Math.sin(a) >= 0)) continue;
      for (const side of [-1, 1]) {
        ctx.moveTo(...point(a, j / 3));
        ctx.lineTo(...point(a + side * turn / 24, (j + 1) / 3));
      }
    }
  }
  ctx.strokeStyle = rgb(colors.surface, 0.8);
  ctx.lineWidth = Math.max(0.034, 0.85 / r);
  ctx.stroke();
  ctx.strokeStyle = rgb(colors.net, 0.85);
  ctx.lineWidth = Math.max(0.017, 0.44 / r);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(0, 0, 1, 0.94, 0, foreground ? 0 : Math.PI, foreground ? Math.PI : turn);
  ctx.lineCap = 'butt';
  ctx.lineWidth = Math.max(0.12, 2 / r);
  ctx.strokeStyle = rgb(colors.surface);
  ctx.stroke();
  ctx.lineWidth = Math.max(0.078, 1.25 / r);
  ctx.strokeStyle = rgb(colors.rim);
  ctx.stroke();
  ctx.restore();
}

function basketball(ctx, ball, colors, time) {
  drawBall(ctx, ball, colors);
  if (ball.radius < 4) return;
  // A pair of curved seams makes the spin visible as the ball nears the lens.
  ctx.save();
  ctx.translate(ball.x, ball.y);
  ctx.rotate((time - 45) * 0.38);
  ctx.scale(ball.radius, ball.radius);
  ctx.lineWidth = 0.046;
  ctx.strokeStyle = rgb(colors.ink, 0.46);
  ctx.beginPath();
  ctx.moveTo(-0.96, 0);
  ctx.quadraticCurveTo(0, 0.44, 0.96, 0);
  ctx.moveTo(0, -0.96);
  ctx.quadraticCurveTo(-0.42, 0, 0, 0.96);
  for (const sign of [-1, 1]) {
    ctx.moveTo(0.46 * sign, -0.84);
    ctx.bezierCurveTo(sign, -0.46, 0.16 * sign, 0.29, 0.58 * sign, 0.78);
  }
  ctx.stroke();
  ctx.restore();
}

export function drawOverhead(ctx, camera, colors, capture, ball, backdrop) {
  const { players, overhead } = capture;
  const { time } = overhead;
  if (backdrop) {
    floor(backdrop, camera, colors, overhead.key);
    basket(backdrop, camera, colors, overhead, false);
    basket(backdrop, camera, colors, overhead, true);
  }
  floor(ctx, camera, colors, overhead.key);
  const { guard, hero, help, box } = players;
  if (players.wing) drawPlayer(ctx, camera, players.wing, colors.soft, colors.surface);
  drawPlayer(ctx, camera, guard, colors.soft, colors.surface);
  drawPlayer(ctx, camera, box, colors.soft, colors.surface);
  if (players.rebound) {
    ctx.save();
    ctx.globalAlpha *= 0.89;
    drawPlayer(ctx, camera, players.rebound, colors.ink, colors.surface);
    ctx.restore();
  }
  drawPlayer(ctx, camera, hero, colors.ink, colors.surface);
  if (help) drawPlayer(ctx, camera, help, colors.soft, colors.surface);
  if (time >= 60) basketball(ctx, ball, colors, time);
  basket(ctx, camera, colors, overhead, false);
  if (time < 60) basketball(ctx, ball, colors, time);
  if (hero.shape.fingers && time < 45.5) drawPainting(ctx, camera, hero, colors.ink, colors.surface, hero.shape.fingers);
  basket(ctx, camera, colors, overhead, true);
}
