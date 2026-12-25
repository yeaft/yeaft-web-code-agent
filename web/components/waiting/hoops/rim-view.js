/** Depth order above the basket. Use film coordinates throughout; the
 * waiting stage adds the score and extends the scene beyond the crop. */
import { blend, rgb } from '../stage.js';
import { hardwood } from './rim-court.js';
import { athlete, grip, kit } from './rim-figure.js';

const turn = Math.PI * 2;

function glass(ctx, c) {
  const steel = rgb(c.graphite);
  const edge = rgb(blend(c.graphite, c.white, 0.26));
  ctx.fillStyle = rgb(c.white, 0.1);
  ctx.fillRect(-5, 1.56, 10, 4);
  ctx.fillStyle = steel;
  for (const sign of [-1, 1]) {
    ctx.fillRect(sign * 5 - 0.12, 1.38, 0.22, 4);
    ctx.fillRect(sign * 0.31 - 0.11, 2.45, 0.22, 3);
  }
  ctx.fillRect(-0.57, 1.48, 1.14, 1.19);
  ctx.fillRect(-5.96, 1.14, 11.92, 0.39);
  ctx.fillRect(-4.99, 1.5, 9.98, 0.38);
  ctx.fillStyle = rgb(blend(c.graphite, c.white, 0.12));
  ctx.fillRect(-5.96, 1.14, 11.92, 0.07);
  ctx.fillRect(-0.48, 1.68, 0.96, 0.72);
  ctx.fillStyle = edge;
  for (const sign of [-1, 1]) {
    ctx.fillRect(0.35 * sign, 1.76, 0.07, 0.07);
    ctx.fillRect(0.35 * sign, 2.26, 0.07, 0.07);
    ctx.fillRect(0.58 * sign, 1.57, 4.12 * sign, 0.06);
    ctx.fillRect(0.58 * sign, 1.74, 4.12 * sign, 0.05);
    ctx.fillRect(4.93 * sign, 1.73, 0.04, 4);
    ctx.fillStyle = rgb(c.white, 0.46);
    ctx.fillRect(4.73 * sign, 1.84, 0.036, 4);
    ctx.fillRect(4.11 * sign, 1.84, 0.04, 4);
    ctx.fillRect(1.48 * sign, 1.8, 0.06, 1.52);
    ctx.fillRect(1.48 * sign, 3.32, -sign * 1.48, 0.06);
    ctx.fillStyle = rgb(c.rim);
    ctx.fillRect(0.36 * sign, 2.61, 0.05 * sign, 2.9);
    ctx.fillStyle = edge;
  }
  ctx.fillStyle = rgb(blend(c.rim, c.umber, 0.25));
  ctx.fillRect(-0.39, 0.92, 0.78, 0.23);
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
    ctx.strokeStyle = rgb(c.umber, 0.22 * opacity);
    ctx.lineWidth = 0.037;
    ctx.stroke();
    ctx.strokeStyle = rgb(c.white, 0.94 * opacity);
    ctx.lineWidth = 0.021;
    ctx.stroke();
  }
  for (let row = 0; row < 4; row++) {
    mesh(row, front, front ? 1 : 0.83);
    if (front) mesh(row, false, clamp((time - 58.87 + row * 0.29) / 0.9));
  }
  ctx.beginPath();
  ctx.arc(0, 0, 1, front ? 0 : Math.PI, front ? Math.PI : turn);
  ctx.strokeStyle = rgb(blend(c.rim, c.umber, 0.56));
  ctx.lineWidth = 0.095;
  ctx.stroke();
  ctx.strokeStyle = rgb(blend(c.rim, c.ball, 0.23));
  ctx.lineWidth = 0.067;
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

