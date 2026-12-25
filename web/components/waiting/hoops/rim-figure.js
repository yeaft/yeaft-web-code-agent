/** Painted pieces for the basket camera. Local templates use 100 units to
 * a head radius. The projected lengths change, never the thickness of a
 * foreshortened limb. Near hands can cross a face, a jersey or the ball. */
import { blend, rgb } from '../stage.js';

const rad = Math.PI / 180;
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const length = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const bearing = (a, b) => Math.atan2(a[0] - b[0], b[1] - a[1]);
const paths = new Map();
function paint(ctx, fill, d) {
  if (!paths.has(d)) paths.set(d, new Path2D(d));
  ctx.fillStyle = fill;
  ctx.fill(paths.get(d));
}

// Separate the cool reflected light under the arms from the overhead light.
function swatch(base, shadow, light) {
  return { base: rgb(base), shade: rgb(blend(base, shadow, 0.38)), light: rgb(blend(base, light, 0.19)) };
}

const kits = new WeakMap();
export function kit(colors) {
  if (kits.has(colors)) return kits.get(colors);
  const { graphite, white, copper, umber, navy, cobalt, rim, paint: gold } = colors;
  const away = swatch(cobalt, navy, white);
  const home = swatch(blend(white, cobalt, 0.07), blend(cobalt, navy, 0.42), white);
  const black = swatch(graphite, navy, white);
  const red = swatch(blend(rim, umber, 0.28), graphite, gold);
  const light = swatch(blend(copper, white, 0.21), umber, white);
  const mid = swatch(copper, graphite, white);
  const dark = swatch(blend(umber, graphite, 0.09), graphite, blend(white, copper, 0.34));
  const visitor = { cloth: away, skin: dark, trim: home.base, accent: red.base, shoes: home, away: true };
  const local = { cloth: home, skin: mid, trim: rgb(navy), accent: rgb(gold), shoes: home };
  const official = { cloth: swatch(blend(white, navy, 0.45), graphite, white), shoes: black, skin: mid, trim: black.base, official: true };
  const palette = {
    black, home, away, gold: rgb(gold),
    lead: official, trail: { ...official, skin: light, bald: true },
    hero: { ...local, skin: light, tights: home, beard: true, build: 0.98, stride: 1.18 },
    pass: { ...local, skin: dark, tights: home }, corner: { ...local, skin: dark, tights: home },
    cutter: { ...local, tights: home, shoes: away },
    rebound: { ...local, shoes: away, tights: home, left: away, bald: true, build: 1.14 },
    guard: { ...visitor, tights: black, shoes: red, bun: true, beard: true, build: 1.03 },
    wing: { ...visitor, skin: mid, shoes: red, beard: true, build: 0.92 },
    box: { ...visitor, tights: black, shoes: black, left: black, right: black, build: 1.16 },
    wide: { ...visitor, skin: mid, left: black, bald: true },
    help: { ...visitor, beard: true, build: 1.08, reach: 1.22 },
  };
  kits.set(colors, palette);
  return palette;
}

