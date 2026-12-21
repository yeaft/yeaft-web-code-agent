/** A side elevation of the entire basket, registered to the flight path. */
import { rgb } from '../stage.js';
import { HOOP, HOOP_RADIUS } from './choreography.js';

export function drawCourt(ctx, camera, colors, width) {
  const { x, y, k } = camera;
  ctx.lineWidth = Math.max(0.75, k * 1.65);
  ctx.strokeStyle = rgb(colors.line);
  ctx.beginPath();
  ctx.moveTo(0, y(-20));
  ctx.lineTo(width, y(-20));
  ctx.stroke();
  if (x(274) > width || x(422) < 0 || y(-155) < 0) return;
  // Avoid a disconnected support poking out of the top on wide displays.
  ctx.save();
  ctx.globalAlpha *= Math.min(1, y(-155) / 12);

  function path(...points) {
    ctx.beginPath();
    for (const [px, py] of points) ctx.lineTo(x(px), y(py));
    ctx.stroke();
  }
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = rgb(colors.rig, 0.68);
  ctx.lineWidth = Math.max(1.6, k * 6);
  path([332, -177], [366, -177], [397, -51], [397, -2]);
  ctx.lineWidth = Math.max(0.8, k * 2.6);
  path([336, -159], [375, -140], [348, -177]);
  path([381, -52], [409, -52], [419, 0], [376, 0], [381, -52]);
  ctx.fillStyle = rgb(colors.rig, 0.26);
  ctx.fill();
  ctx.strokeStyle = rgb(colors.rig);
  path([304, -147], [339, -156], [339, -210], [304, -201], [304, -147]);
  ctx.fillStyle = rgb(colors.rig, 0.1);
  ctx.fill();
  ctx.lineWidth = Math.max(0.65, k * 1.6);
  path([307, -156], [322, -160], [322, -180], [307, -176], [307, -156]);
  ctx.strokeStyle = rgb(colors.rim);
  ctx.lineWidth = Math.max(1.1, k * 3);
  path([297, -155], [305, -155]);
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
  const t = Math.max(0, play.sinceMake);
  const kick = Math.sin(t * 19) * Math.exp(-t * 5);
  const side = play.id === 'layup' ? -1 : 1;
  const depth = (play.capture.ball.y - HOOP[1]) / HOOP_RADIUS;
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
        const dy = (2 + 0.72 * kick) * u + tilt * 0.22 * radius * Math.sin(a);
        if (j === 0) ctx.moveTo(x + r * dx, y + r * dy);
        else ctx.lineTo(x + r * dx, y + r * dy);
      }
    }
  }
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(x, y, r, r * 0.22, 0, front ? 0 : Math.PI, front ? Math.PI : 2 * Math.PI);
  ctx.lineWidth = Math.max(1, r * 0.23);
  ctx.strokeStyle = rgb(colors.rim);
  ctx.stroke();
  ctx.restore();
}
