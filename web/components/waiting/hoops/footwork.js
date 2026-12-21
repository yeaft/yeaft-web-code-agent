/** Shape-preserving Hermite keys. A repeated position means a planted shoe,
 * with zero velocity at both ends of the contact (no spline overshoot). */
function poseAt(keys, time) {
  const end = keys.length - 1;
  if (time <= keys[0][0]) return keys[0].slice(1);
  if (time >= keys[end][0]) return keys[end].slice(1);
  let i = 0;
  while (time > keys[i + 1][0]) i++;
  const a = keys[i], b = keys[i + 1];
  const dt = b[0] - a[0], u = (time - a[0]) / dt;
  return a.slice(1).map((v, j) => {
    const slope = n => (keys[n + 1][j + 1] - keys[n][j + 1]) / (keys[n + 1][0] - keys[n][0]);
    function tangent(n) {
      if (!n || n === end) return slope(n ? end - 1 : 0);
      const l = slope(n - 1), r = slope(n);
      return l * r > 0 ? 2 * l * r / (l + r) : 0;
    }
    return v + (b[j + 1] - v) * u * u * (3 - 2 * u)
      + dt * u * (1 - u) * ((1 - u) * tangent(i) - u * tangent(i + 1));
  });
}

// Bend an equal-length pair of bones in the plane of the movement. A soft
// limit near extension keeps the joint from snapping straight on takeoff.
function hinge(a, b, length, side) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const d = Math.max(1, Math.hypot(dx, dy));
  const bend = Math.max(0, length * length - d * d / 4);
  const k = side * bend / (Math.sqrt(bend + 4) * d);
  return [(a[0] + b[0]) / 2 + dy * k, (a[1] + b[1]) / 2 - dx * k];
}

// Contact sheets in local capture frames (source offsets 0, 77, 54).
// Each row traces ONE shoe: [frame, court x, ankle lift, pitch in degrees].
// Keep the short adjustment steps and the long split before the gather;
// the two legs are not half a uniform run cycle apart. The slow replay has
// continuous ankle tracking and needs no corrections.
const contacts = {
  pullup: {
    hero: [
      [[0,-331,8,56],[6,-324,23,70],[12,-282,17,30],[17,-226,3,-8],[19,-222,0,0],[27,-222,0,0],[31,-219,8,52],[37,-210,25,74],[44,-170,25,47],[51,-112,11,4],[55,-89,4,-10],[58,-82,0,0],[64,-82,0,0],[69,-72,9,38],[76,-30,4,-6],[80,-24,0,0],[87,-24,0,0]],
      [[0,-310,0,0],[9,-310,0,0],[13,-303,10,57],[19,-267,22,72],[25,-213,18,40],[31,-166,8,3],[35,-146,0,0],[42,-146,0,0],[47,-142,9,55],[54,-133,25,75],[60,-99,19,51],[65,-56,10,8],[70,-24,3,-9],[74,-11,0,0],[87,-11,0,0]],
    ],
    guard: [
      [[39,-302,0,0],[45,-288,13,48],[51,-231,0,0],[57,-231,0,0],[62,-227,12,59],[68,-226,23,76],[74,-216,21,68],[80,-161,14,32],[85,-135,0,0],[90,-135,0,0],[95,-141,14,65],[101,-100,24,52]],
      [[39,-279,18,50],[46,-270,0,0],[53,-270,0,0],[61,-261,22,70],[68,-198,13,20],[74,-169,0,0],[79,-169,0,0],[86,-176,22,66],[91,-135,15,32],[95,-94,0,0],[100,-94,0,0],[101,-93,4,22]],
    ],
  },
  floater: {
    hero: [
      [[0,-149,6,40],[6,-142,19,77],[11,-114,21,49],[16,-67,12,9],[20,-43,2,-9],[22,-40,0,0],[28,-40,0,0],[33,-35,12,63],[38,-14,18,60],[44,23,13,26],[49,55,5,-10],[52,64,0,0],[62,64,0,0]],
      [[0,-110,7,0],[4,-103,0,0],[13,-103,0,0],[18,-99,9,49],[23,-91,20,68],[28,-50,17,39],[33,-2,7,-4],[36,9,0,0],[43,9,0,0],[47,15,9,46],[52,50,10,22],[56,74,0,0],[62,74,0,0]],
    ],
    guard: [
      [[0,-217,0,0],[10,-217,0,0],[17,-209,18,62],[24,-178,23,66],[32,-111,10,12],[37,-92,0,0],[44,-92,0,0],[50,-86,15,65],[56,-68,23,67],[65,-12,8,-6],[69,-4,0,0],[76,-4,0,0]],
      [[0,-199,10,54],[10,-158,4,-4],[14,-148,0,0],[23,-148,0,0],[30,-141,16,63],[38,-127,22,74],[45,-82,12,25],[51,-53,0,0],[58,-53,0,0],[64,-47,12,58],[71,-26,20,60],[76,-12,12,31]],
    ],
  },
  layup: {
    hero: [
      [[0,-255,7,47],[5,-248,22,77],[10,-222,23,64],[15,-171,13,34],[20,-133,2,-10],[22,-129,0,0],[29,-129,0,0],[35,-119,12,51],[41,-95,6,19],[45,-81,0,0],[51,-81,0,0],[56,-77,8,50],[61,-64,21,74],[66,-34,18,47],[71,16,9,9],[75,41,0,0],[81,41,0,0],[86,46,10,52],[91,52,21,75],[96,90,16,39],[100,121,5,-5],[103,127,0,0],[109,127,0,0],[115,124,13,62],[120,137,22,73],[125,171,18,48],[131,209,8,4],[136,214,0,0],[141,214,0,0]],
      [[0,-214,7,2],[5,-192,1,-6],[7,-190,0,0],[13,-190,0,0],[18,-184,11,57],[23,-155,13,43],[29,-107,2,-6],[31,-104,0,0],[36,-104,0,0],[40,-87,9,31],[45,-55,5,-7],[49,-42,0,0],[57,-42,0,0],[63,-37,11,58],[68,-29,21,76],[74,-12,24,68],[80,46,16,29],[85,78,2,-7],[88,83,0,0],[94,83,0,0],[100,88,10,57],[105,103,23,72],[110,149,18,30],[115,178,4,-12],[118,182,0,0],[125,182,0,0],[130,186,10,52],[136,207,16,62],[141,225,28,47]],
    ],
    guard: [
      [[0,-265,0,0],[9,-265,0,0],[16,-235,19,63],[23,-181,5,0],[26,-169,0,0],[33,-169,0,0],[40,-147,15,53],[48,-104,4,0],[52,-96,0,0],[60,-96,0,0],[67,-85,18,67],[74,-47,16,38],[81,-6,0,0],[89,-6,0,0],[96,1,18,70],[104,34,16,38],[111,65,0,0],[119,65,0,0],[126,76,15,58],[134,122,4,0],[137,136,0,0],[144,136,0,0]],
      [[0,-280,13,53],[6,-247,14,37],[13,-197,0,0],[20,-197,0,0],[27,-189,17,64],[33,-154,12,25],[40,-115,0,0],[47,-115,0,0],[54,-112,16,63],[62,-73,15,35],[67,-42,0,0],[74,-42,0,0],[82,-33,19,74],[89,4,13,28],[96,26,0,0],[103,26,0,0],[110,29,17,69],[118,66,14,33],[125,100,0,0],[132,100,0,0],[139,125,14,48],[144,152,6,9]],
    ],
  },
};

