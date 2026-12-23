/** A projected basket, registered to the flight path. */
import { rgb } from '../stage.js';
import { BOARD_X, CORNER_DEPTH, courtAxes, drawFloor, FOOT, HOOP, MID_X } from './floor.js';

const HOOP_RADIUS = 0.75 * FOOT;

export function drawCourt(ctx, camera, colors, width) {
  drawFloor(ctx, camera, colors);
  drawBasket(ctx, camera, colors, width, 1);
  if (camera.baseline) return;
  // The opposite end is visible on a wide transcript, beyond midcourt.
  const [a, b] = courtAxes(camera);
  const length = 2 * (HOOP[0] - MID_X);
  const far = {
    ...camera,
    x: x => camera.x(2 * HOOP[0] + a * length - x),
    y: y => camera.y(y + b * length),
  };
  if (far.x(274) < 0) return;
  drawBasket(ctx, far, colors, width, -1);
  drawNet(ctx, far, colors, null, false);
  drawNet(ctx, far, colors, null, true);
}

function drawBasket(ctx, camera, colors, width, direction) {
  const { x, y, k } = camera;
  if (y(-155) < 0) return;
  if (!camera.baseline && (Math.min(x(274), x(422)) > width || Math.max(x(274), x(422)) < 0)) return;
  // Avoid a disconnected support poking out of the top on wide displays.
  ctx.save();
  ctx.globalAlpha *= Math.min(1, y(-155) / 12);

  const [a, b, c, d] = courtAxes(camera);
  function project(px, py, z = 0) {
    const depth = HOOP[0] - px;
    return [HOOP[0] + a * depth + direction * c * z, py + direction * b * depth + d * z];
  }
  function path(...points) {
    ctx.beginPath();
    for (const point of points) {
      const [px, py] = project(...point);
      ctx.lineTo(x(px), y(py));
    }
    ctx.stroke();
  }
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = rgb(colors.rig, 0.68);
  ctx.lineWidth = Math.max(1.6, k * 6);
  path([307, -177], [366, -177], [397, -51], [397, -2]);
  ctx.lineWidth = Math.max(0.8, k * 2.6);
  path([307, -159], [375, -140], [348, -177]);
  path([381, -52], [409, -52], [419, 0], [376, 0], [381, -52]);
  ctx.fillStyle = rgb(colors.rig, 0.26);
  ctx.fill();
  ctx.strokeStyle = rgb(colors.rig);
  function glass(z, height) {
    return [BOARD_X, -height * FOOT, z * FOOT];
  }
  path(glass(3, 9.5), glass(-3, 9.5), glass(-3, 13), glass(3, 13), glass(3, 9.5));
  ctx.fillStyle = rgb(colors.rig, 0.1);
  ctx.fill();
  ctx.lineWidth = Math.max(0.65, k * 1.6);
  path(glass(1, 10), glass(-1, 10), glass(-1, 11.5), glass(1, 11.5), glass(1, 10));
  ctx.strokeStyle = rgb(colors.rim);
  ctx.lineWidth = Math.max(1.1, k * 3);
  path([HOOP[0] + HOOP_RADIUS, HOOP[1]], [BOARD_X, HOOP[1]]);
  ctx.restore();
}

/** Paint the back half before the ball, the front half over it. Displace
 * each row of knots only as the ball reaches it, then let the net recoil. */
export function drawNet(ctx, camera, colors, play, front) {
  const x = camera.x(HOOP[0]);
  const y = camera.y(HOOP[1]);
  if (y <= 0) return;
  ctx.save();
  ctx.globalAlpha *= Math.min(1, y / 12);
  const r = HOOP_RADIUS * camera.k;
  const ratio = camera.corner ? CORNER_DEPTH : 0.24;
  const t = Math.max(0, play?.sinceMake ?? 0);
  const kick = Math.sin(t * 19) * Math.exp(-t * 5);
  const side = camera.baseline ? -1 : 1;
  const depth = play ? (play.capture.ball.y - HOOP[1]) / HOOP_RADIUS : 0;
  const tilt = front ? 1 : -1;
  ctx.lineWidth = Math.max(0.48, r * 0.095);
  ctx.strokeStyle = rgb(colors.net, front ? 0.86 : 0.46);
  ctx.beginPath();
  for (let i = 0; i < 4; i++) {
    for (const step of [0, 1]) {
      for (let j = 0; j <= 3; j++) {
        const u = j / 3;
        const swell = t > 0 ? Math.max(0, 1 - Math.abs(depth - u * 2) / 0.95) : 0;
        const a = Math.PI * (i + ((j + step) % 2)) / 4;
        const radius = 1 - 0.47 * u + 0.24 * swell * u;
        const dx = radius * Math.cos(a) + side * u * kick * 0.48;
        const dy = (2 + 0.72 * kick) * u + tilt * ratio * radius * Math.sin(a);
        if (j === 0) ctx.moveTo(x + r * dx, y + r * dy);
        else ctx.lineTo(x + r * dx, y + r * dy);
      }
    }
  }
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(x, y, r, r * ratio, 0, front ? 0 : Math.PI, front ? Math.PI : 2 * Math.PI);
  ctx.lineWidth = Math.max(1, r * 0.23);
  ctx.strokeStyle = rgb(colors.rim);
  ctx.stroke();
  ctx.restore();
}
