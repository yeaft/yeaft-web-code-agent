/** Shape-preserving Hermite keys. A repeated position means a planted shoe,
 * with zero velocity at both ends of the contact (no spline overshoot). */
export function poseAt(keys, time) {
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
export function hinge(a, b, length, side) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const d = Math.max(1, Math.hypot(dx, dy));
  const bend = Math.max(0, length * length - d * d / 4);
  const k = side * bend / (Math.sqrt(bend + 4) * d);
  return [(a[0] + b[0]) / 2 + dy * k, (a[1] + b[1]) / 2 - dx * k];
}

// [frame, ankle x, clearance above floor, toe-down pitch]. Each stride has
// a loaded phase, a heel lift and a swing. Keep the recorded hips and timing.
const strides = {
  pullup: [
    [[0,-328,5,0.6],[7,-300,16,0.8],[14,-253,0,0],[22,-253,0,0],[29,-237,11,1],[36,-205,16,0.4],[41,-176,0,0],[46,-176,0,0],[53,-125,16,0.8],[59,-80,0,0],[65,-80,0,0],[73,-38,11,0.4],[80,-21,0,0],[87,-21,0,0]],
    [[0,-312,0,0],[7,-312,0,0],[14,-276,15,0.8],[22,-215,0,0],[26,-215,0,0],[35,-189,19,1],[46,-135,0,0],[53,-135,0,0],[60,-109,14,1],[68,-48,0,0],[74,-48,0,0],[79,-12,4,0.2],[82,-7,0,0],[87,-7,0,0]],
  ],
  floater: [
    [[0,-146,0,0],[5,-143,6,0.7],[12,-110,16,0.8],[20,-54,0,0],[28,-54,0,0],[35,-26,14,1],[44,36,0,0],[49,36,0,0],[54,59,5,0.3],[57,64,0,0],[64,64,0,0]],
    [[0,-106,0,0],[13,-106,0,0],[21,-87,11,1],[27,-46,13,0.5],[32,0,0,0],[40,0,0,0],[46,18,13,0.8],[54,74,0,0],[64,74,0,0]],
  ],
  layup: [
    [[0,-250,5,0.6],[8,-221,19,1],[18,-145,0,0],[26,-145,0,0],[35,-122,10,1],[44,-53,0,0],[51,-53,0,0],[61,-36,18,1],[68,27,0,0],[77,27,0,0],[86,45,18,1],[94,105,0,0],[102,105,0,0],[112,128,15,1],[123,178,0,0],[128,178,0,0],[132,194,6,0.45],[136,214,0,0],[141,214,0,0]],
    [[0,-211,0,0],[9,-211,0,0],[18,-185,15,1],[29,-94,0,0],[36,-94,0,0],[43,-80,9,0.9],[54,-17,0,0],[61,-17,0,0],[72,4,18,1],[81,72,0,0],[89,72,0,0],[98,90,17,1],[107,149,0,0],[115,149,0,0],[123,167,11,1],[130,210,0,0],[136,210,0,0],[141,226,14,0.5]],
  ],
};

export function settleStride(id, frame, hero) {
  const keys = strides[id];
  if (!keys || frame >= keys[0].at(-1)[0] + 5) return;
  const { points, size } = hero;
  for (const side of [0, 1]) {
    const [x, lift, pitch] = poseAt(keys[side], frame);
    const floor = side ? hero.floorR : hero.floorL;
    const ankle = [x, floor - lift - size * 0.075];
    const knee = hinge(points[9 + side], ankle, size * 0.234, 0.86);
    const toe = [x + 0.09 * size * Math.cos(pitch), ankle[1] + size * (0.04 + 0.08 * Math.sin(pitch))];
    const heel = [x - 0.035 * size, ankle[1] + size * (0.04 - 0.04 * Math.sin(pitch))];
    const weight = Math.min(1, (keys[side].at(-1)[0] + 5 - frame) / 5);
    for (const [j, target] of [[11, knee], [13, ankle], [15, toe], [17, heel]]) {
      const p = points[j + side];
      // Retain some of the filmed knee's sideways turn.
      const w = j === 11 ? weight * 0.72 : weight;
      p[0] += (target[0] - p[0]) * w;
      p[1] += (target[1] - p[1]) * w;
    }
  }
}