function basketball(ctx, ball, c, time) {
  ctx.save();
  ctx.translate(ball.x, ball.y);
  ctx.scale(ball.radius, ball.radius);
  const flight = Math.max(0, Math.min(1, (time - 51) / 4));
  const light = ctx.createRadialGradient(-0.36, -0.5, 0.04, 0, 0, 1.05);
  light.addColorStop(0, rgb(blend(c.ball, c.white, 0.13 - 0.11 * flight)));
  light.addColorStop(0.45, rgb(blend(c.rim, c.umber, 0.36 + 0.16 * flight)));
  light.addColorStop(1, rgb(blend(c.rim, c.umber, 0.9)));
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, turn);
  ctx.fillStyle = light;
  ctx.fill();
  ctx.lineWidth = Math.max(0.045, 0.69 / ball.radius);
  ctx.strokeStyle = rgb(blend(c.umber, c.graphite, 0.44));
  ctx.stroke();
  ctx.clip();
  ctx.rotate(time * 0.32);
  ctx.strokeStyle = rgb(c.graphite, 0.62 - 0.18 * flight);
  ctx.lineWidth = 0.037;
  const spin = Math.sin(time * 0.74);
  ctx.beginPath();
  ctx.moveTo(-1, 0);
  ctx.quadraticCurveTo(0, spin, 1, 0);
  ctx.moveTo(0, -1);
  ctx.quadraticCurveTo(-0.36, 0, 0, 1);
  for (const sign of [-1, 1]) {
    ctx.moveTo(sign * 0.44, -0.92);
    ctx.bezierCurveTo(sign * 1.1, -0.3, sign * 0.08, 0.28, sign * 0.65, 0.8);
  }
  ctx.stroke();
  ctx.restore();
}

function visible({ head, waist, left, right, radius }) {
  const pad = 2 * radius;
  const points = [head, waist, ...Object.values(left), ...Object.values(right)];
  return points.some(([x, y]) => x >= -57 - pad && x <= 537 + pad && y >= -pad && y <= 270 + pad);
}

function action(ctx, colors, { players, ball, overhead }, scale) {
  const { time } = overhead;
  const palette = kit(colors);
  ctx.fillStyle = rgb(colors.umber, 0.13);
  for (const [name, { left, right, radius }] of Object.entries(players)) {
    if ((name === 'hero' || name === 'help') && time > 39 && time < 51) continue;
    for (const { toe, ankle } of [left, right]) {
      ctx.beginPath();
      ctx.ellipse((ankle[0] + toe[0]) / 2, (ankle[1] + toe[1]) / 2 + radius * 0.45,
        radius * 1.25, radius * 0.38, Math.atan2(toe[1] - ankle[1], toe[0] - ankle[0]), 0, turn);
      ctx.fill();
    }
  }
  // The closing defender cuts across the first dribble; later the blocker
  // reaches over the white jersey while the two rebounders compete for space.
  const draw = role => {
    const player = players[role];
    if (player && visible(player)) athlete(ctx, role, player, palette, time, scale);
  };
  draw('lead');
  draw('trail');
  draw('pass');
  draw('corner');
  draw('cutter');
  draw('wide');
  if (time >= 21) draw('guard');
  draw('wing');
  draw('box');
  draw('rebound');
  draw('hero');
  if (time < 45) {
    basketball(ctx, ball, colors, time);
    if (players.hero) grip(ctx, players.hero, palette, time);
  }
  if (time < 21) draw('guard');
  draw('help');
  if (time >= 40) basket(ctx, colors, overhead, false);
  if (time >= 45) basketball(ctx, ball, colors, time);
  if (time >= 40) basket(ctx, colors, overhead, true);
}

export function drawOverhead(ctx, camera, colors, capture, width) {
  ctx.save();
  ctx.translate(camera.x(0), camera.y(0));
  ctx.scale(camera.k, camera.k);
  ctx.save();
  ctx.beginPath();
  ctx.rect(-58, -1, 596, 272);
  ctx.clip();
  hardwood(ctx, capture.overhead.floor, colors);
  action(ctx, colors, capture, camera.k);
  // The film is 16:9. Extend only the apron into the 11:5 stage, then feather
  // back to the chat surface; keep the whole reference gate at full opacity.
  const mask = ctx.createLinearGradient(-57, 0, 537, 0);
  for (const [at, alpha] of [[0, 0], [0.09, 1], [0.91, 1], [1, 0]]) mask.addColorStop(at, rgb(colors.surface, alpha));
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = mask;
  ctx.fillRect(-59, -1, 598, 272);
  ctx.restore();
  if (width > 594 * camera.k) {
    // Continue only the quiet linework into the transcript, behind the
    // already feathered picture. No second full-width canvas or matte.
    ctx.globalCompositeOperation = 'destination-over';
    hardwood(ctx, capture.overhead.floor, colors, true);
  }
  ctx.restore();
}
