// Basketball waiting stage: tracked possessions and continuous court finishes.
import { resolveHoopsCamera } from './hoops/camera.js';
import { drawHoopsFrame } from './hoops/draw.js';
import { HOOPS_POSTER_MS, HOOPS_STILLS, isRimView, resolveHoopsPlay } from './hoops/play.js';
import { createStageAnimation } from './stage.js';

export const scene = {
  name: 'HoopsWaiting',
  className: 'hoops-scene',
  singleLayer: isRimView,
  posterMs: HOOPS_POSTER_MS,
  // With motion reduced, show the key moments without the moving camera.
  stills: HOOPS_STILLS,
  tokens: {
    ink: '--hoops-ink', soft: '--hoops-soft', surface: '--hoops-surface',
    line: '--hoops-line', rig: '--hoops-rig', net: '--hoops-net', rim: '--hoops-rim',
    ball: '--hoops-ball', text: '--hoops-text',
    maple: '--hoops-maple', paint: '--hoops-paint', cobalt: '--hoops-cobalt',
    navy: '--hoops-navy', white: '--hoops-white', graphite: '--hoops-graphite',
    copper: '--hoops-copper', umber: '--hoops-umber',
  },
  paint(ctx, { elapsedMs, width, height, colors, core, backdrop }) {
    const play = resolveHoopsPlay(elapsedMs);
    const camera = resolveHoopsCamera(play, core);
    drawHoopsFrame(ctx, { play, camera, width, height, colors, core, backdrop });
    return { beat: play.beat, shot: camera.shot, id: play.id };
  },
};

export default { id: 'hoops', layout: 'stage', component: createStageAnimation(scene) };
