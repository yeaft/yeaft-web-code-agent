/** Above the glass. All tracks use the same 480 × 270 film plane, not the
 * orthographic court. One exposure per four ticks, starting at exposure 13.
 * Interpolate camera and anchors, never morph the hand-drawn silhouettes. */
import { hero, guard, help, drive, box, wing, rebound } from './floater.js';

// Exposure, head XY, scale (%). The on-ball defender runs out of the picture
// at the top. The shot blocker enters from under the camera, not the wing.
const chase = [
  [13,296,121,90],[14,295,115,91],[15,297,105,95],[16,294,95,96],[17,289,89,95],
  [18,277,94,92],[19,273,96,88],[20,267,90,84],[21,259,84,81],[22,252,85,80],
  [23,245,84,79],[24,237,80,78],[25,226,76,77],[26,216,76,76],[27,207,72,76],
  [28,199,68,76],[29,193,65,76],[30,186,59,76],[31,181,51,76],[32,181,46,76],
  [33,182,40,77],[34,182,31,77],[35,187,23,78],[36,187,17,78],[37,188,19,78],
  [38,188,22,78],[39,195,17,78],[40,206,8,79],[41,223,-15,80],[44,290,-143,82],[46,320,-226,83],
];
const contest = [
  [39,151,278,131],[40,168,242,135],[41,184,218,139],[42,194,197,143],
  [43,204,173,148],[44,212,147,152],[45,222,122,157],[46,234,103,159],
  [47,239,88,162],[48,241,75,164],[49,242,69,166],[50,241,78,167],
  [51,240,89,169],[52,242,94,171],[53,248,99,174],[54,258,101,176],
  [55,270,99,180],[56,280,86,184],[57,289,76,187],[58,297,70,189],
  [59,305,65,190],[60,310,64,191],[63,313,70,192],[66,306,81,192],[71,282,95,194],
];
const retreat = [
  [22,635,246,116],[25,540,236,116],[27,478,222,115],[29,434,204,114],
  [31,392,183,112],[34,373,152,108],[37,370,102,105],[39,365,76,101],
  [41,367,50,100],[43,399,11,101],[45,441,-37,104],[48,513,-108,105],
  [52,610,-227,106],[55,700,-300,106],
];
const follow = [
  [38,83,336,115],[40,100,278,120],[42,122,218,125],[44,130,176,132],
  [46,143,145,141],[48,153,128,150],[50,148,138,158],[52,143,148,168],
  [54,148,153,183],[56,165,164,196],[58,192,178,209],[60,208,186,218],
  [62,219,192,215],[64,228,203,211],[67,236,230,210],[71,244,282,211],
];
const weakSide = [
  [13,84,131,129],[17,90,149,134],[22,83,175,139],[26,46,190,144],
  [29,21,196,146],[32,8,195,148],[36,-1,185,148],[39,12,190,149],[40,33,181,150],
  [42,68,152,152],[44,85,110,155],[46,105,83,160],[48,118,90,165],[50,117,101,170],
  [53,108,119,178],[56,101,124,186],[59,116,123,190],[63,135,118,193],[71,154,102,195],
];

