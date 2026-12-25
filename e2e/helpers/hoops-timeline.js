import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';

// Run the time-addressable scene separately from the wall clock in the existing
// waiting-stage scenario. Bundle here so the check also works with SERVE_DIST.
const resolveDir = fileURLToPath(new URL('../../web/components/waiting/hoops/', import.meta.url));
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Measured in the original 480 × 270 film gate. The pass pans faster than
// the drive and the lob intentionally leaves the top, not either side.
function checkRimFrame({ capture, beat }, previous, label) {
  const { ball, overhead, players, view } = capture;
  const { time, floor, rim } = overhead;
  assert.ok(view.x === 240 && view.y === 135 && view.height === 270, label);
  assert.ok(floor.length === 8 && floor.every(Number.isFinite), label);
  assert.ok(ball.radius > 0 && ball.x > ball.radius && ball.x + ball.radius < 480, label);
  assert.ok(ball.y + ball.radius <= 270, label);
  if (ball.y < ball.radius) assert.ok(beat === 'release' && time > 44 && time < 55, label);
  if (time >= 45) assert.ok(Math.abs(rim.y - 135) + rim.r < 0.45 * 270, label);
  if (time > 50 && time < 58) assert.ok(ball.y < rim.y + 24, label);
  if (previous) {
    assert.ok(distance([previous.ball.x, previous.ball.y], [ball.x, ball.y]) < 20, label);
    assert.ok(time >= previous.overhead.time && time - previous.overhead.time < 0.28, label);
  }
  for (const [name, p] of Object.entries(players)) {
    assert.ok(p.radius > 0 && [p.gaze, p.pitch, p.yaw, ...p.head, ...p.waist].every(Number.isFinite), `${label}: ${name}`);
    for (const side of [p.left, p.right]) {
      assert.ok([side.shoulder, side.elbow, side.wrist, side.tip, side.knee, side.ankle, side.toe].every(
        xy => xy.length === 2 && xy.every(Number.isFinite)), `${label}: ${name} limb`);
    }
    const before = previous?.players[name];
    if (before) assert.ok(distance(before.head, p.head) < (time < 13 ? 20 : 15), `${label}: ${name} jumped`);
  }
  if (ball.held) {
    const { left, right } = players.hero;
    assert.ok([left, right].some(hand => distance(hand.tip, [ball.x, ball.y]) < ball.radius), `lost grip: ${label}`);
  }
}

