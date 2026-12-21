import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';

// Run the time-addressable scene separately from the wall clock in the existing
// waiting-stage scenario. Bundle here so the check also works with SERVE_DIST.
const scene = fileURLToPath(new URL('../../web/components/waiting/hoops/play.js', import.meta.url));

export async function expectHoopsTimeline() {
  const { outputFiles } = await build({ entryPoints: [scene], bundle: true, write: false, format: 'esm', platform: 'node' });
  const api = Buffer.from(outputFiles[0].contents).toString('base64');
  const { HOOPS_LOOP_MS, HOOPS_POSTER_MS, HOOPS_STILLS, resolveHoopsPlay } = await import('data:text/javascript;base64,' + api);
  const frameMs = 1000 / 60;
  const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const frames = Array.from({ length: Math.ceil(HOOPS_LOOP_MS / frameMs) }, (_, i) => resolveHoopsPlay(i * frameMs));
  const ids = ['pullup', 'floater', 'layup', 'replay', 'catch', 'fade', 'euro'];
  expect([...new Set(frames.map(p => p.id))]).toEqual(ids);
  let last = frames[0];
  const makes = [];
  for (const frame of frames.slice(1)) {
    if (frame.points !== last.points) {
      expect(last.beat).toBe('drop');
      expect(frame.beat).toBe('swish');
      expect(frame.points - last.points).toBe(frame.worth);
      makes.push(frame.points);
    }
    last = frame;
  }
  expect(makes).toEqual([2, 4, 6, 9, 12, 14, 16]);
  expect(resolveHoopsPlay(HOOPS_LOOP_MS)).toMatchObject({ id: 'pullup', shot: 'court', points: 16 });
  expect(resolveHoopsPlay(-100)).toEqual(frames[0]);

  last = undefined;
  for (const frame of frames) {
    expect(frame.shot).toBe('court');
    const { players, ball, view } = frame.capture;
    expect(Object.keys(players)).toContain('guard');
    const ballXY = [ball.x, ball.y];
    const { radius } = ball;
    if (frame.sinceMake >= 0 && ball.y <= -131) {
      expect(Math.abs(ball.x - 286) + radius).toBeLessThan(12);
    }
    // Account for the 8px/6px top/bottom fades on a nominal 219×100 stage.
    expect(Math.abs(ball.x - view.x) + radius).toBeLessThan(1.095 * view.height);
    expect(ball.y - radius).toBeGreaterThan(view.y - 0.42 * view.height);
    expect(ball.y + radius).toBeLessThan(view.y + 0.44 * view.height);
    for (const [name, player] of Object.entries(players)) {
      expect(player.points).toHaveLength(19);
      expect(player.points.every(point => point.every(Number.isFinite))).toBe(true);
      if (last?.id === frame.id) {
        const before = last.capture.players[name].points;
        expect(Math.max(...player.points.map((point, i) => distance(point, before[i])))).toBeLessThan(0.16 * player.size);
      }
    }
    if (last?.id === frame.id) expect(distance(ballXY, [last.capture.ball.x, last.capture.ball.y])).toBeLessThan(20);
    last = frame;
  }

  const opening = frames.filter(frame => frame.id === 'pullup');
  const release = opening.findIndex(frame => frame.beat === 'release');
  const make = opening.findIndex(frame => frame.beat === 'swish');
  expect(release * frameMs).toBeLessThan(2300);
  // The long two now flies under gravity at the same scale as the 10ft rim.
  expect((make - release) * frameMs).toBeGreaterThan(1050);
  expect((make - release) * frameMs).toBeLessThan(1250);
  for (const id of ids) {
    const play = frames.filter(frame => frame.id === id);
    const finish = play.slice(play.findIndex(frame => frame.beat === 'release'));
    const through = finish.findIndex(frame => frame.beat === 'swish');
    expect(finish[through - 1].capture.ball.y).toBeLessThan(-155);
    expect(finish[through].capture.ball.y).toBeGreaterThanOrEqual(-155);
    expect(finish.some(frame => frame.capture.ball.y > -12)).toBe(true);
    const air = finish.slice(0, through).map(frame => frame.capture.ball);
    expect(air.some(ball => ball.y < -165)).toBe(true);
    expect(air.some((ball, i) => i && ball.x < air[i - 1].x)).toBe(id === 'layup');
    // The ball clears the front iron. The bank reverses horizontal motion
    // without breaking the vertical parabola (15.5 units per foot).
    for (let i = 1; i < air.length - 1; i++) {
      const { x, y, radius } = air[i];
      expect(Math.hypot(Math.abs(x - 286) - 11.625, y + 155)).toBeGreaterThan(radius);
      expect((air[i - 1].y - 2 * y + air[i + 1].y) * 3600).toBeCloseTo(32.174 * 15.5, 3);
    }
    const plant = play.find(frame => frame.capture.sinceRelease >= -180).capture.players.hero;
    const frontToe = Math.max(plant.points[15][0], plant.points[16][0]);
    expect(frontToe < 286 - 23.75 * 15.5).toBe(play[0].worth === 3);
    // The full board, basket and shooter share the frame after release.
    for (const { capture: { view, players } } of finish) {
      expect(339 - view.x).toBeLessThan(1.09 * view.height);
      expect(view.y + 210).toBeLessThan(0.45 * view.height);
      expect(players.hero.points.every(([x, y]) => Math.abs(x - view.x) < 1.09 * view.height
        && Math.abs(y - view.y) < 0.44 * view.height)).toBe(true);
    }
  }
  expect(resolveHoopsPlay(HOOPS_POSTER_MS)).toMatchObject({ shot: 'court', capture: { ball: { held: true } } });
  expect(HOOPS_STILLS.every((ms, i) => ms >= 0 && ms < HOOPS_LOOP_MS && (i === 0 || ms > HOOPS_STILLS[i - 1]))).toBe(true);
  const stills = HOOPS_STILLS.map(resolveHoopsPlay);
  for (const id of ids) {
    expect(stills.some(p => p.id === id && p.shot === 'court')).toBe(true);
    expect(stills.some(p => p.id === id && p.beat === 'swish')).toBe(true);
  }
}