function face(ctx, p, k, ink, detail) {
  const { skin } = k;
  const yaw = p.gaze * rad;
  const side = Math.abs(Math.sin(yaw));
  const front = Math.cos(yaw);
  const pitch = p.pitch;
  const r = p.radius / 100;
  const lookUp = Math.max(0, -pitch * 1.64);
  const roll = Math.atan2(p.head[0] - p.waist[0], p.waist[1] - p.head[1]);
  ctx.save();
  ctx.translate(...p.head);
  ctx.rotate(roll * (0.24 + 0.4 * lookUp) - Math.sin(yaw) * (0.26 + pitch * 0.66));
  ctx.scale(Math.sin(yaw) < 0 ? -r : r, r);
  // Jaw and ear are distinct shapes, with the nose inside the silhouette
  // except when the view is truly in profile.
  paint(ctx, skin.shade, 'M-87 -26 Q-70 -110 11 -99 Q102 -93 97 0 L92 45 Q87 78 52 102 Q30 121 1 111 L-62 76 Q-94 48 -87 -26');
  paint(ctx, skin.base, 'M-70 -35 Q-21 -121 59 -80 Q109 -49 91 23 L88 58 Q83 73 58 94 Q23 110 -2 96 L-46 65 Q-68 57 -70 -35');
  paint(ctx, skin.light, 'M3 -68 Q80 -108 90 -11 Q80 -29 25 -15 Q10 -30 3 -68');
  if (front > -0.36) {
    const offset = side * 53;
    ctx.save();
    ctx.translate(offset, 44 * pitch - 7 - lookUp * 13);
    ctx.scale(1 - side * 0.31, 1 - pitch * 0.15);
    if (k.beard) {
      ctx.save();
      ctx.scale(1, 1 + 0.19 * lookUp);
      paint(ctx, ink.base, 'M-88 17 C-68 52 -50 53 -30 67 L-9 58 L25 57 Q48 59 59 48 L72 29 L68 69 Q50 110 20 117 C-8 124 -31 110 -65 86 Q-85 68 -88 17');
      paint(ctx, skin.base, 'M-14 79 Q4 63 36 70 L22 79 Q0 83 -14 79');
      ctx.restore();
    }
    if (detail && pitch < 0.6) {
      paint(ctx, skin.shade, 'M17 7 L31 38 L15 44 L0 39 L16 36Z M-61 8 Q-29 5 -10 17 Q-39 34 -61 8');
      paint(ctx, ink.base, 'M-64 4 Q-36 -7 -11 6 L-13 12 Q-36 4 -64 10Z');
      paint(ctx, lookUp > 0.25 ? skin.light : ink.light, 'M-49 17 Q-36 10 -16 17 Q-32 26 -49 17');
      paint(ctx, ink.base, 'M-36 13 L-20 14 L-25 23 L-34 21Z');
      if (side < 0.82) {
        paint(ctx, ink.base, 'M29 8 Q54 -5 73 4 L70 10 L32 14Z');
        paint(ctx, lookUp > 0.25 ? skin.light : ink.light, 'M36 17 Q53 11 67 16 Q55 24 36 17');
        paint(ctx, ink.base, 'M48 13 L62 13 L57 21 L48 21Z');
      }
      if (!k.beard) paint(ctx, skin.shade, 'M-21 62 Q4 56 31 60 Q9 70 -21 62');
      if (side > 0.63) paint(ctx, skin.light, 'M20 3 L45 40 L18 37Z');
    }
    ctx.restore();
  }
  if (!k.bald) {
    const back = Math.max(0, -front);
    ctx.save();
    ctx.translate(-side * 12, -9 + 12 * back + 16 * pitch - lookUp * 43);
    ctx.scale(1 - side * 0.07, 0.97 + 0.15 * pitch + 0.13 * back - lookUp * 0.4);
    paint(ctx, ink.base, 'M-94 33 Q-112 -41 -71 -72 Q-40 -103 18 -94 L40 -89 Q76 -82 92 -48 L94 -20 Q74 -52 47 -46 L6 -48 L-57 -38 L-59 7 L-75 32 L-81 17Z');
    paint(ctx, ink.light, 'M-85 -28 Q-62 -99 35 -83 Q-41 -76 -85 -28');
    if (back > 0) {
      ctx.beginPath();
      ctx.ellipse(-4, -5, 95, 41 + back * 39, 0, 0, Math.PI * 2);
      ctx.fillStyle = ink.base;
      ctx.fill();
    }
    ctx.restore();
    if (side > 0.3) paint(ctx, ink.base, 'M-95 34 Q-118 -40 -56 -64 L-21 -48 L-44 20 L-59 32 L-71 15Z');
  }
  ctx.save();
  ctx.translate(-84 + 21 * side, 12 + 30 * pitch);
  paint(ctx, skin.base, 'M16 20 Q0 44 -16 3 Q-25 -26 -4 -21 Q15 -24 16 20');
  paint(ctx, skin.shade, 'M-9 -4 Q2 -19 6 2 L2 10 Q-6 7 -9 -4');
  ctx.restore();
  if (k.bun) {
    paint(ctx, ink.base, 'M-53 -55 Q-94 -61 -83 -99 C-80 -141 -34 -152 -11 -142 Q14 -157 38 -118 Q53 -115 48 -86 Q30 -54 -53 -55');
    paint(ctx, ink.light, 'M-78 -92 Q-60 -140 -16 -132 Q-60 -120 -78 -92');
  }
  ctx.restore();
}