function checkRimFilm(resolve, start, bounces, drawings) {
  // The actual frame delays alternate 70/60/70 ms. Seek in the playlist,
  // independently of the display sampling grid and the other shots' lengths.
  const film = Array.from({ length: 61 }, (_, n) => {
    const shot = resolve(start + Math.round(n * 20 / 3) * 10);
    assert.equal(shot.id, 'floater');
    assert.ok(Math.abs(shot.capture.overhead.time - n) < 1e-6, `exposure ${n}`);
    return shot.capture;
  });
  const at = n => film[n];
  // The animation must use inked cels for the lead action, not silently
  // fall back to moving a generic player along the same head track.
  for (const [role, first, last] of [['drive', 5, 57], ['contest', 39, 60], ['pass', 0, 5],
    ['closeout', 12, 41], ['retreat', 29, 42], ['seal', 46, 60], ['rebound', 43, 60]]) {
    const sheet = drawings[role];
    for (let n = first; n <= last; n++) {
      const cel = sheet[n];
      assert.ok(cel?.ink && cel.cut && cel.ink !== sheet[n - 1]?.ink, `missing or repeated drawing: ${role} ${n}`);
      for (const curve of Object.values(cel)) {
        // Both Path2D and the wrist binding read the same absolute integer paths.
        assert.match(curve, /^M[MLQCZ0-9 -]+$/);
        for (const segment of curve.match(/[MLQCZ][^MLQCZ]*/g)) {
          const count = (segment.match(/-?\d+/g) || []).length;
          assert.equal(count, { M: 2, L: 2, Q: 4, C: 6, Z: 0 }[segment[0]], `invalid path ${n}`);
        }
      }
    }
  }
  for (let n = 29; n <= 45; n++) {
    const { grip, reach } = drawings.drive[n];
    assert.ok(grip && reach, `missing hand or forearm ${n}`);
    const { ball, players: { hero } } = at(n);
    const coords = grip.match(/-?\d+/g).map(Number);
    assert.ok(coords.some((x, i) => i % 2 === 0 && distance(
      [hero.head[0] + x / 10, hero.head[1] + coords[i + 1] / 10], [ball.x, ball.y]) < ball.radius), `missed ball ${n}`);
  }
  assert.equal(resolve(start + 4069).id, 'floater');
  assert.equal(resolve(start + 4070).id, 'deep');
  assert.ok(distance(at(0).players.pass.right.tip, [at(0).ball.x, at(0).ball.y]) < at(0).ball.radius);
  assert.ok(at(4).ball.x < 90 && at(5).players.hero.head[0] < 0);
  assert.ok(distance(at(8).players.hero.left.tip, [at(8).ball.x, at(8).ball.y]) < at(8).ball.radius);
  const { hero, guard, wing } = at(31).players;
  assert.ok(guard.head[0] < hero.head[0] && wing.head[0] > hero.head[0] && hero.head[1] < wing.head[1]);
  assert.ok(hero.gaze < 0 && hero.gaze > -45 && hero.left.toe[1] > hero.right.toe[1] + 10);
  assert.ok(at(38).players.hero.head[1] > hero.head[1] + 10 && at(38).players.hero.head[0] < hero.head[0] - 30);
  assert.ok(at(45).players.hero.radius > 1.5 * at(13).players.hero.radius);
  assert.ok(at(45).players.guard.head[1] < -75 && at(58).players.hero.head[1] > 270);
  assert.ok(at(45).players.help.head[0] < at(45).players.hero.head[0]);
  assert.ok(at(48).players.help.head[1] < at(42).players.help.head[1] - 100);
  for (let n = 46; n <= 49; n++) {
    const { help, hero, box, rebound } = at(n).players;
    assert.ok(drawings.drive[n].front, `missing contact layer ${n}`);
    assert.ok(help.right.tip[1] < help.head[1] - 20 && distance(help.left.tip, hero.waist) < 14, `lost contest at ${n}`);
    assert.ok(box.head[0] < rebound.head[0] && rebound.head[0] < help.head[0]);
  }
  const contacts = film.filter(({ ball }, i) => i >= 17 && i < 29 && at(i - 1).ball.y < ball.y && at(i + 1).ball.y <= ball.y);
  assert.equal(contacts.length, bounces);
  assert.ok(at(32).ball.x > at(32).players.hero.head[0] + 30 && at(36).ball.x < at(36).players.hero.head[0] - 10);
  assert.ok(at(45).ball.y < at(45).players.hero.head[1]);
  assert.deepEqual(film.flatMap(({ ball }, n) => ball.y + ball.radius < 0 ? [n] : []), [47, 48, 49, 50, 51]);
  assert.ok(at(55).ball.radius > 3 * at(42).ball.radius);
  const { ball, overhead: { rim } } = resolve(start + 3830).capture;
  assert.equal(resolve(start + 3829).points, 8);
  assert.equal(resolve(start + 3830).points, 10);
  assert.ok(rim.y > 135 && distance([ball.x, ball.y], [rim.x, rim.y]) + ball.radius < rim.r);
  assert.ok(at(60).ball.y > at(60).overhead.rim.y + 40);
}

