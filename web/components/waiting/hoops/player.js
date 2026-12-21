/** Round, jointed figures. Each continuous stroke gets a narrow keyline so
 * overlapping limbs are readable even on the smallest waiting stage. */
import { blend, rgb } from '../stage.js';
import { JOINT as J } from './tracks.js';

const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

export function drawPlayer(ctx, camera, player, tone, surface, ball) {
  const h = player.size * camera.k;
  const gap = Math.max(0.56, h * 0.014);
  const ink = rgb(blend(surface, tone, player.presence));
  const far = rgb(blend(surface, tone, player.presence * 0.72));
  const edge = rgb(surface, player.presence);
  const p = player.points.map(([x, y]) => [camera.x(x), camera.y(y)]);
  const hip = middle(p[J.hipL], p[J.hipR]);
  const shoulder = middle(p[J.shoulderL], p[J.shoulderR]);
  const head = middle(p[J.top], p[J.neck]);

  function stroke(width, color, ...points) {
    ctx.beginPath();
    ctx.moveTo(...points[0]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(...points[i]);
    ctx.lineWidth = h * width + 2 * gap;
    ctx.strokeStyle = edge;
    ctx.stroke();
    ctx.lineWidth = h * width;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function leg(side, color) {
    const ankle = p[J.ankleL + side];
    const toe = p[J.toeL + side];
    const heel = p[J.heelL + side];
    // Keep a foot visible even when the camera sees the shoe end-on.
    const dx = toe[0] - heel[0];
    const dy = toe[1] - heel[1];
    const length = Math.max(h * 0.065, Math.hypot(dx, dy));
    const sole = [ankle[0], ankle[1] + h * 0.042];
    const tip = [sole[0] + h * 0.095 * dx / length, sole[1] + h * 0.061 * dy / length];
    stroke(0.076, color, p[J.hipL + side], p[J.kneeL + side], ankle, sole, tip);
  }

  function arm(side, color) {
    const wrist = p[J.wristL + side];
    const elbow = p[J.elbowL + side];
    let dx = wrist[0] - elbow[0];
    let dy = wrist[1] - elbow[1];
    if (ball && Math.hypot(wrist[0] - ball.x, wrist[1] - ball.y) < h * 0.17) {
      dx = ball.x - wrist[0];
      dy = ball.y - wrist[1];
    }
    const reach = 0.045 * h / Math.max(1, Math.hypot(dx, dy));
    stroke(0.059, color, p[J.shoulderL + side], elbow, wrist, [wrist[0] + dx * reach, wrist[1] + dy * reach]);
  }

  const nearLeg = player.legLNear ? 0 : 1;
  leg(1 - nearLeg, far);
  if (!player.armLFront) arm(0, far);
  if (!player.armRFront) arm(1, far);
  stroke(0.142, ink, hip, shoulder);
  leg(nearLeg, ink);
  if (player.armLFront) arm(0, ink);
  if (player.armRFront) arm(1, ink);
  ctx.beginPath();
  ctx.arc(...head, h * 0.076, 0, Math.PI * 2);
  ctx.strokeStyle = edge;
  ctx.lineWidth = 2 * gap;
  ctx.stroke();
  ctx.fillStyle = ink;
  ctx.fill();
}
