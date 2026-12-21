/** Jointed silhouettes. Everything below is measured in hundredths of the
 * player's stature, including the hand (10) and unforeshortened shoe (15). */
import { blend, rgb } from '../stage.js';
import { JOINT as J } from './tracks.js';

const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

// A single curved outline from wrist to fingertips. The thumb opens away
// from the palm as the ball arrives. The fingers curl as a group, not a fork.
function hand(ctx, spread, curl) {
  const thumb = 2.05 + 0.7 * spread;
  ctx.beginPath();
  ctx.moveTo(-0.65, -1.33);
  ctx.bezierCurveTo(1.7, -1.35, 2.7, -thumb, 4.8, -thumb);
  ctx.quadraticCurveTo(5.8, -thumb, 5.2, -1.56);
  ctx.bezierCurveTo(7.5, -1.4, 8.3, curl - 1.65, 9.45, curl - 0.58);
  ctx.quadraticCurveTo(10.05, curl + 0.48, 8.82, curl + 0.51);
  ctx.bezierCurveTo(6.5, curl + 0.58, 4.7, 2.28, 2.2, 1.65);
  ctx.quadraticCurveTo(0.1, 1.27, -0.65, 1.34);
  ctx.closePath();
}

// Heel cup, instep, toe box and sole. Shorten the shoe continuously as the
// player turns towards the lens; rotating the entire shape lifts the heel.
function shoe(ctx, reach) {
  const tip = 4 + 7 * reach;
  ctx.beginPath();
  ctx.moveTo(-2.2, -1.2);
  ctx.quadraticCurveTo(-4.3, 2.1, -3.8, 6.1);
  ctx.quadraticCurveTo(-3.7, 7.4, -2.4, 7.4);
  ctx.bezierCurveTo(0, 7.4, tip, 7.95, tip, 5.95);
  ctx.quadraticCurveTo(tip, 4.7, tip - 1.6, 4.25);
  ctx.bezierCurveTo(tip - 3, 4, 3.2, 2.1, 2.2, -0.5);
  ctx.closePath();
}