// Left & right ends of the free throw line. The key rolls with the camera,
// then straightens as the rim comes under the lens.
const key = [
  [13,136,197,388,208],[18,145,214,397,227],[22,132,215,386,222],
  [26,107,216,359,210],[29,87,211,334,195],[31,77,199,323,174],
  [33,68,181,310,150],[36,55,163,299,125],[38,44,164,285,116],
  [39,48,155,283,108],[40,58,143,283,97],[41,74,125,295,84],
  [42,83,100,308,66],[43,94,72,320,43],[44,102,42,322,21],
  [45,112,16,335,0],[46,119,-8,342,-13],[48,110,-32,352,-36],
  [51,79,-64,380,-63],[54,24,-110,448,-112],[57,-56,-166,539,-172],
  [60,-84,-190,560,-198],[71,-84,-190,560,-198],
];
// Centre, outer radius, roll in degrees.
const iron = [
  [13,260,442,22,3],[32,170,402,23,-6],[38,149,355,24,-11],[40,177,308,26,-11],
  [41,191,270,27,-11],[42,221,242,29,-10],[43,230,218,30,-9],[44,231,193,31,-7],
  [45,236,171,32,-4],[46,240,154,32,-2],[47,242,143,32,-1],[48,242,144,33,0],
  [50,242,163,36,-1],[52,241,169,43,0],[54,239,175,52,-1],[56,240,172,58,-1],
  [58,240,161,59,-1],[60,240,154,60,-1],[71,240,154,60,-1],
];
// The ball passes above the source crop. Open the frame over the apex so
// the whole arc remains readable on the narrow, vertically faded stage.
const lens = [
  [13,232,118,258],[21,238,119,252],[30,235,120,244],[35,230,121,248],
  [39,221,130,260],[41,226,132,276],[43,231,121,298],[45,236,105,298],
  [48,240,80,360],[50,240,79,366],[52,240,96,349],[55,240,137,324],
  [58,240,139,284],[61,240,139,280],[71,240,139,280],
];
function contact([x, y, scale, dx, dy, radius], i) {
  return [13 + i, x + scale * dx / 100, y + scale * dy / 100, scale * radius / 100];
}
const carry = drive.slice(0, 33).map(contact);
const flight = [
  carry.at(-1),[46,324,-10,13],[47,332,-30,16],[48,338,-44,19],
  [49,342,-50,21],[50,340,-47,23],[51,331,-33,25],[52,319,-14,28],
  [53,305,6,30],[54,289,34,32],[55,273,69,33],[56,260,109,32],
  [57,246,145,31],[57.5,240,164,30],[58,235,182,28],[59,229,199,25],
  [60,229,207,22],[62,232,210,19],[65,237,213,17],[68,241,222,16],[71,247,234,15],
];

function read(track, time) {
  let i = 0;
  while (i + 1 < track.length - 1 && track[i + 1][0] < time) i++;
  const a = track[i], b = track[i + 1];
  const u = Math.max(0, Math.min(1, (time - a[0]) / (b[0] - a[0])));
  return a.slice(1).map((v, j) => v + (b[j + 1] - v) * u);
}

// Drive rows: head x/y and scale, then either local grip x/y/r before
// release or the torso rotation on the way out of the picture.
const runner = drive.map(([x, y, scale, roll], i) => [13 + i, x, y, scale, i > 32 ? roll : 0]);
function figure(track, drawings, time, stride = 1) {
  const [x, y, size, rotation = 0] = read(track, time);
  const index = Math.max(0, Math.min(drawings.length - 1, Math.round((time - track[0][0]) / stride)));
  return { x, y, scale: size / 100, rotation, shape: drawings[index] };
}

const ms = frame => (frame - 13) * 1000 / 15;
// Keep the original possession slot so the next shot starts on the same
// clock tick. Spend the extra 47 ms in the reconstructed part of the arc.
const fire = ms(45);
const make = fire + 880.1379261730373;
export const overhead = {
  fire, make,
  sample(local) {
    const hold = Math.max(0, Math.min(1, (local - fire) / (make - fire)));
    const time = 13 + (local - hold * (make - ms(57.5))) * 0.015;
    const [x, y, height] = read(lens, time);
    const [cx, cy, r, roll] = read(iron, time);
    const players = { hero: figure(runner, hero, time), guard: figure(chase, guard, time), box: figure(weakSide, box, time, 2) };
    if (time >= 22 && time < 55) players.wing = { ...figure(retreat, wing, time, 2), mirror: true };
    if (time >= 38) players.rebound = figure(follow, rebound, time, 2);
    if (time >= 39) players.help = figure(contest, help, time);
    players.box.scale *= 0.82 + Math.max(0, Math.min(1, (time - 49) / 9)) * 0.28;
    if (players.wing) players.wing.scale *= 0.83;
    if (players.help) players.help.scale *= 0.95;
    const [bx, by, radius] = read(time < 45 ? carry : flight, time);
    const ball = { x: bx, y: by, radius, held: time >= 29 && time < 45 };
    if (time >= 28 && time < 45) {
      // Allow the ball to roll across the palm between exposures, but
      // keep its centre within half a radius of the painted grip.
      const [, , , dx, dy] = drive[Math.round(time) - 13];
      const p = players.hero;
      const x = p.x + p.scale * dx, y = p.y + p.scale * dy;
      const roll = Math.min(1, radius * 0.5 / (Math.hypot(bx - x, by - y) || 1));
      ball.x = x + (bx - x) * roll;
      ball.y = y + (by - y) * roll;
    }
    return {
      players, ball, view: { x, y, height, baseline: true }, sinceRelease: local - fire,
      overhead: { time, key: read(key, time), rim: { x: cx, y: cy, r, roll } },
    };
  },
};
