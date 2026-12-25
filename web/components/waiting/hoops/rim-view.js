/** Depth order above the basket. Use the same ink, paper and two warm accents
 * as the sideline. No rectangular background or footage on the chat stage. */
import { rgb } from '../stage.js';
import { drawMarkings } from './rim-court.js';
import { figure, tones } from './rim-figure.js';

const turn = Math.PI * 2;

function glass(ctx, c) {
  ctx.fillStyle = rgb(c.surface, 0.82);
  ctx.fillRect(-5, 1.28, 10, 4);
  ctx.strokeStyle = rgb(c.rig, 0.85);
  ctx.lineWidth = 0.039;
  ctx.strokeRect(-5, 1.26, 10, 4.12);
  ctx.strokeRect(-1.5, 1.44, 3, 1.82);
  ctx.lineWidth = 0.23;
  ctx.beginPath();
  ctx.moveTo(-5.96, 1.25);
  ctx.lineTo(5.96, 1.25);
  ctx.moveTo(0, 1.25);
  ctx.lineTo(0, 3.3);
  ctx.stroke();
  ctx.fillStyle = rgb(c.rig);
  ctx.fillRect(-0.49, 1.25, 0.98, 0.68);
  ctx.fillStyle = rgb(c.rim);
  ctx.fillRect(-0.28, 0.99, 0.56, 0.23);
}

function net(ctx, c, time, front) {
  const clamp = x => Math.max(0, Math.min(1, x));
  const pull = clamp((time - 57.15) / 1.56);
  const open = Math.sin(pull * Math.PI);
  const cord = (a, u) => {
    // Knots fixed at the iron. The mouth opens, then the lower rows pull
    // left and curl back around the ball as it passes below the glass.
    const r = 0.97 - (0.56 - 0.15 * open + 0.07 * pull) * u;
    const twist = 0.3 * pull * u;
    return [Math.cos(a + twist) * r - 0.39 * pull * u,
      Math.sin(a + twist) * r + u * (0.12 + 0.65 * pull)];
  };
  function mesh(row, near, opacity) {
    if (opacity <= 0) return;
    ctx.beginPath();
    for (let i = 0; i < 12; i++) {
      const a = turn * (i + 0.5 * (row % 2)) / 12;
      if (near !== (Math.sin(a) >= 0)) continue;
      for (const offset of [-1, 1]) {
        const v = offset * turn / 24;
        ctx.moveTo(...cord(a, row / 4));
        ctx.quadraticCurveTo(...cord(a + v * 0.23, (row + 0.6) / 4), ...cord(a + v, (row + 1) / 4));
      }
    }
    ctx.strokeStyle = rgb(c.surface, 0.85 * opacity);
    ctx.lineWidth = 0.034;
    ctx.stroke();
    ctx.strokeStyle = rgb(c.net, 0.72 * opacity);
    ctx.lineWidth = 0.018;
    ctx.stroke();
  }
  for (let row = 0; row < 4; row++) {
    mesh(row, front, front ? 1 : 0.7);
    if (front) mesh(row, false, clamp((time - 58.87 + row * 0.29) / 0.9));
  }
  ctx.beginPath();
  ctx.arc(0, 0, 1, front ? 0 : Math.PI, front ? Math.PI : turn);
  if (!front) {
    ctx.strokeStyle = rgb(c.surface, 0.78);
    ctx.lineWidth = 0.115;
    ctx.stroke();
  }
  ctx.strokeStyle = rgb(c.rim);
  ctx.lineWidth = 0.079;
  ctx.stroke();
}

function basket(ctx, colors, { rim, time }, foreground) {
  ctx.save();
  ctx.translate(rim.x, rim.y);
  ctx.rotate(rim.roll * Math.PI / 180);
  ctx.scale(rim.r, rim.r * rim.depth);
  net(ctx, colors, time, foreground);
  if (foreground) glass(ctx, colors);
  ctx.restore();
}

function basketball(ctx, ball, c, time, scale) {
  ctx.save();
  ctx.translate(ball.x, ball.y);
  ctx.scale(ball.radius, ball.radius);
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, turn);
  ctx.lineWidth = Math.max(0.048, 0.86 / (ball.radius * scale));
  ctx.strokeStyle = rgb(c.surface);
  ctx.stroke();
  ctx.fillStyle = rgb(c.ball);
  ctx.fill();
  // When the ball comes right up to the lens, a couple of thin seams are
  // enough to show backspin. At dribble size it's the same plain orange dot.
  const close = Math.max(0, Math.min(1, (ball.radius - 14) / 12));
  if (close > 0) {
    ctx.clip();
    ctx.rotate(time * 0.27);
    ctx.strokeStyle = rgb(c.surface, 0.48 * close);
    ctx.lineWidth = 0.043;
    ctx.beginPath();
    ctx.moveTo(-1, 0);
    ctx.quadraticCurveTo(0, Math.sin(time * 0.69), 1, 0);
    ctx.moveTo(0, -1);
    ctx.quadraticCurveTo(-0.36, 0, 0, 1);
    for (const sign of [-1, 1]) {
      ctx.moveTo(sign * 0.45, -1);
      ctx.bezierCurveTo(sign * 1.12, -0.5, sign * 0.2, 0.4, sign * 0.71, 0.84);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function action(ctx, colors, capture, scale) {
  const { players, ball, overhead } = capture;
  const { time } = overhead;
  const exposure = Math.round(time);
  const palette = tones(colors);
  const draw = role => {
    const p = players[role];
    if (p) return figure(ctx, role, p, palette, capture, scale);
  };
  const passer = draw('pass');
  draw('corner');
  draw('cutter');
  draw('wide');
  if (exposure >= 20) draw('guard');
  draw('wing');
  draw('box');
  draw('rebound');
  const shooter = draw('hero');
  if (exposure < 46) {
    basketball(ctx, ball, colors, time, scale);
    passer?.grip();
  }
  shooter?.grip();
  if (exposure < 20) draw('guard');
  draw('help');
  shooter?.contact(players.help);
  if (time >= 40) basket(ctx, colors, overhead, false);
  if (exposure >= 46) basketball(ctx, ball, colors, time, scale);
  if (time >= 40) basket(ctx, colors, overhead, true);
}

export function drawOverhead(ctx, camera, colors, capture) {
  ctx.save();
  ctx.translate(camera.x(0), camera.y(0));
  ctx.scale(camera.k, camera.k);
  ctx.save();
  ctx.beginPath();
  ctx.rect(-57, -1, 594, 272);
  ctx.clip();
  action(ctx, colors, capture, camera.k);
  // Preserve the full 480 × 270 film gate. Let figures enter through the
  // margins of the 11:5 stage without a visible edge on a wide transcript.
  const mask = ctx.createLinearGradient(-57, 0, 537, 0);
  for (const [at, alpha] of [[0, 0], [0.09, 1], [0.91, 1], [1, 0]]) mask.addColorStop(at, rgb(colors.surface, alpha));
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = mask;
  ctx.fillRect(-59, -1, 598, 272);
  ctx.restore();
  ctx.globalCompositeOperation = 'destination-over';
  drawMarkings(ctx, capture.overhead.floor, colors, camera.k);
  ctx.restore();
}