export function drawPlayer(ctx, camera, player, tone, surface, ball, sinceRelease) {
  const h = player.size * camera.k;
  const unit = h / 100;
  const gap = Math.max(0.56 / unit, 1.22);
  const ink = rgb(blend(surface, tone, player.presence));
  const edge = rgb(surface, player.presence);
  const p = player.points.map(([x, y]) => [camera.x(x) / unit, camera.y(y) / unit]);
  const hip = middle(p[J.hipL], p[J.hipR]);
  const shoulder = middle(p[J.shoulderL], p[J.shoulderR]);
  const head = middle(p[J.top], p[J.neck]);
  ctx.save();
  ctx.scale(unit, unit);
  ctx.fillStyle = ink;

  function stroke(width, a, b, outline) {
    ctx.beginPath();
    ctx.moveTo(...a);
    ctx.lineTo(...b);
    ctx.lineWidth = outline ? width + 2 * gap : width;
    ctx.strokeStyle = outline ? edge : ink;
    ctx.stroke();
  }

  // Outline both shapes before filling either. This keeps the separating
  // keyline around a crossing limb, never across its wrist or ankle.
  function limb(start, joint, end, width, cuff, extremity) {
    const dx = end[0] - joint[0], dy = end[1] - joint[1];
    const length = Math.hypot(dx, dy);
    const radius = width / 2;
    for (const outline of [true, false]) {
      stroke(width, start, joint, outline);
      ctx.lineWidth = 1.6 * gap;
      ctx.save();
      ctx.translate(...joint);
      ctx.rotate(Math.atan2(dy, dx));
      ctx.beginPath();
      ctx.arc(0, 0, radius, Math.PI / 2, Math.PI * 1.5);
      ctx.quadraticCurveTo(length * 0.45, -radius, length, -cuff);
      ctx.arc(length, 0, cuff, -Math.PI / 2, Math.PI / 2);
      ctx.quadraticCurveTo(length * 0.5, radius * 1.08, 0, radius);
      if (outline) ctx.stroke(); else ctx.fill();
      ctx.restore();
      ctx.save();
      ctx.translate(...end);
      extremity();
      if (outline) ctx.stroke(); else ctx.fill();
      ctx.restore();
    }
  }

  function leg(side) {
    const toe = p[J.toeL + side], heel = p[J.heelL + side];
    const dx = toe[0] - heel[0], dy = toe[1] - heel[1];
    const length = Math.max(7, Math.hypot(dx, dy));
    const reach = Math.min(1, Math.abs(dx) / 8 + Math.abs(dy) / 15);
    const pitch = Math.asin(0.96 * dy / length) * reach;
    limb(p[J.hipL + side], p[J.kneeL + side], p[J.ankleL + side], 7.45, 2.28, () => {
      ctx.scale(dx < 0 ? -1 : 1, 1);
      ctx.rotate(pitch);
      shoe(ctx, reach);
    });
  }

  let nearHand;
  function arm(side) {
    const wrist = p[J.wristL + side], elbow = p[J.elbowL + side];
    const forearm = Math.atan2(wrist[1] - elbow[1], wrist[0] - elbow[0]);
    let flex = 0, spread = 0, curl = 0.72;
    if (ball) {
      const dx = ball.x / unit - wrist[0], dy = ball.y / unit - wrist[1];
      spread = Math.max(0, Math.min(1, (24 - Math.hypot(dx, dy)) / 11));
      // Tangential contact without an atan2 branch cut: a ball crossing
      // behind the wrist must not flip the palm from one limit to the other.
      const contact = Math.atan2(dy, dx) + (side ? 1 : -1) * 0.82;
      flex = Math.sin(contact - forearm) * spread * Math.min(1, Math.hypot(dx, dy) / 6);
      curl -= spread * 1.48;
      if (side && player.delivery) {
        const pose = player.delivery;
        flex += (pose.flex - flex) * pose.weight;
        curl += (pose.curl * 1.7 - curl) * pose.weight;
      }
    }
    function palm() {
      ctx.rotate(forearm + flex);
      ctx.scale(1, side ? 1 : -1);
      hand(ctx, spread, curl);
    }
    limb(p[J.shoulderL + side], elbow, wrist, 5.6, 1.52, palm);
    // The ball covers the far hand, but the near fingers wrap over it.
    if (spread > 0 && sinceRelease < 45 && (side ? player.armRFront : player.armLFront)) {
      nearHand = () => {
        ctx.save();
        ctx.scale(unit, unit);
        ctx.translate(...wrist);
        ctx.fillStyle = ink;
        ctx.globalAlpha *= spread * Math.min(1, (45 - sinceRelease) / 55);
        // Only wrap the fingers over the rim of the ball. At this scale
        // drawing the entire palm on top reads as a hole in the ball.
        ctx.beginPath();
        ctx.rect(-12, -12, 24, 24);
        ctx.arc(ball.x / unit - wrist[0], ball.y / unit - wrist[1], 0.63 * ball.radius / unit, 0, 2 * Math.PI);
        ctx.clip('evenodd');
        palm();
        ctx.fill();
        ctx.restore();
      };
    }
  }

  const nearLeg = player.legLNear ? 0 : 1;
  leg(1 - nearLeg);
  if (!player.armLFront) arm(0);
  if (!player.armRFront) arm(1);
  stroke(14.2, hip, shoulder, true);
  stroke(14.2, hip, shoulder, false);
  leg(nearLeg);
  if (player.armLFront) arm(0);
  if (player.armRFront) arm(1);
  ctx.beginPath();
  ctx.arc(...head, 7.6, 0, Math.PI * 2);
  ctx.strokeStyle = edge;
  ctx.lineWidth = 2 * gap;
  ctx.stroke();
  ctx.fill();
  ctx.restore();
  return nearHand;
}