export async function expectHoopsTimeline() {
  const { outputFiles } = await build({
    stdin: { resolveDir, contents: `
      export * from './play.js';
      export { courtAxes, CORNER_DEPTH } from './floor.js';
      export { resolveHoopsCamera } from './camera.js';
      export { contours } from './player.js';
      export * as drawings from './rim-ink.js';
    ` },
    bundle: true, write: false, format: 'esm', platform: 'node',
  });
  const api = Buffer.from(outputFiles[0].contents).toString('base64');
  const {
    HOOPS_LOOP_MS, HOOPS_POSTER_MS, HOOPS_STILLS, contours, courtAxes, CORNER_DEPTH, resolveHoopsCamera, resolveHoopsPlay, drawings,
  } = await import('data:text/javascript;base64,' + api);
  const outlines = player => contours(player.shape);
  const frameMs = 1000 / 60;
  const rimStart = HOOPS_STILLS.find(ms => resolveHoopsPlay(ms).id === 'floater');
  const frames = Array.from({ length: Math.ceil(HOOPS_LOOP_MS / frameMs) }, (_, i) => resolveHoopsPlay(i * frameMs));
  const bounces = { stepback: 3, pullup: 4, crossover: 4, floater: 2, deep: 1 };
  const ids = Object.keys(bounces);
  const followsBall = id => id === 'stepback' || id === 'deep';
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
  expect(makes).toEqual([3, 5, 8, 10, 13]);
  expect(resolveHoopsPlay(HOOPS_LOOP_MS)).toMatchObject({ id: 'stepback', shot: 'court', points: 13 });
  expect(resolveHoopsPlay(-100)).toEqual(frames[0]);

  // Keep the 60 Hz invariant checks local. One Playwright report step per
  // vertex per frame can consume the whole browser scenario timeout.
  last = undefined;
  for (const frame of frames) {
    const label = `${frame.id} ${frame.beat} ${frame.sinceMake.toFixed(3)}s`;
    assert.equal(frame.shot, 'court', label);
    const { players, ball, view } = frame.capture;
    if (frame.id === 'floater') {
      checkRimFrame(frame, last?.id === frame.id ? last.capture : null, label);
      last = frame;
      continue;
    }
    assert.ok(players.guard, label);
    const ballXY = [ball.x, ball.y];
    const { radius } = ball;
    if (frame.sinceMake >= 0 && ball.y <= -131) {
      assert.ok(Math.abs(ball.x - 286) + radius < 12, label);
    }
    // Account for the 8px/6px top/bottom fades on a nominal 219 × 100 stage.
    assert.ok(Math.abs(ball.x - view.x) + radius < 1.095 * view.height, label);
    assert.ok(ball.y - radius > view.y - 0.42 * view.height, label);
    assert.ok(ball.y + radius < view.y + 0.44 * view.height, label);
    for (const [name, player] of Object.entries(players)) {
      const paths = outlines(player);
      const cuts = contours(player.seams);
      assert.ok(cuts.length >= 1 && cuts.every(line => line.length >= 2 && line.flat().every(Number.isFinite)),
        `${label}: missing ${name} uniform`);
      if (player.nearArm) {
        const arm = contours(player.nearArm);
        assert.equal(arm.length, 1, `${label}: detached wrist`);
        const edge = contours(player.armEdge);
        assert.ok(edge.length && edge.every(line => line.length > 1 && line.flat().every(Number.isFinite)), label);
        // A closed stroke around the deltoid cuts off the arm at chat size.
        assert.ok(edge.some(line => distance(line[0], line.at(-1)) > 3), `${label}: closed shoulder`);
        paths.push(...arm);
      }
      assert.ok(paths.length && paths.every(path => path.length >= 3), label);
      const vertices = paths.flat().map(([x, y]) => [player.x + x * player.scale, player.y + y * player.scale]);
      assert.ok(vertices.every(([, y]) => y < player.floor + 5), label);
      if (followsBall(frame.id) && frame.capture.sinceRelease > 300) {
        // Both players must clear the picture and the 24px blend before
        // their footage ends. The camera must never reveal them again.
        if (frame.capture.sinceRelease >= 720) {
          const below = vertices.every(([, y]) => y > view.y + 0.52 * view.height);
          const left = vertices.every(([x]) => x < view.x - 1.4 * view.height);
          assert.ok(below || left, label);
        }
      } else {
        assert.ok(vertices.every(([x, y]) => Math.abs(x - view.x) < 1.09 * view.height
          && Math.abs(y - view.y) < 0.42 * view.height), label);
      }
      if (name === 'hero' && frame.capture.sinceRelease >= -220 && frame.capture.sinceRelease <= 0) {
        assert.ok(vertices.some(p => distance(p, ballXY) < radius + 3), `lost contact: ${label}`);
      }
      if (last?.id === frame.id) {
        const before = last.capture.players[name];
        assert.ok(Math.hypot(player.x - before.x, player.y - before.y) < 5, label);
      }
    }
    assert.ok(ball.y + radius <= ball.floor + 0.01, label);
    if (last?.id === frame.id) assert.ok(distance(ballXY, [last.capture.ball.x, last.capture.ball.y]) < 20, label);
    last = frame;
  }

  for (const id of ids) {
    const play = frames.filter(frame => frame.id === id);
    const side = id !== 'pullup' && id !== 'floater';
    expect(play[0].capture.view.baseline).toBe(!side);
    if (id === 'floater') {
      checkRimFilm(resolveHoopsPlay, rimStart, bounces[id], drawings);
      continue;
    }
    // Measured on screen, not just in court space: tracking the player
    // too tightly used to cancel the entire change of direction.
    const screenX = ({ capture: { players, view } }) => (players.hero.x - view.x) / view.height;
    const run = play.filter(frame => frame.beat === 'handle');
    expect(screenX(run.at(-1)) - screenX(run[0])).toBeGreaterThan(id === 'stepback' ? 0.35 : 0.1);
    expect(new Set(run.map(f => f.capture.players.hero.shape)).size).toBeGreaterThan(run.length * 0.9);
    if (id === 'stepback') expect(screenX(run.at(-1)) - screenX(play[116])).toBeGreaterThan(0.35);
    // Sample bounces on each source's own 60 Hz ticks. A fractional frame
    // shift in the preceding play can skip the one-tick floor contact.
    const localStart = frames.indexOf(play[0]) * frameMs;
    const first = play[0].capture.sinceRelease;
    const lead = Math.ceil(-first / frameMs - 1e-6);
    const shotAt = localStart - first;
    const dribbles = Array.from({ length: lead }, (_, i) => resolveHoopsPlay(shotAt - (lead - i) * frameMs + 1e-6));
    assert.ok(dribbles.every(p => p.id === id && p.capture.sinceRelease < 0));
    const contacts = dribbles.filter(({ capture: { ball } }, i) => {
      const lift = b => b.floor - b.y - b.radius;
      return lift(ball) < 2 && (!i || lift(dribbles[i - 1].capture.ball) >= 2);
    });
    expect(contacts.length).toBe(bounces[id]);
    const finish = play.slice(play.findIndex(frame => frame.beat === 'release'));
    const through = finish.findIndex(frame => frame.beat === 'swish');
    expect(finish[through - 1].capture.ball.y).toBeLessThan(-155);
    expect(finish[through].capture.ball.y).toBeGreaterThanOrEqual(-155);
    expect(finish.some(frame => frame.capture.ball.y > -12)).toBe(true);
    // The old clips ended before the ball dropped. A moving camera or a
    // sliding, frozen pose must not count as a follow-through or recovery.
    const visible = followsBall(id) ? finish.filter(frame => frame.capture.sinceRelease < 720) : finish;
    for (const role of ['hero', 'guard']) {
      const poses = visible.map(frame => frame.capture.players[role]).filter(p => p.opacity !== 0);
      expect(poses.length).toBeGreaterThan(35);
      for (let i = 12; i < poses.length; i++) {
        assert.ok(poses.slice(i - 12, i).some(p => p.shape !== poses[i].shape), `${id}: frozen ${role} at ${i}`);
      }
      if (followsBall(id)) continue;
      const recovery = poses.slice(through);
      expect(Math.abs(recovery.at(-1).x - recovery[0].x)).toBeGreaterThan(20);
    }
    if (id === 'crossover') {
      // The one-colour uniform is defined by open strokes (not filled
      // contours). Keep the hem and arm legible through the whole play.
      for (const { capture: { players: { hero }, view, sinceRelease } } of play) {
        assert.ok(hero.seams && hero.nearArm, 'crossover: missing silhouette layers');
        const seams = contours(hero.seams);
        assert.ok(seams.every(path => path.length >= 2 && path.flat().every(Number.isFinite)));
        assert.ok(seams.some(path => path.some(([, y]) => y > 30 && y < 60)), 'crossover: missing uniform cuts');
        if (sinceRelease >= -450 && sinceRelease < -240) {
          assert.ok(view.height < 190, 'crossover: opened the lens before the dip');
        }
      }
      // Invert the rendered court basis at the final plant. A shot above
      // the break can also be a three, but it is not this corner three.
      const takeoff = play.find(p => p.capture.sinceRelease >= -180);
      const camera = resolveHoopsCamera(takeoff, { x: 0, y: 0, width: 220, height: 100 });
      const [a, b, c, d] = courtAxes(camera);
      const foot = takeoff.capture.players.hero;
      const sole = contours(foot.shape).flat().filter(([, y]) => y + foot.y >= foot.floor - 3);
      assert.ok(sole.length);
      for (const [x] of sole) {
        const dx = foot.x + x - 286;
        const along = (dx * d - foot.floor * c) / (a * d - b * c) / 15.5;
        const across = (foot.floor * a - dx * b) / (a * d - b * c) / 15.5;
        assert.ok(along > 9 && along < 14 && across < -22 && across > -25, 'lost the far corner');
      }
      // At the set point the ball crosses the face, not an arm's length
      // to the side. The near forearm must still reach it in its own layer.
      const set = play.filter(({ capture }) => capture.sinceRelease >= -155 && capture.sinceRelease < -85);
      assert.ok(set.length >= 4);
      for (const { capture: { players: { hero }, ball } } of set) {
        const centre = [ball.x - hero.x, ball.y - hero.y];
        const offset = Math.hypot(...centre);
        assert.ok(offset > 7 && offset < 12 && centre[0] > 0, 'crossover: lost partial face overlap');
      }
      for (const { capture: { players: { hero }, ball, sinceRelease } } of play) {
        if (sinceRelease < -220 || sinceRelease > 250) continue;
        // Sample the body alone, before the arm crosses the face. The neck
        // must connect to the head but stay narrower than the skull.
        const [body] = contours(hero.shape);
        const widthAt = y => {
          const edges = [];
          for (const [i, [x, a]] of body.entries()) {
            const [u, b] = body[(i + 1) % body.length];
            if ((a <= y) !== (b <= y)) edges.push(x + (u - x) * (y - a) / (b - a));
          }
          // Ignore the far arm if it also crosses this scan line.
          return Math.min(...edges.filter(x => x > 0)) - Math.max(...edges.filter(x => x <= 0));
        };
        const neck = widthAt(5), head = widthAt(-2);
        assert.ok(Number.isFinite(head) && neck > 3 && neck < head * 0.7, 'crossover: lost neck silhouette');
        assert.ok(hero.nearArm, 'crossover: missing foreground arm');
        const arm = contours(hero.nearArm).flat();
        assert.ok(arm.some(p => distance(p, [0, 11]) < 9), 'crossover: disconnected shoulder');
        if (sinceRelease <= 0) {
          const centre = [ball.x - hero.x, ball.y - hero.y];
          assert.ok(arm.some(p => distance(p, centre) < ball.radius + 2), 'crossover: lost shooting hand');
        }
      }
      // Check the silhouette during the recovery, not just at release. The
      // guide elbow stays away from the torso while the shooting wrist holds.
      for (const { capture: { players: { hero }, sinceRelease } } of play) {
        if (sinceRelease < 400 || sinceRelease > 650) continue;
        const body = contours(hero.shape)[0];
        const elbow = body.some(([x, y]) => x > 19 && y > 8 && y < 28);
        assert.ok(elbow && contours(hero.nearArm)[0].some(([, y]) => y < -7), 'crossover: lost follow-through');
      }
      // The shooter rises over the planted toe before leaving the floor.
      const dip = play[306 - 141].capture.players.hero;
      const rise = play[318 - 141].capture.players.hero;
      const toeHeight = p => p.floor - p.y - Math.max(...contours(p.shape).flat().map(([, y]) => y));
      assert.ok(Math.abs(toeHeight(dip)) < 1.5 && Math.abs(toeHeight(rise)) < 1.5);
      assert.ok(dip.y - rise.y > 10 && toeHeight(finish[0].capture.players.hero) > 4);
      const release = finish[0].capture;
      expect(release.view.height).toBeLessThan(260);
      expect(release.ball.y).toBeLessThan(release.players.hero.y - 20);
      // In this view the ball leaves the hand above the projected rim.
      expect(release.ball.y).toBeLessThan(-175);
      expect(through).toBeGreaterThanOrEqual(70);
      expect(through).toBeLessThanOrEqual(75);
      const shot = finish.slice(0, through + 1).map(({ capture: { ball, view } }) => (ball.x - view.x) / view.height);
      assert.ok(shot.every((x, i) => !i || x > shot[i - 1]), id);
      const clearance = play.map(({ capture: { players: { guard } } }) => guard.floor - guard.y);
      // The defender crosses the driving lane on the near side of the camera.
      // Keep the dribbler's head readable, even when their centres pass.
      const overlap = play.filter(({ capture: { players: { hero, guard } } }) => Math.abs(hero.x - guard.x) < 10);
      expect(overlap.length).toBeGreaterThan(5);
      for (const { capture: { players: { hero, guard } } } of overlap) {
        assert.ok(guard.foreground && guard.y - hero.y > 12, 'crossover: lost foreground separation');
      }
      // The outside shoe brakes before the defender falls. Check the actual
      // sole vertices in court space, not just the head or shadow anchor.
      const plant = play.slice(53, 65).map(({ capture: { players: { hero } } }) => {
        const sole = contours(hero.shape).flat().filter(([, y]) => y + hero.y > hero.floor - 3);
        assert.ok(sole.length, 'crossover: airborne during the stop');
        return Math.max(...sole.map(([x]) => x + hero.x));
      });
      expect(Math.max(...plant) - Math.min(...plant)).toBeLessThan(5);
      // The drive checks, but the defender carries on. Sample his fall at
      // full cadence: translating a held outline misses the weight transfer.
      const check = play.filter(frame => frame.beat === 'hesitation');
      const gain = role => check.at(-1).capture.players[role].x - check[0].capture.players[role].x;
      expect(gain('guard')).toBeGreaterThan(35);
      expect(gain('hero')).toBeLessThan(12);
      const fall = play.slice(62, 104).map(frame => frame.capture.players.guard.shape);
      expect(new Set(fall).size).toBeGreaterThan(fall.length * 0.9);
      // Contacts on exposures 145, 186, 208 and 230, starting at 141.
      expect(contacts.map(frame => dribbles.indexOf(frame))).toEqual([4, 45, 67, 89]);
      expect(clearance.findIndex(h => h < 40)).toBeGreaterThan(85);
      expect(clearance.findIndex(h => h < 40)).toBeLessThan(96);
      expect(clearance.at(-1)).toBeGreaterThan(85);
    }
    if (id === 'deep') {
      // A quick zoom at the apex can make a forward shot appear to reverse.
      const screen = finish.slice(0, through).map(({ capture: { ball, view } }) => (ball.x - view.x) / view.height);
      assert.ok(screen.every((x, i) => !i || x > screen[i - 1]), id);
    }
    const air = finish.slice(0, through).map(frame => frame.capture.ball);
    expect(air.some(ball => ball.y < -165)).toBe(true);
    expect(air.some((ball, i) => i && ball.x < air[i - 1].x)).toBe(!side);
    // The ball clears the front iron and retains gravity in both views.
    for (let i = 1; i < air.length - 1; i++) {
      const { x, y, radius } = air[i];
      assert.ok(Math.hypot(Math.abs(x - 286) - 11.625, y + 155) > radius, id);
      const gravity = (air[i - 1].y - 2 * y + air[i + 1].y) * 3600;
      assert.ok(Math.abs(gravity - 32.174 * 15.5) < 0.0005, `${id} gravity at ${i}`);
    }
    const plant = play.find(frame => frame.capture.sinceRelease >= -180).capture.players.hero;
    const toes = outlines(plant).flat().filter(([, y]) => y > 70);
    expect(toes.length).toBeGreaterThan(0);
    const minDistance = Math.min(...toes.map(([x]) => Math.hypot(plant.x + x - 286, plant.floor / (id === 'crossover' ? CORNER_DEPTH : 0.24))));
    if (id === 'deep') expect(minDistance).toBeGreaterThan(35 * 15.5);
    expect(minDistance > 23.75 * 15.5).toBe(play[0].worth === 3);
    for (const { capture: { view } } of finish) {
      assert.ok(Math.abs(286 - view.x) + 60 < 1.09 * view.height, id);
      assert.ok(view.y + 210 < 0.45 * view.height, id);
    }
  }
  expect(resolveHoopsPlay(HOOPS_POSTER_MS)).toMatchObject({ shot: 'court', capture: { ball: { held: true } } });
  expect(HOOPS_STILLS.every((ms, i) => ms >= 0 && ms < HOOPS_LOOP_MS && (i === 0 || ms > HOOPS_STILLS[i - 1]))).toBe(true);
  const stills = HOOPS_STILLS.map(resolveHoopsPlay);
  for (const id of ids) {
    expect(stills.some(p => p.id === id && p.shot === 'court')).toBe(true);
    expect(stills.some(p => p.id === id && p.beat === 'swish')).toBe(true);
  }
  return rimStart;
}
