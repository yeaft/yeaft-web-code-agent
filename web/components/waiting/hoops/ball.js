/** A single orange disc with just enough contrast to read over a forearm. */
import { rgb } from '../stage.js';

export function drawBall(ctx, ball, colors) {
  ctx.beginPath();
  ctx.arc(ball.x, ball.y, ball.radius, 0, Math.PI * 2);
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = rgb(colors.surface);
  ctx.stroke();
  ctx.fillStyle = rgb(colors.ball);
  ctx.fill();
}