// The palm points down in local space. The thumb branches at the wrist;
// the four fingers share a knuckle line but have different lengths and bends.
function hand(ctx, side, radius, skin, right, open) {
  const { wrist, tip } = side;
  const d = Math.min(length(wrist, tip), 2.08 * radius);
  ctx.save();
  ctx.translate(...wrist);
  ctx.rotate(bearing(wrist, tip));
  ctx.scale((right ? 1 : -1) * radius / 100, Math.max(radius * 0.55, d) / 160);
  paint(ctx, skin.base, 'M-29 -12 Q-24 2 -33 27 L-37 72 Q-29 90 5 96 L34 84 L43 51 Q72 85 77 72 Q79 67 67 52 L44 22 Q28 12 27 -12Z');
  if (open) {
    paint(ctx, skin.base, 'M-36 67 L-50 115 Q-50 125 -43 126 Q-38 126 -33 114 L-22 86 L-31 137 Q-30 148 -24 148 Q-17 148 -14 136 L-5 90 L-6 150 Q-6 162 2 160 Q10 159 10 147 L12 90 L25 141 Q28 151 36 148 Q41 146 40 136 L33 70Z');
  } else {
    paint(ctx, skin.base, 'M-36 68 L-31 119 Q-29 129 -19 126 L-18 83 L-15 139 Q-12 147 -5 144 L-2 87 L0 150 Q1 160 8 158 Q15 157 15 145 L16 87 L22 141 Q25 149 31 147 Q38 145 36 133 L33 70Z');
  }
  paint(ctx, skin.light, 'M3 5 Q42 13 52 49 L27 30 L26 61 Q20 50 3 5');
  ctx.restore();
}

