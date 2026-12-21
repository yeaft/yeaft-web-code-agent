/** Three original side-on plays. Keys are milliseconds, not render frames.
 * Body: hip x/y, forward lean, far and near ankle x/lift. Hands: offsets
 * from the hip. Separate hand keys let the ball lead or trail a stride. */
import { hinge, poseAt } from './footwork.js';

const catchShot = {
  id: 'catch', worth: 3, release: 1320,
  beats: [[0, 'cut'], [760, 'catch'], [930, 'plant'], [1090, 'rise']],
  stills: [100, 520, 760, 980, 1210, 1390],
  body: [
    [0,-332,-48,14,-310,0,-353,12], [145,-307,-45,15,-310,0,-323,20],
    [270,-276,-51,14,-305,6,-257,0], [385,-251,-46,14,-277,19,-257,0],
    [520,-224,-51,11,-207,0,-250,7], [640,-196,-47,8,-207,0,-209,18],
    [760,-172,-50,5,-199,10,-145,0], [870,-155,-43,3,-171,5,-145,0],
    [985,-148,-38,7,-158,0,-145,0], [1090,-144,-46,5,-158,0,-145,0],
    [1180,-141,-57,2,-157,3,-143,2], [1320,-135,-75,0,-150,22,-135,21],
    [1400,-132,-77,0,-145,24,-129,23], [1640,-125,-51,2,-131,1,-114,0],
    [1750,-122,-41,6,-131,0,-114,0], [2050,-125,-52,1,-131,0,-114,0],
    [2280,-128,-49,3,-139,6,-114,0], [2550,-131,-50,2,-145,0,-114,0], [3090,-133,-52,1,-145,0,-114,0],
  ],
  hands: [
    [0,32,-21,-14,-8], [260,-16,-10,29,-20], [510,33,-21,0,-9],
    [710,38,-21,32,-17], [770,36,-21,31,-15], [945,22,-11,15,-7],
    [1090,24,-33,17,-29], [1190,23,-49,17,-46], [1320,21,-54,19,-64],
    [1470,26,-43,26,-62], [1680,22,-17,27,-58], [2010,14,2,30,-48],
    [2310,2,6,16,-14], [2630,-8,6,10,5],
  ],
  ball: [[0,-435,-103],[320,-309,-125],[760,-135,-73]],
  guard: [-38,-63,-86, 1010],
};

const fade = {
  id: 'fade', worth: 2, release: 1550,
  beats: [[0, 'post'], [430, 'fake'], [830, 'pivot'], [1190, 'fadeaway']],
  stills: [130, 500, 835, 1120, 1450, 1650],
  body: [
    [0,91,-43,9,71,0,108,0], [265,99,-39,8,71,0,108,0],
    [495,103,-51,6,89,6,108,0], [660,99,-44,8,81,3,108,0],
    [850,86,-38,11,62,0,108,0], [1020,72,-42,5,62,0,98,8],
    [1150,67,-39,4,62,0,79,0], [1280,60,-53,-3,62,2,79,1],
    [1430,46,-75,-7,57,22,82,32], [1550,35,-79,-8,42,26,72,37],
    [1660,26,-74,-5,28,21,62,31], [1850,12,-50,0,6,0,36,5],
    [1960,6,-39,7,6,0,35,0], [2160,3,-47,5,-10,8,35,0],
    [2310,-2,-50,3,-20,0,22,4], [2530,-5,-52,1,-20,0,5,0],
  ],
  hands: [
    [0,26,-12,18,-7], [275,27,-16,20,-11], [490,24,-49,19,-44],
    [565,25,-49,20,-44], [755,29,-13,22,-9], [920,10,-8,4,-3],
    [1150,21,-22,14,-17], [1290,15,-43,9,-38], [1420,10,-54,4,-50],
    [1550,16,-51,11,-65], [1680,22,-39,22,-63], [1870,24,-15,29,-54],
    [2080,17,-6,32,-23], [2250,7,4,18,0], [2560,0,5,6,6],
  ],
  guard: [147,142,107, 430],
};

const euro = {
  id: 'euro', worth: 2, release: 1570,
  beats: [[0, 'drive'], [510, 'gather'], [750, 'cross step'], [1100, 'takeoff'], [1400, 'scoop']],
  stills: [115, 370, 600, 890, 1260, 1520],
  body: [
    [0,-58,-47,15,-42,0,-80,10], [115,-31,-45,15,-42,0,-47,20],
    [245,1,-51,12,-30,10,24,0], [350,25,-45,13,4,18,24,0],
    [490,55,-49,12,72,0,28,6], [605,79,-43,16,72,0,58,14],
    [745,110,-49,18,81,9,132,0], [860,128,-38,5,100,14,132,0],
    [980,145,-43,-5,163,6,132,0], [1100,166,-41,-3,176,0,139,8],
    [1190,181,-53,7,176,0,171,15], [1330,202,-73,10,184,22,218,40],
    [1480,221,-83,9,202,36,250,57], [1570,233,-82,8,218,32,260,52],
    [1730,253,-65,4,238,15,279,25], [1840,267,-49,4,255,0,287,8],
    [1950,276,-39,7,255,0,296,0], [2120,293,-48,9,286,13,296,0],
    [2350,311,-49,4,324,0,296,0], [2600,312,-52,0,324,0,296,0],
  ],
  hands: [
    [0,-8,-2,32,-16], [170,27,-16,32,6], [365,4,-8,35,-19],
    [510,31,-22,23,-18], [710,40,-30,34,-26], [845,21,-32,15,-28],
    [985,-9,-24,-17,-21], [1120,2,-17,-6,-12], [1260,18,-22,12,-17],
    [1380,7,-11,33,-26], [1500,-10,-14,40,-41], [1570,-18,-17,34,-51],
    [1660,-21,-14,31,-57], [1790,-13,-5,34,-40], [1940,4,4,24,-15],
    [2150,24,-12,-12,-7], [2400,-5,4,13,0], [2650,4,5,8,4],
  ],
  ball: [[0,-23,-56],[185,6,-6.25],[370,61,-56],[500,85,-69]],
  guard: [174,157,120, 720],
};

