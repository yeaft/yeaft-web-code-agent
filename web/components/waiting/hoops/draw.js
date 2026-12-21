/** Players and basket share a camera throughout the possession. */
import { blend, rgb } from '../stage.js';
import { drawBall } from './ball.js';
import { drawCourt, drawNet } from './court.js';
import { drawPlayer } from './player.js';
import { JOINT } from './tracks.js';

function shadow(ctx, x, y, radius, color, alpha) {
  ctx.fillStyle = rgb(color, alpha);
  ctx.beginPath();
  ctx.ellipse(x, y, radius, Math.max(0.55, radius * 0.12), 0, 0, Math.PI * 2);
  ctx.fill();
}

export function drawHoopsFrame(ctx, { play, camera, width, colors, core, backdrop }) {
  const { players, ball } = play.capture;
  const drawn = { x: camera.x(ball.x), y: camera.y(ball.y), radius: camera.k * ball.radius };
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (backdrop) {
    drawCourt(backdrop, camera, colors, width);
    drawNet(backdrop, camera, colors, play, false);
    drawNet(backdrop, camera, colors, play, true);
  }
  drawCourt(ctx, camera, colors, width);
  const distant = blend(colors.soft, colors.surface, 0.31);
  // Contact shadows locate the floor even when both feet are in the air.
  for (const { points, size, floorL, floorR, presence } of Object.values(players)) {
    const x = (points[JOINT.ankleL][0] + points[JOINT.ankleR][0]) / 2;
    shadow(ctx, camera.x(x), camera.y((floorL + floorR) / 2), size * camera.k * 0.19, colors.ink, 0.1 * presence);
  }
  const lift = Math.max(0, ball.floor - ball.y - ball.radius);
  shadow(ctx, drawn.x, camera.y(ball.floor), drawn.radius, colors.ink, 0.19 / (1 + lift / 40));
  if (ball.hidden) drawBall(ctx, drawn, colors);
  let nearHand;
  for (const role of ['wing', 'big', 'guard', 'hero']) {
    const player = players[role];
    if (!player || player.presence < 0.01) continue;
    const tone = role === 'hero' ? colors.ink : role === 'guard' ? colors.soft : distant;
    nearHand = drawPlayer(ctx, camera, player, tone, colors.surface, role === 'hero' ? drawn : null, play.capture.sinceRelease);
  }
  drawNet(ctx, camera, colors, play, false);
  if (!ball.hidden) {
    drawBall(ctx, drawn, colors);
    nearHand?.();
  }
  drawNet(ctx, camera, colors, play, true);

  if (play.points > 0) {
    const scale = core.height / 100;
    ctx.font = `600 ${10 * scale}px ${colors.font}`;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = rgb(colors.text);
    const score = String(play.points);
    const left = core.x + 7 * scale, top = core.y + 16 * scale;
    ctx.strokeStyle = rgb(colors.surface);
    ctx.lineWidth = 2.5 * scale;
    ctx.strokeText(score, left, top);
    ctx.fillText(score, left, top);
  }
}