// The stabilised camera tracks compress the run horizontally and sometimes
// follow the wrong floor through a screen. Reconstruct the supporting knee
// from hip and planted ankle, not from the other player's shin.
export function settleStride(id, frame, capture) {
  if (!contacts[id]) return;
  for (const [role, keys] of Object.entries(contacts[id])) {
    const start = keys[0][0][0], end = keys[0].at(-1)[0];
    const weight = Math.min(1, (end + 6 - frame) / 6, start ? (frame - start + 6) / 6 : 1);
    if (weight <= 0) continue;
    const player = capture.players[role];
    const { points, size } = player;
    const feet = keys.map(row => poseAt(row, frame));
    // Keep bounces and shoe contacts on the same corrected floor plane.
    const hipHeight = (player.floorL + player.floorR - points[9][1] - points[10][1]) / 2;
    const depth = Math.max(0, hipHeight - size * 0.51 - Math.min(...feet.map(foot => foot[1])) * 0.32);
    player.floorL -= depth * weight;
    player.floorR -= depth * weight;
    if (role === 'hero') {
      const { ball } = capture;
      const low = Math.max(0, Math.min(1, 1 - (ball.floor - ball.y - 0.062 * size) / (size * 0.4)));
      ball.floor -= depth * weight;
      ball.y -= low * depth * weight;
    }
    for (const side of [0, 1]) {
      const [x, lift, degrees] = feet[side];
      const pitch = degrees * Math.PI / 180;
      const floor = side ? player.floorR : player.floorL;
      const ankle = [x, floor - lift - size * 0.075];
      const knee = hinge(points[9 + side], ankle, size * 0.242, 0.94);
      const sole = d => [x + size * d * Math.cos(pitch), ankle[1] + size * (0.04 + d * Math.sin(pitch))];
      for (const [j, target] of [[11, knee], [13, ankle], [15, sole(0.1)], [17, sole(-0.04)]]) {
        const p = points[j + side];
        p[0] += (target[0] - p[0]) * weight;
        p[1] += (target[1] - p[1]) * weight;
      }
    }
  }
}

// Pan/zoom around takeoff can stretch the airborne leg, especially on the
// bank. Fold the excess back toward the hip, leaving planted feet alone.
export function limitReach({ points, floorL, floorR, size }) {
  for (const side of [0, 1]) {
    const hip = points[9 + side], knee = points[11 + side], ankle = points[13 + side];
    const reach = Math.hypot(ankle[0] - hip[0], ankle[1] - hip[1]);
    const clearance = (side ? floorR : floorL) - ankle[1] - 0.08 * size;
    if (reach <= size * 0.49 || clearance <= 0) continue;
    const excess = (1 - size * 0.49 / reach) * Math.min(1, clearance / (size * 0.08));
    for (const axis of [0, 1]) {
      const change = (hip[axis] - ankle[axis]) * excess;
      knee[axis] += change / 2;
      for (const j of [13, 15, 17]) points[j + side][axis] += change;
    }
  }
}