// Cross sections are independent from length: flexed deltoid, triceps,
// forearm and calf taper differently even when seen almost end on.
function muscle(ctx, a, b, width, tone, end, bulge, detail) {
  const n = Math.max(0.35, length(a, b) / width);
  ctx.save();
  ctx.translate(...a);
  ctx.rotate(bearing(a, b));
  ctx.scale(width, width);
  ctx.beginPath();
  ctx.moveTo(-1, 0);
  ctx.bezierCurveTo(-1, -1.26, 1.09, -1.3, 1, 0);
  ctx.bezierCurveTo(bulge, n * 0.36, end + 0.05, n * 0.73, end, n);
  ctx.bezierCurveTo(end, n + end, -end, n + end * 1.24, -end, n);
  ctx.bezierCurveTo(-end - 0.03, n * 0.72, -bulge - 0.22, n * 0.54, -1, 0);
  ctx.fillStyle = tone.base;
  ctx.fill();
  if (!detail) {
    ctx.restore();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(-1, 0);
  ctx.bezierCurveTo(-bulge - 0.22, n * 0.54, -end - 0.03, n * 0.72, -end, n);
  ctx.quadraticCurveTo(-0.2, n + 0.75 * end, end, n);
  ctx.bezierCurveTo(-0.68, n * 0.92, -0.18, n * 0.21, -1, 0);
  ctx.fillStyle = tone.shade;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(-0.52, -0.58);
  ctx.quadraticCurveTo(0.91, -1.03, 0.8, n * 0.45);
  ctx.quadraticCurveTo(0.54, 0, -0.52, -0.58);
  ctx.fillStyle = tone.light;
  ctx.fill();
  ctx.restore();
}

function shoe(ctx, { ankle, toe }, r, shoes, trim) {
  const distance = Math.max(r * 0.97, length(ankle, toe));
  ctx.save();
  ctx.translate(...ankle);
  ctx.rotate(bearing(ankle, toe) + Math.PI / 2);
  // The outside edge of the sole is underneath in profile.
  ctx.scale(distance / 196, (toe[0] < ankle[0] ? -1 : 1) * r / 100);
  paint(ctx, shoes.shade, 'M-42 -18 Q-24 11 22 -21 L56 -26 Q75 -9 114 -3 C148 1 183 -21 197 8 Q209 39 150 47 L-14 47 Q-66 42 -42 -18');
  paint(ctx, shoes.base, 'M-45 0 L-42 -22 Q-28 3 27 -24 L55 -33 Q68 -21 92 -13 L127 -4 Q177 -12 192 4 Q175 21 128 23 L-39 21Z');
  paint(ctx, trim, 'M-41 -9 L-16 -2 L-9 13 L22 20 L-42 19Z M41 -10 L99 -4 L91 7 L71 -2 L27 9Z');
  paint(ctx, shoes.light, 'M-43 26 Q99 40 196 14 Q193 40 132 43 L-33 43Z');
  ctx.restore();
}

function arm(ctx, p, side, k, kit, near, detail) {
  const r = p.radius * (k.build ?? 1) * 0.93 * (near ? (k.reach ?? 1) : 1);
  const joint = p[side];
  const { shoulder, elbow, wrist } = joint;
  const sleeve = k[side];
  muscle(ctx, shoulder, elbow, r * 0.61, k.skin, 0.71, 0.93, detail);
  if (sleeve) muscle(ctx, mix(shoulder, elbow, 0.55), elbow, r * 0.54, sleeve, 0.82, 0.96, detail);
  muscle(ctx, elbow, wrist, r * 0.46, sleeve ?? k.skin, 0.56, 1.12, detail);
  if (k.official) muscle(ctx, shoulder, mix(shoulder, elbow, 0.64), r * 0.66, kit.black, 0.93, 1, false);
  if (detail && !k.away && !k.official) muscle(ctx, mix(elbow, wrist, 0.86), wrist, r * 0.3, sleeve ?? kit.home, 0.93, 1, false);
  hand(ctx, joint, Math.min(p.radius * 1.14, r), k.skin, side === 'right', near);
}

function leg(ctx, limb, hip, r, k, kit, detail) {
  const { knee, ankle } = limb;
  if (k.official) {
    muscle(ctx, hip, knee, r * 0.91, kit.black, 0.84, 0.91, detail);
    muscle(ctx, knee, ankle, r * 0.8, kit.black, 0.75, 0.99, detail);
    shoe(ctx, limb, r, kit.black, kit.black.light);
    return;
  }
  const tone = k.tights ?? k.skin;
  const lower = r * (k.stride ?? 1);
  muscle(ctx, hip, knee, lower * 0.87, tone, 0.67, 0.98, detail);
  if (k.stride && length(hip, knee) > lower * 1.4) {
    muscle(ctx, mix(hip, knee, 0.65), mix(hip, knee, 0.79), lower * 0.74, kit.black, 0.89, 0.89, false);
  }
  muscle(ctx, knee, ankle, lower * 0.58, tone, 0.56, 1.13, detail);
  if (!k.tights) muscle(ctx, mix(knee, ankle, 0.7), ankle, lower * 0.4, kit.black, 0.94, 1, false);
  shoe(ctx, limb, lower * 1.08, k.shoes, k.away ? kit.home.base : kit.away.base);
}

function shorts(ctx, hip, knee, r, k, sign) {
  const n = Math.max(74, 70 * length(hip, knee) / r);
  ctx.save();
  ctx.translate(...hip);
  ctx.rotate(bearing(hip, knee));
  ctx.scale(sign * r * (k.stride ? 1.1 : 1) / 100, r / 100);
  ctx.fillStyle = k.cloth.base;
  ctx.beginPath();
  ctx.moveTo(-86, -27);
  ctx.quadraticCurveTo(5, -81, 87, -32);
  ctx.bezierCurveTo(122, 18, 83, n * 0.72, 96, n);
  ctx.quadraticCurveTo(27, n + 33, -85, n + 4);
  ctx.quadraticCurveTo(-72, n * 0.59, -86, -27);
  ctx.fill();
  ctx.fillStyle = k.cloth.shade;
  ctx.beginPath();
  ctx.moveTo(-86, -26);
  ctx.lineTo(-45, n * 0.66);
  ctx.lineTo(-6, n * 0.84);
  ctx.lineTo(-82, n + 3);
  ctx.fill();
  ctx.translate(0, n);
  paint(ctx, k.trim, 'M-86 -1 Q10 23 95 -8 L96 1 Q27 32 -85 5Z');
  paint(ctx, k.accent, 'M86 -74 L94 -16 L84 -10 L75 -55Z');
  ctx.restore();
}

function jersey(ctx, p, k, kit, center, r) {
  const { yaw, waist, left, right } = p;
  const down = bearing(center, waist);
  const n = Math.max(100, 100 * length(center, waist) / r);
  const span = (left.shoulder[0] - right.shoulder[0]) * Math.cos(down) + (left.shoulder[1] - right.shoulder[1]) * Math.sin(down);
  const w = Math.max(107, Math.min(192, 50 * Math.abs(span) / r + 9));
  const v = (left.shoulder[1] - right.shoulder[1]) * Math.cos(down) - (left.shoulder[0] - right.shoulder[0]) * Math.sin(down);
  const tilt = Math.max(-n * 0.42, Math.min(n * 0.42, 44 * v / r * Math.tanh(span / r)));
  const front = Math.cos(yaw * rad);
  const shift = Math.sin(yaw * rad);
  ctx.save();
  ctx.translate(...center);
  ctx.rotate(down);
  ctx.scale(r / 100, r / 100);
  // A soft wedge bridges the two cuffs even on a split step.
  ctx.fillStyle = k.official ? kit.black.base : k.cloth.base;
  ctx.beginPath();
  ctx.moveTo(-130, n - 45);
  ctx.quadraticCurveTo(-148, n + 51, -50, n + 95);
  ctx.lineTo(24, n + 104);
  ctx.quadraticCurveTo(140, n + 67, 133, n - 46);
  ctx.fill();
  ctx.fillStyle = k.cloth.base;
  ctx.beginPath();
  ctx.moveTo(-w, -tilt - 39);
  ctx.quadraticCurveTo(-61, -72 - tilt / 3, 0, -57);
  ctx.quadraticCurveTo(68, -72 + tilt / 3, w, tilt - 39);
  ctx.bezierCurveTo(w + 30, tilt + 70, 103, n * 0.68, 139, n + 8);
  ctx.quadraticCurveTo(0, n + 45, -140, n + 10);
  ctx.bezierCurveTo(-98, n * 0.63, -w - 36, -tilt + 96, -w, -tilt - 39);
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.scale(shift < 0 ? -1 : 1, 1);
  ctx.fillStyle = k.cloth.shade;
  ctx.beginPath();
  ctx.moveTo(-w - 33, -81);
  ctx.quadraticCurveTo(-w + 84, n * 0.59, -69, n * 0.68);
  ctx.lineTo(-111, n * 0.71);
  ctx.lineTo(-29, n * 0.87);
  ctx.lineTo(-90, n * 0.84);
  ctx.lineTo(-28, n + 36);
  ctx.lineTo(-w - 39, n + 41);
  ctx.fill();
  ctx.fillStyle = k.cloth.light;
  ctx.beginPath();
  ctx.moveTo(-w * 0.45, 28);
  ctx.quadraticCurveTo(w * 0.43, 21, w, -4);
  ctx.quadraticCurveTo(w * 0.6, n * 0.29, -w * 0.45, 28);
  ctx.fill();
  ctx.translate(Math.abs(shift) * 92, 0);
  ctx.scale(Math.max(0.16, Math.abs(front)), Math.min(1, n / 300));
  if (k.official) {
    paint(ctx, k.trim, 'M-85 -45 L-22 29 L10 29 L70 -52 L-4 14Z M22 70 L74 70 L74 113 L22 113Z');
    ctx.restore();
    ctx.restore();
    return;
  }
  if (front > 0) {
    paint(ctx, k.trim, 'M-87 -71 Q-80 54 13 60 Q86 38 79 -69Z');
    paint(ctx, k.skin.shade, 'M-74 -68 C-66 16 -12 66 31 31 Q67 7 65 -67Z');
    ctx.translate(0, 169);
    if (k.away) {
      paint(ctx, k.trim, 'M-103 -48 Q0 -73 98 -54 L92 -27 Q0 -43 -93 -23Z');
      paint(ctx, k.accent, 'M-99 -41 L-54 -49 L-58 -30 L-103 -24Z M-46 -50 L0 -53 L-5 -35 L-51 -30Z M8 -54 L57 -52 L51 -34 L2 -36Z M66 -53 L101 -48 L98 -28 L59 -33Z M-53 -9 L49 -14 L50 21 L-35 33Z');
    } else {
      paint(ctx, k.trim, 'M-89 0 A89 89 0 1 0 89 0 A89 89 0 1 0 -89 0');
      paint(ctx, kit.gold, 'M-71 7 L24 -56 L49 42 L36 48 L27 -7 L-14 4 L44 10 L49 25 L-69 17Z');
      paint(ctx, kit.away.base, 'M-60 3 L17 -39 L19 -24Z M-26 30 L27 30 L29 46 L-17 49Z');
    }
  } else {
    paint(ctx, k.trim, 'M-74 -56 Q0 -8 74 -56 L81 -41 Q0 8 -81 -41Z M-100 77 Q0 41 100 77 L94 98 Q0 66 -94 98Z');
    paint(ctx, k.accent, 'M-62 117 L64 113 L60 155 L-64 162Z M-57 175 L59 169 L57 188 L-56 199Z');
  }
  ctx.restore();
  for (const sign of [-1, 1]) {
    ctx.save();
    ctx.scale(sign, 1);
    ctx.translate(w, tilt * sign);
    paint(ctx, k.trim, 'M-29 -42 C-4 -3 -46 71 -8 111 C-34 51 18 -6 -16 -37Z');
    ctx.restore();
  }
  ctx.translate(0, n);
  paint(ctx, k.away ? k.accent : k.cloth.shade, 'M-138 -4 Q-27 31 135 -6 L140 11 Q-22 47 -139 11Z');
  ctx.restore();
}

export function athlete(ctx, name, p, palette, time, scale) {
  const k = palette[name];
  // At chat size a distant face is only 4–6 CSS pixels across. Keep the
  // full silhouette and all five fingers, not subpixel creases and brows.
  const detail = p.radius * scale > 4;
  const center = mix(p.left.shoulder, p.right.shoulder, 0.5);
  const r = p.radius * (k.build ?? 1);
  const angle = bearing(center, p.waist);
  const dx = Math.cos(angle) * r * 0.69, dy = Math.sin(angle) * r * 0.69;
  const front = Math.cos(p.yaw * rad);
  const near = Math.sin(p.yaw * rad) > 0 ? 'right' : 'left';
  const far = near === 'right' ? 'left' : 'right';
  const legs = [far, near].map(side => {
    const shift = side === 'left' ? front : -front;
    const sign = shift > 0 ? 1 : -1;
    return { limb: p[side], hip: [p.waist[0] + dx * shift, p.waist[1] + dy * shift], sign };
  });
  for (const { limb, hip } of legs) leg(ctx, limb, hip, r, k, palette, detail);
  if (!k.official) {
    for (const { limb, hip, sign } of legs) shorts(ctx, hip, limb.knee, r, k, sign);
  }
  // Put the far forearm on the chest to receive the pass and switch hands.
  const gather = name === 'hero' && time >= 7 && time < 40;
  if (!gather) arm(ctx, p, far, k, palette, false, detail);
  // The lens can see the full shoulder line even when the spine projects
  // almost horizontally. Join the traps before painting the armholes.
  for (const { shoulder } of [p.left, p.right]) {
    muscle(ctx, center, shoulder, r * 0.66, k.cloth, 0.88, 1.18, false);
  }
  const neck = mix(center, p.head, 0.28);
  muscle(ctx, p.head, neck, r * 0.64, k.skin, 1.03, 0.87, detail);
  muscle(ctx, neck, center, r * 0.69, k.skin, 1.56, 1.22, detail);
  jersey(ctx, p, k, palette, center, r);
  if (gather) arm(ctx, p, far, k, palette, true, detail);
  const across = (name === 'hero' && time >= 41 && time < 49) || (name === 'help' && time >= 44 && time < 51);
  if (across) face(ctx, p, k, palette.black, detail);
  arm(ctx, p, near, k, palette, true, detail);
  if (!across) face(ctx, p, k, palette.black, detail);
}

export function grip(ctx, p, palette, time) {
  const fingers = side => hand(ctx, p[side], p.radius, palette.hero.skin, side === 'right', true);
  if ((time >= 7.9 && time < 17) || (time >= 29.5 && time < 40)) fingers('right');
  if ((time >= 8.5 && time < 17.8) || (time > 20 && time < 25.7) || (time >= 28 && time < 45)) fingers('left');
}
