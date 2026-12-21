/** Round, jointed figures. Each continuous stroke gets a narrow keyline so
 * overlapping limbs are readable even on the smallest waiting stage. */
import { blend, rgb } from '../stage.js';
import { JOINT as J } from './tracks.js';

const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

export function drawPlayer(ctx, camera, player, tone, surface, ball, sinceRelease) {
  const h = player.size * camera.k;
  const gap = Math.max(0.56, h * 0.014);
  const ink = rgb(blend(surface, tone, player.presence));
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

  function leg(side) {
    const ankle = p[J.ankleL + side];
    const toe = p[J.toeL + side];
    const heel = p[J.heelL + side];
    // Keep a foot visible even when the camera sees the shoe end-on.
    const dx = toe[0] - heel[0];
    const dy = toe[1] - heel[1];
    const length = Math.max(h * 0.065, Math.hypot(dx, dy));
    const sole = [ankle[0], ankle[1] + h * 0.042];
    const tip = [sole[0] + h * 0.095 * dx / length, sole[1] + h * 0.061 * dy / length];
    stroke(0.073, ink, p[J.hipL + side], p[J.kneeL + side], ankle, sole, tip);
  }

  function arm(side) {
    const wrist = p[J.wristL + side];
    const elbow = p[J.elbowL + side];
    const forearm = Math.atan2(wrist[1] - elbow[1], wrist[0] - elbow[0]);
    let angle = forearm;
    let spread = 0;
    if (ball) {
      const dx = ball.x - wrist[0], dy = ball.y - wrist[1];
      const distance = Math.hypot(dx, dy);
      spread = Math.max(0, Math.min(1, (0.25 - distance / h) * 10));
      // Curl along the near surface, not through the middle of the ball.
      const contact = Math.atan2(dy, dx) + (side ? 1 : -1) * 0.68;
      angle += Math.atan2(Math.sin(contact - angle), Math.cos(contact - angle)) * spread;
      if (side && sinceRelease > 0) {
        // Follow through: palm turns down before the elbow relaxes.
        const snap = Math.min(1, sinceRelease / 105, Math.max(0, (520 - sinceRelease) / 220));
        angle += (0.64 - angle) * snap;
        spread = Math.max(spread, snap);
      }
    }
    const cuff = [wrist[0] - Math.cos(forearm) * 0.042 * h, wrist[1] - Math.sin(forearm) * 0.042 * h];
    stroke(0.056, ink, p[J.shoulderL + side], elbow, cuff);
    // A slim wrist, broad palm, thumb and two groups of fingers. Draw the
    // outline once around the union so it never cuts between the fingers.
    const cos = h * Math.cos(angle), sin = h * Math.sin(angle);
    const hand = (x, y) => [wrist[0] + x * cos - y * sin, wrist[1] + x * sin + y * cos];
    const turn = side ? 1 : -1;
    for (const outline of [true, false]) {
      ctx.strokeStyle = outline ? edge : ink;
      function line(width, ...points) {
        ctx.beginPath();
        ctx.moveTo(...points[0]);
        for (let i = 1; i < points.length; i++) ctx.lineTo(...points[i]);
        ctx.lineWidth = h * width + (outline ? gap * 1.15 : 0);
        ctx.stroke();
      }
      line(0.037, outline ? wrist : cuff, wrist, hand(0.026, 0));
      line(0.051, hand(0.022, 0), hand(0.044, 0));
      line(0.018, hand(0.019, 0), hand(0.04, -turn * (0.024 + 0.015 * spread)));
      line(0.021, hand(0.042, -turn * 0.011), hand(0.073, -turn * 0.013), hand(0.093, turn * (0.001 - spread * 0.008)));
      line(0.025, hand(0.042, turn * 0.011), hand(0.07, turn * 0.01), hand(0.08, turn * 0.021));
    }
  }

  const nearLeg = player.legLNear ? 0 : 1;
  leg(1 - nearLeg);
  if (!player.armLFront) arm(0);
  if (!player.armRFront) arm(1);
  stroke(0.142, ink, hip, shoulder);
  leg(nearLeg);
  if (player.armLFront) arm(0);
  if (player.armRFront) arm(1);
  ctx.beginPath();
  ctx.arc(...head, h * 0.076, 0, Math.PI * 2);
  ctx.strokeStyle = edge;
  ctx.lineWidth = 2 * gap;
  ctx.stroke();
  ctx.fillStyle = ink;
  ctx.fill();
}
