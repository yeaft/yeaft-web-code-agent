/** Map the possession's continuous court coordinates into the stage core. */
export function resolveHoopsCamera(play, core) {
  const { view } = play.capture;
  const k = core.height / view.height;
  const cx = core.x + core.width / 2;
  const cy = core.y + core.height / 2;
  return {
    shot: play.shot, k, baseline: view.baseline, corner: view.corner,
    x: x => cx + (x - view.x) * k,
    y: y => cy + (y - view.y) * k,
  };
}
