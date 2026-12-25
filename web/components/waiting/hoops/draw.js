/** Players and basket share a camera throughout the possession. */
import { rgb } from '../stage.js';
import { drawOverhead } from './rim-view.js';
import { drawBall } from './ball.js';
import { drawCourt, drawNet } from './court.js';
import { drawPlayer } from './player.js';

function shadow(ctx, x, y, radius, color, alpha) {
  ctx.fillStyle = rgb(color, alpha);
  ctx.beginPath();
  ctx.ellipse(x, y, radius, Math.max(0.55, radius * 0.12), 0, 0, Math.PI * 2);
  ctx.fill();
}

export function drawHoopsFrame(ctx, { play, camera, width, colors, core, backdrop }) {
  const { ball } = play.capture;
  const drawn = { x: camera.x(ball.x), y: camera.y(ball.y), radius: camera.k * ball.radius };
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (play.capture.overhead) drawOverhead(ctx, camera, colors, play.capture, drawn, backdrop);
  else drawSideline(ctx, camera, colors, play, drawn, backdrop, width);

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

function drawSideline(ctx, camera, colors, play, drawn, backdrop, width) {
  const { players, ball } = play.capture;
  if (backdrop) {
    drawCourt(backdrop, camera, colors, width);
    drawNet(backdrop, camera, colors, play, false);
    drawNet(backdrop, camera, colors, play, true);
  }
  drawCourt(ctx, camera, colors, width);
  for (const player of Object.values(players)) {
    shadow(ctx, camera.x(player.shadow), camera.y(player.floor), player.scale * camera.k * 19, colors.ink, 0.1 * (player.opacity ?? 1));
  }
  const lift = Math.max(0, ball.floor - ball.y - ball.radius);
  shadow(ctx, drawn.x, camera.y(ball.floor), drawn.radius, colors.ink, 0.19 / (1 + lift / 40));
  const { guard } = players;
  if (!guard.foreground) drawPlayer(ctx, camera, guard, colors.soft, colors.surface);
  drawPlayer(ctx, camera, players.hero, colors.ink, colors.surface);
  drawNet(ctx, camera, colors, play, false);
  drawBall(ctx, drawn, colors);
  // In the sideline crossover the drive passes behind the close defender.
  if (guard.foreground) drawPlayer(ctx, camera, guard, colors.soft, colors.surface);
  drawNet(ctx, camera, colors, play, true);
}