function figure(body, hands, facing, floor) {
  const [x, y, lean, left, l, right, r] = body;
  const head = x + lean * 1.24;
  const points = [[head + facing * 7,y-38],[head,y-47],[head,y-30]];
  for (const side of [0, 1]) {
    const sign = side ? 1 : -1;
    const lift = side ? r : l;
    const ankle = [side ? right : left, floor - lift - 7.5];
    const hip = [x + sign * 3, y];
    const shoulder = [x + lean + sign * 4, y - Math.sqrt(28 ** 2 - lean ** 2)];
    const wrist = [x + hands[side * 2], y + hands[side * 2 + 1]];
    points[3 + side] = shoulder;
    // Crossing the chest foreshortens the upper arm. Keep the elbow
    // below the shoulder rather than flipping it around the wrist.
    const elbow = hinge(shoulder, wrist, 18.5, -facing * 0.88);
    const across = Math.min(1, Math.max(0, (16 - facing * (wrist[0] - shoulder[0])) / 16));
    const folded = across * Math.max(0, 1 - Math.abs(wrist[1] - shoulder[1]) / 28);
    elbow[0] += (shoulder[0] - 6 * facing - elbow[0]) * folded;
    elbow[1] += (shoulder[1] + 15 - elbow[1]) * folded;
    points[5 + side] = elbow;
    points[7 + side] = wrist;
    points[9 + side] = hip;
    points[11 + side] = hinge(hip, ankle, 23.7, facing * 0.94);
    points[13 + side] = ankle;
    const pitch = Math.min(1, lift / 15) * (ankle[0] < x ? 1 : 0.32);
    points[15 + side] = [ankle[0] + facing * 9, ankle[1] + 4 + 8 * pitch];
    points[17 + side] = [ankle[0] - facing * 3, ankle[1] + 4 - 4 * pitch];
  }
  return { points, size: 100, floorL: floor, floorR: floor, armLFront: false, armRFront: true, legLNear: false, presence: 1 };
}

// A late closeout, a bite on the fake, or a reach to the wrong side.
function defender(spec, ms) {
  const [a, b, c, start] = spec.guard;
  const t = ms - start;
  const jump = spec === euro ? 0 : 24;
  const body = poseAt([
    [-start,a,-55,-6,a-17,0,a+16,0],[-start/2,(a+b)/2,-57,-8,(a+b)/2-14,2,(a+b)/2+15,7],
    [0,b,-51,-9,b-17,0,b+14,0],[180,b-6,-63,-7,b-17,2,b+14,4],
    [390,c,-62-jump,-6,c-12,jump,c+13,jump+5], [620,c-4,-52,-8,c-18,0,c+8,0],
    [880,c-1,-61,-3,c-18,0,c+8,0], [1020,c+1,-59,-3,c-18,0,c+15,6],
    [1170,c+4,-60,-2,c-18,0,c+19,0], [1330,c+7,-58,-3,c-12,7,c+19,0],
    [1520,c+9,-60,-2,c-5,0,c+19,0],
  ], t);
  const hands = poseAt([[-start,-25,-14,-31,-21],[0,-21,-6,-38,-30],
    [300,-23,-34,-23,-37-jump],[475,-25,-24,-32,-28-jump],
    [720,-16,-5,-25,-21],[1010,-8,4,-14,2]], t);
  return figure(body, hands, -1, -10);
}

function sample(spec, ms) {
  const body = poseAt(spec.body, ms);
  const hero = figure(body, poseAt(spec.hands, ms), 1, 0);
  const guard = defender(spec, ms);
  const [wx, wy] = hero.points[8];
  const free = spec.ball && ms < spec.ball.at(-1)[0];
  const [x, y] = free ? poseAt(spec.ball, ms) : [wx + 6, wy - 8];
  return { players: { hero, guard }, ball: { x, y, held: !free, hidden: false, floor: 0 },
    view: { x: body[0] + 54, y: spec === catchShot ? -68 : -56, height: 164 } };
}

export const classics = [catchShot, fade, euro].map(spec => ({ ...spec, fps: 1000, sample: ms => sample(spec, ms) }));
