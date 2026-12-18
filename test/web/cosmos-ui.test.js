// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import * as Vue from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import {
  readUiMode,
  writeUiMode,
  sendYeaftAutoRouteMessage,
  handleYeaftSessionRouted,
  handleYeaftAutoRouteError,
  clearPendingAutoRoutes,
} from '../../web/stores/helpers/yeaft-auto-route.js';
import {
  PLANETS,
  COSMOS_DRAWER_WIDTH,
  loadCosmosConstants,
  saveCosmosConstants,
  resolvePlanetAssignments,
  moveOrSwapPlanetBinding,
  scaleBand,
  clampCosmosDrawerWidth,
  loadCosmosDrawerWidth,
  saveCosmosDrawerWidth,
  keplerPos,
  keplerOrbitPoint,
} from '../../web/cosmos/constants.js';
import {
  COSMIC_EVENTS,
  MIN_EVENT_INTERVAL_SEC,
  MAX_EVENT_INTERVAL_SEC,
  MAX_CONCURRENT_EVENTS,
  EVENT_DISTANT_MIN_SCALE,
  EVENT_DISTANT_MAX_SCALE,
  createCosmicEventState,
  startCosmicEvent,
  focusActiveCosmicEvent,
  focusCosmicEventByUid,
  unfocusCosmicEvent,
  stopCosmicEvent,
  setCosmicEventZoom,
  tickCosmicEvents,
  scrubCosmicEvent,
  pickRandomEventIndex,
  pickRandomDistantLocation,
  getEventScreenPosition,
  computeEventFrame,
  computeEventFrames,
  hitTestAmbientEvent,
  computeEventDistDepth,
  computeEventFlightDuration,
  getFlightWarpEnergy,
  getEventLens,
  getEventAmbient,
  getEventShockWave,
  getSolarTelescopeTransform,
  formatEventDistance,
  formatEventPhysicalDistance,
} from '../../web/cosmos/events-controller.js';
import {
  STAR_SYSTEMS,
  SOAR_MIN_SPEED,
  SOAR_MAX_SPEED,
  createVoyageState,
  toggleSoarMode,
  setSoarSpeed,
  toggleSoarAutoPilot,
  startSystemWarp,
  getNextStarSystemId,
  getActiveStarSystem,
  computeSystemWarpDuration,
  tickVoyageState,
  getVoyageSkyUniforms,
  projectSoarBeacons,
  formatSystemDistance,
} from '../../web/cosmos/star-systems.js';
import {
  projectAgentsForCosmos,
  buildCosmosProjectSessionTree,
  filterCosmosSessions,
} from '../../web/cosmos/agent-projection.js';
import { acceptSessionDiscoveryResponse } from '../../web/stores/helpers/session-discovery.js';
import { sidebarSessionCatalogRows } from '../../web/stores/helpers/sidebar-session-catalog.js';
import { clampFixedMenuCoordinates } from '../../web/utils/fixed-menu-position.js';
import { bakeProceduralWebGLTextures } from '../../web/cosmos/gpu-texture-baker.js';
import { createCosmosEngine } from '../../web/cosmos/gl-engine.js';
import { computeSolarProjectionLayout, clampCamPan, CAM_PAN_MAX, stepCosmosFrame } from '../../web/cosmos/stage-loop.js';
import {
  COSMOS_TEXTURE_MANIFEST,
  requestCosmosTextureGroup,
  uploadImageToWebGLTexture,
  getLoadedCosmosImage,
  __resetCosmosTextureCacheForTests,
} from '../../web/cosmos/texture-loader.js';
import {
  computeSessionSatellites,
  drawSessionSatellites,
} from '../../web/cosmos/session-satellites.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

describe('Cosmos UI Mode & Auto-Route Store Helper', () => {
  it('defaults to cosmos mode and persists classic/cosmos switches', () => {
    const storage = createMemoryStorage();
    expect(readUiMode(storage)).toBe('cosmos');
    expect(writeUiMode('classic', storage)).toBe('classic');
    expect(readUiMode(storage)).toBe('classic');
    expect(writeUiMode('cosmos', storage)).toBe('cosmos');
    expect(readUiMode(storage)).toBe('cosmos');
  });

  it('sends yeaft_auto_route_send with sanitized attachments, quickSend, and resolves on yeaft_session_routed', async () => {
    const sentFrames = [];
    const store = {
      agents: [{ id: 'ag-1', online: true, capabilities: ['session_auto_route'] }],
      llmConfig: {},
      yeaftAvailableModels: [],
      yeaftProcessingSessions: {},
      sendWsMessage: vi.fn((frame) => {
        sentFrames.push(frame);
        return true;
      }),
    };

    const promise = sendYeaftAutoRouteMessage(store, {
      agentId: 'ag-1',
      text: 'Inspect Cosmos shader perf',
      cosmosDelivery: true,
      attachments: [
        { fileId: 'f-1', isImage: true, previewUrl: 'blob:ignored', name: 'shot.png' },
        { fileId: '' },
      ],
      preferredSceneId: 'auto',
      quickSend: { model: 'copilot/gpt-6.2-sol', effort: 'high' },
    });

    expect(sentFrames).toHaveLength(1);
    const frame = sentFrames[0];
    expect(frame.type).toBe('yeaft_auto_route_send');
    expect(frame.agentId).toBe('ag-1');
    expect(frame.cosmosDelivery).toBe(true);
    expect(frame).not.toHaveProperty('_knowledgeSessionIds');
    expect(frame.attachments).toEqual([{ fileId: 'f-1', isImage: true }]);
    expect(frame.preferredSceneId).toBeUndefined();
    expect(frame.quickSend).toEqual({ model: 'copilot/gpt-6.2-sol', effort: 'high', maxOutputTokens: null });

    const handled = handleYeaftSessionRouted(store, {
      ok: true,
      agentId: 'ag-1',
      requestId: frame.requestId,
      clientMessageId: frame.id,
      sessionId: 'sess-42',
      decision: 'created',
      title: 'Cosmos Shader Perf',
    });
    expect(handled).toBe(true);

    const res = await promise;
    expect(res.ok).toBe(true);
    expect(res.sessionId).toBe('sess-42');
    expect(res.decision).toBe('created');
    expect(store.yeaftProcessingSessions['ag-1\u001fsess-42']).toBe(true);
  });

  it('does not mark processing when auto-route directly answered an AskUser prompt', async () => {
    const sentFrames = [];
    const store = {
      agents: [{ id: 'ag-1', online: true, capabilities: ['session_auto_route'] }],
      yeaftProcessingSessions: {},
      sendWsMessage: (f) => { sentFrames.push(f); return true; },
    };

    const promise = sendYeaftAutoRouteMessage(store, { agentId: 'ag-1', text: 'Yes, deploy now' });
    handleYeaftSessionRouted(store, {
      ok: true,
      agentId: 'ag-1',
      requestId: sentFrames[0].requestId,
      sessionId: 'sess-ask',
      decision: 'matched',
      answeredAskUser: true,
    });

    const res = await promise;
    expect(res.ok).toBe(true);
    expect(res.answeredAskUser).toBe(true);
    expect(store.yeaftProcessingSessions['ag-1\u001fsess-ask']).toBeUndefined();
  });

  it('rejects unsupported or offline agents cleanly and handles server error frames + logout cleanup', async () => {
    const store = {
      agents: [
        { id: 'ag-old', online: true, capabilities: ['work_center'] },
        { id: 'ag-off', online: false, capabilities: ['session_auto_route'] },
        { id: 'ag-ok', online: true, capabilities: ['session_auto_route'] },
      ],
      sendWsMessage: vi.fn(() => true),
    };

    const resOld = await sendYeaftAutoRouteMessage(store, { agentId: 'ag-old', text: 'hi' });
    expect(resOld.ok).toBe(false);
    expect(resOld.code).toBe('session_auto_route_unsupported');

    const resOff = await sendYeaftAutoRouteMessage(store, { agentId: 'ag-off', text: 'hi' });
    expect(resOff.ok).toBe(false);
    expect(resOff.code).toBe('agent_unavailable');

    const pErr = sendYeaftAutoRouteMessage(store, { agentId: 'ag-ok', text: 'attach test' });
    const req = store.sendWsMessage.mock.calls[0][0];
    expect(handleYeaftAutoRouteError(store, {
      requestId: req.requestId,
      code: 'invalid_attachment',
      message: 'Attachment expired',
    })).toBe(true);
    const errRes = await pErr;
    expect(errRes.ok).toBe(false);
    expect(errRes.code).toBe('invalid_attachment');

    const pRejected = sendYeaftAutoRouteMessage(store, { agentId: 'ag-ok', text: 'Follow up' });
    handleYeaftSessionRouted(store, { ok: false, requestId: store.sendWsMessage.mock.lastCall[0].requestId,
      code: 'invalid_quick_send', error: 'Invalid model' });
    expect(await pRejected).toMatchObject({ ok: false, code: 'invalid_quick_send' });

    const pCancel = sendYeaftAutoRouteMessage(store, { agentId: 'ag-ok', text: 'pending on logout' });
    clearPendingAutoRoutes(store, 'logout');
    const cancelRes = await pCancel;
    expect(cancelRes.ok).toBe(false);
    expect(cancelRes.code).toBe('logout');
  });
});

describe('Cosmos Planet Assignments & Constants Persistence', () => {
  it('allocates agents deterministically, moves to empty planets, and swaps occupied orbits', () => {
    const agents = [
      { id: 'mac', name: 'MacBook', online: true },
      { id: 'cloud', name: 'Cloud', online: true },
      { id: 'ci', name: 'CI', online: false },
    ];

    const initial = resolvePlanetAssignments(agents, {});
    expect(initial.agentToPlanet.cloud).toBe('earth');
    expect(initial.agentToPlanet.mac).toBe('saturn');
    expect(initial.agentToPlanet.ci).toBe('jupiter');

    // Move mac to empty mars
    const moved = moveOrSwapPlanetBinding(agents, initial.agentToPlanet, 'mac', 'mars');
    expect(moved.changed).toBe(true);
    expect(moved.swappedWith).toBeNull();
    expect(moved.bindings.mac).toBe('mars');
    expect(moved.bindings.cloud).toBe('earth');

    // Swap mac (mars) with cloud (earth)
    const swapped = moveOrSwapPlanetBinding(agents, moved.bindings, 'mac', 'earth');
    expect(swapped.changed).toBe(true);
    expect(swapped.swappedWith).toBe('cloud');
    expect(swapped.bindings.mac).toBe('earth');
    expect(swapped.bindings.cloud).toBe('mars');
  });

  it('persists and clamps cosmic constants including active flash, preview mode & auto events', () => {
    const storage = createMemoryStorage();
    // Default autoZoom is false so spontaneous random events emerge gently in distant space
    expect(loadCosmosConstants(storage).eventsAutoZoom).toBe(false);
    saveCosmosConstants({
      orbitSpeed: 99,
      starDensity: 0.1,
      activeFlash: false,
      livePreviewMode: '3',
      eventsAutoEnabled: false,
      eventsAutoZoom: true,
    }, storage);

    const loaded = loadCosmosConstants(storage);
    expect(loaded.orbitSpeed).toBe(2.5);
    expect(loaded.starDensity).toBe(0.35);
    expect(loaded.activeFlash).toBe(false);
    expect(loaded.livePreviewMode).toBe('3');
    expect(loaded.eventsAutoEnabled).toBe(false);
    expect(loaded.eventsAutoZoom).toBe(true);

    saveCosmosConstants({ eventsAutoZoom: false }, storage);
    expect(loadCosmosConstants(storage).eventsAutoZoom).toBe(false);

    expect(scaleBand(24)).toBe('web');
    expect(scaleBand(21)).toBe('galaxy');
    expect(scaleBand(13)).toBe('solar');
    expect(scaleBand(7)).toBe('horizon');
  });
});

describe('Cosmos Random-Interval Event Scheduler & Stop Control', () => {
  it('picks random non-repeating events, finishes single-shot into cooldown, and stops immediately on demand', () => {
    const fixedValues = [0.2, 0.5, 0.2, 0.8, 0.4, 0.9, 0.1];
    let i = 0;
    const rng = () => fixedValues[i++ % fixedValues.length];

    for (let k = 0; k < COSMIC_EVENTS.length; k++) {
      expect(pickRandomEventIndex(k, () => k / COSMIC_EVENTS.length)).not.toBe(k);
    }

    const sim = createCosmicEventState({ autoEnabled: true, rng });
    expect(sim.active).toBeNull();

    // Observe an event explicitly
    const act = startCosmicEvent(sim, 'supernova', { observe: true, rng });
    expect(act.def.id).toBe('supernova');
    expect(act.observing).toBe(true);

    // Tick past full duration -> single-shot completes cleanly (never loops infinitely)
    tickCosmicEvents(sim, act.duration + 1, { showCountdown: true, autoEnabled: true, rng });
    expect(sim.active).toBeNull();
    expect(sim.countdown).toBeGreaterThanOrEqual(MIN_EVENT_INTERVAL_SEC);
    expect(sim.countdown).toBeLessThanOrEqual(MAX_EVENT_INTERVAL_SEC);

    // Start again and stop immediately via stop button
    startCosmicEvent(sim, 'blackhole-birth', { observe: true, rng });
    expect(sim.active?.def.id).toBe('blackhole-birth');
    expect(stopCosmicEvent(sim, { rng })).toBe(true);
    expect(sim.active).toBeNull();

    // When autoEnabled is false, ticking down never triggers a new event
    sim.countdown = 1;
    tickCosmicEvents(sim, 10, { showCountdown: true, autoEnabled: false, rng });
    expect(sim.active).toBeNull();
    expect(sim.countdown).toBe(1);
  });

  it('spawns events at peripheral 3D deep-sky coordinates, slews in on observe, returns to Solar System after completion, and respects autoZoom off', () => {
    // 1. Peripheral coordinates never overlap the central Solar System center (0.5, 0.5)
    let seed = 42;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const seenSectors = new Set();
    let prevSector = null;
    for (let i = 0; i < 40; i++) {
      const loc = pickRandomDistantLocation(prevSector, rng);
      expect(loc.sector).not.toBe(prevSector);
      seenSectors.add(loc.sector);
      const radialDist = Math.hypot(loc.x - 0.5, loc.y - 0.5);
      expect(radialDist).toBeGreaterThanOrEqual(0.28);
      expect(loc.distantScale).toBeGreaterThanOrEqual(EVENT_DISTANT_MIN_SCALE);
      expect(loc.distantScale).toBeLessThanOrEqual(EVENT_DISTANT_MAX_SCALE);
      expect(loc.distanceLy).toBeGreaterThanOrEqual(160);
      prevSector = loc.sector;
    }
    expect(seenSectors.size).toBeGreaterThanOrEqual(6);
    expect(formatEventDistance(420, false)).toBe('420 光年');
    expect(formatEventDistance(2400, true)).toBe('2.4k ly');

    // 2. When autoZoom is OFF, scheduled trigger unfolds in place at distant scale (no camera hijack)
    const simOff = createCosmicEventState({ autoEnabled: true, autoZoom: false, rng });
    simOff.countdown = 0.5;
    tickCosmicEvents(simOff, 1.0, { showCountdown: true, autoEnabled: true, autoZoom: false, rng });
    expect(simOff.active).not.toBeNull();
    expect(simOff.active.observing).toBe(false);
    expect(simOff.focusProgress).toBe(0);
    const distantPos = getEventScreenPosition(simOff, 1440, 900, 0);
    expect(distantPos.isDistant).toBe(true);
    expect(distantPos.scale).toBeCloseTo(simOff.active.location.distantScale, 3);
    expect(getSolarTelescopeTransform(simOff, 1440, 900).active).toBe(false);

    // Clicking the distant beacon focuses in -> camera slews to center and Solar System recedes
    focusActiveCosmicEvent(simOff);
    expect(simOff.active.observing).toBe(true);
    // Slower distance-correlated S-curve flight takes ~2.0-3.4s to arrive smoothly
    for (let f = 0; f < 80; f++) {
      tickCosmicEvents(simOff, 0.05, { showCountdown: true, autoEnabled: true, autoZoom: false, rng });
    }
    expect(simOff.focusProgress).toBeGreaterThan(0.92);
    const focusedPos = getEventScreenPosition(simOff, 1440, 900, 0);
    expect(focusedPos.isDistant).toBe(false);
    expect(Math.abs(focusedPos.x - 720)).toBeLessThan(20);
    expect(Math.abs(focusedPos.y - 450)).toBeLessThan(20);
    expect(focusedPos.scale).toBeGreaterThan(1.2);
    // Shared canvas: Solar System smoothly pans aside instead of cutting to black
    const zoomedSolar = getSolarTelescopeTransform(simOff, 1440, 900);
    expect(zoomedSolar.active).toBe(true);
    expect(Math.hypot(zoomedSolar.offsetX, zoomedSolar.offsetY)).toBeGreaterThan(300);
    expect(zoomedSolar.alphaMul).toBeGreaterThan(0.5);

    // Unfocusing keeps the distant event playing while camera glides smoothly back to Solar System
    expect(unfocusCosmicEvent(simOff)).toBe(true);
    expect(simOff.active).not.toBeNull();
    expect(simOff.active.observing).toBe(false);
    for (let f = 0; f < 80; f++) {
      tickCosmicEvents(simOff, 0.05, { showCountdown: true, autoEnabled: true, autoZoom: false, rng });
    }
    expect(simOff.focusProgress).toBeLessThan(0.05);
    expect(Math.abs(simOff.camYawOffset)).toBeLessThan(0.05);

    // 3. When autoZoom is ON, scheduled trigger slews in automatically and returns automatically on finish
    const simOn = createCosmicEventState({ autoEnabled: true, autoZoom: true, rng });
    simOn.countdown = 0.5;
    tickCosmicEvents(simOn, 1.0, { showCountdown: true, autoEnabled: true, autoZoom: true, canAutoZoom: true, rng });
    expect(simOn.active?.observing).toBe(true);
    for (let f = 0; f < 75; f++) {
      tickCosmicEvents(simOn, 0.05, { showCountdown: true, autoEnabled: true, autoZoom: true, rng });
    }
    expect(simOn.focusProgress).toBeGreaterThan(0.85);
    // Advance past end of event -> active clears and camera smoothly returns to Solar System
    tickCosmicEvents(simOn, simOn.active.duration + 1, { showCountdown: true, autoEnabled: false, autoZoom: true, rng });
    expect(simOn.active).toBeNull();
    for (let f = 0; f < 80; f++) {
      tickCosmicEvents(simOn, 0.05, { showCountdown: true, autoEnabled: false, autoZoom: true, rng });
    }
    expect(simOn.focusProgress).toBe(0);
    expect(getSolarTelescopeTransform(simOn, 1440, 900).active).toBe(false);

    // 4. When user has drawer/quick composer open (canAutoZoom=false), even with autoZoom ON do not hijack camera
    const simBusy = createCosmicEventState({ autoEnabled: true, autoZoom: true, rng });
    simBusy.countdown = 0.5;
    tickCosmicEvents(simBusy, 1.0, { showCountdown: true, autoEnabled: true, autoZoom: true, canAutoZoom: false, rng });
    expect(simBusy.active).not.toBeNull();
    expect(simBusy.active.observing).toBe(false);

    // 5. Portal avoidance keeps distant event clear of corner portals; shockwave ring is suppressed in ambient view and active only when observing
    const simPortal = createCosmicEventState({ autoEnabled: true, autoZoom: false, rng });
    startCosmicEvent(simPortal, 'supernova', { observe: false, rng });
    simPortal.active.location = { sector: 'nw', x: 0.14, y: 0.16, depth: 0.5, distantScale: 0.32, yaw: 0.34, pitch: -0.22, distanceLy: 1200 };
    simPortal.active.elapsed = simPortal.active.duration * 0.45;
    const portalPt = { x: 0.14 * 1440, y: 0.16 * 900 };
    const nudged = getEventScreenPosition(simPortal, 1440, 900, 0, [portalPt]);
    expect(Math.hypot(nudged.restX - portalPt.x, nudged.restY - portalPt.y)).toBeGreaterThanOrEqual(115);

    const ambientShock = getEventShockWave(simPortal, 1440, 900, 0, [portalPt], 1.0);
    expect(ambientShock).toEqual([0, 0, 0, 0]);
    simPortal.active.observing = true;
    simPortal.focusProgress = 0.85;
    const obsShock = getEventShockWave(simPortal, 1440, 900, 0, [portalPt], 1.0);
    const hiddenShock = getEventShockWave(simPortal, 1440, 900, 0, [portalPt], 0.0);
    expect(obsShock[3]).toBeGreaterThan(0);
    expect(hiddenShock).toEqual([0, 0, 0, 0]);

    // 6. Strict inverse-distance scaling (apparentRadius ∝ 1 / distance) & timeline scrubbing
    const simInv = createCosmicEventState({ autoEnabled: true, autoZoom: false, rng });
    startCosmicEvent(simInv, 'blackhole-birth', { observe: false, rng });
    simInv.active.elapsed = simInv.active.duration * 0.5;
    simInv.active.location = { sector: 'ne', x: 0.82, y: 0.24, depth: 0.2, distantScale: 0.40, yaw: -0.4, pitch: -0.2, distanceLy: 1260 };
    const nearFrame = computeEventFrame(simInv, 1440, 900, 0, null, 1.0);
    simInv.active.location = { sector: 'ne', x: 0.82, y: 0.24, depth: 0.8, distantScale: 0.20, yaw: -0.4, pitch: -0.2, distanceLy: 2520 };
    const farFrame = computeEventFrame(simInv, 1440, 900, 0, null, 1.0);
    expect(farFrame.effDist / nearFrame.effDist).toBeCloseTo(2.0, 4);
    expect(farFrame.eventRadiusPx / nearFrame.eventRadiusPx).toBeCloseTo(0.5, 4);
    expect(farFrame.layer).toBe('deep');

    // Telescoping in at 2x zoom doubles apparent radius and engages gravitational lensing
    simInv.focusProgress = 1.0;
    simInv.fovZoom = 1.0;
    const obs1x = computeEventFrame(simInv, 1440, 900, 0, null, 1.0);
    simInv.fovZoom = 2.0;
    const obs2x = computeEventFrame(simInv, 1440, 900, 0, null, 1.0);
    expect(obs2x.eventRadiusPx / obs1x.eventRadiusPx).toBeCloseTo(2.0, 4);
    expect(obs2x.layer).toBe('local');
    const lens = getEventLens(obs2x, 1440, 900);
    expect(lens[3]).toBeGreaterThan(0.5);
    const ambient = getEventAmbient(obs2x);
    expect(ambient[3]).toBeGreaterThan(0.1);
    expect(formatEventPhysicalDistance(simInv.active.def, 1.0, true)).toMatch(/ly$/);

    scrubCosmicEvent(simInv, 0.75);
    expect(simInv.active.elapsed / simInv.active.duration).toBeCloseTo(0.75, 3);
  });
});

describe('Cosmos Real Agent & Session Projection', () => {
  let now;
  beforeEach(() => { now = Date.now(); });

  it('projects waiting AskUser, running, idle and offline states with clean markdown-free snippets', () => {
    const chatStore = {
      agents: [
        { id: 'mac', name: 'MacBook-Pro', online: true, workDir: '/Users/dev/yeaft', capabilities: ['session_auto_route'] },
        { id: 'ci', name: 'Runner', online: false, workDir: '/opt/ci', capabilities: [] },
      ],
      sessionCatalog: [
        {
          catalogKey: 'yeaft:mac:s-ask',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-ask' },
          title: 'Release Guard',
          workDir: '/Users/dev/yeaft',
          metadataUpdatedAt: new Date(now - 30000).toISOString(),
        },
        {
          catalogKey: 'yeaft:mac:s-run',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-run' },
          title: 'Shader Tuning',
          workDir: '/Users/dev/yeaft',
          metadataUpdatedAt: new Date(now - 10000).toISOString(),
        },
      ],
      yeaftConversationIdsByAgent: { mac: 'yeaft_conv_mac' },
      messagesMap: {
        yeaft_conv_mac: [
          {
            type: 'assistant',
            sessionId: 's-run',
            content: 'Adjusted **procedural Earth** shader & `saturn_ring` shadow.',
            timestamp: now - 5000,
          },
          {
            type: 'tool-use',
            sessionId: 's-ask',
            toolName: 'AskUser',
            askAnswered: false,
            toolInput: { questions: [{ question: 'Deploy `v1.0.788` now?' }] },
          },
        ],
      },
      isYeaftSessionProcessing: (sid) => sid === 's-run',
      isYeaftSessionUnread: () => false,
    };

    const projected = projectAgentsForCosmos({ chatStore, sessionsStore: { sessionList: [] }, nowMs: now, isEn: true });
    expect(projected.mac.status).toBe('waiting');
    expect(projected.mac.liveSessions).toHaveLength(2);
    expect(projected.mac.sessions[0].id).toBe('s-ask');
    expect(projected.mac.sessions[0].status).toBe('waiting');
    expect(projected.mac.sessions[0].summary).toContain('Deploy v1.0.788 now?');
    expect(projected.mac.sessions[1].id).toBe('s-run');
    expect(projected.mac.sessions[1].summary).toContain('Adjusted procedural Earth shader');
    expect(projected.ci.status).toBe('offline');
  });
});

describe('Cosmos Component & WebGL Review Regressions', () => {
  let wrapper = null;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.useRealTimers();
  });

  it('scopes the pushed Quick Composer catalog per Agent without fetching settings, and fences in-flight routing', async () => {
    vi.stubGlobal('Vue', Vue);
    const sendWsMessage = vi.fn(() => true);
    let resolveRoute;
    const sendYeaftAutoRouteMessageMock = vi.fn(() => new Promise((resolve) => { resolveRoute = resolve; }));

    const store = Vue.reactive({
      currentAgent: 'ag-mac',
      yeaftModel: 'copilot/mac-only-model',
      yeaftModelEffort: 'high',
      yeaftAvailableModels: [{ id: 'copilot/mac-only-model', label: 'mac-only', provider: 'copilot', effortOptions: ['high'] }],
      yeaftStatusByAgent: {},
      llmConfig: { 'ag-cloud': { agentConfig: { availableModels: [{ id: 'stale-from-settings' }] } } },
      sendWsMessage,
      sendYeaftAutoRouteMessage: sendYeaftAutoRouteMessageMock,
    });
    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => store,
      useSessionsStore: () => ({}),
      useVpStore: () => ({}),
    });

    const { default: CosmosQuickComposer } = await import('../../web/components/cosmos/CosmosQuickComposer.js');

    const cloudAgent = { id: 'ag-cloud', name: 'Cloud-Linux', online: true, liveSessions: [], sessions: [] };
    const macAgent = { id: 'ag-mac', name: 'MacBook-Pro', online: true, liveSessions: [], sessions: [] };

    wrapper = mount(CosmosQuickComposer, {
      props: { agent: cloudAgent, planetId: 'saturn' },
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: { ChatInput: true },
      },
    });

    expect(sendWsMessage).not.toHaveBeenCalled();
    expect(wrapper.vm.selectedModel).toBe('');
    expect(wrapper.vm.modelRows).toEqual([]);

    store.yeaftStatusByAgent['ag-cloud'] = {
      model: 'sandbox/cloud', availableModels: [{ id: 'cloud', provider: 'sandbox', label: 'Cloud' }],
    };
    await Vue.nextTick();
    expect(wrapper.vm.selectedModel).toBe('sandbox/cloud');
    expect(wrapper.vm.modelRows.map(row => row.modelRef)).toEqual(['sandbox/cloud']);
    store.yeaftStatusByAgent['ag-cloud'] = { model: null, availableModels: [] };
    await Vue.nextTick();
    expect(wrapper.vm.modelRows).toEqual([]);
    expect(sendWsMessage).not.toHaveBeenCalled();

    // Start auto-route send on ag-cloud -> quickSend must be null (no cross-agent model override)
    const sendPromise = wrapper.vm.handleQuickSend('Deploy worker');
    expect(sendYeaftAutoRouteMessageMock).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'ag-cloud',
      quickSend: null,
      cosmosDelivery: true,
    }));
    expect(wrapper.vm.routing).toBe(true);

    // Switch planet to ag-mac while ag-cloud's auto-route is still in flight
    await wrapper.setProps({ agent: macAgent, planetId: 'earth' });
    await flushPromises();
    expect(wrapper.vm.routing).toBe(false);
    expect(wrapper.vm.statusBanner).toBeNull();
    expect(wrapper.vm.selectedModel).toBe('copilot/mac-only-model');

    // Now resolve the stale ag-cloud route: must NOT overwrite ag-mac's statusBanner
    // and MUST emit 'routed' with the original captured ag-cloud / saturn identity.
    resolveRoute({ ok: true, sessionId: 'sess-cloud-1', decision: 'created', title: 'Worker Deploy' });
    await sendPromise;
    await flushPromises();

    expect(wrapper.vm.statusBanner).toBeNull();
    const routed = wrapper.emitted('routed');
    expect(routed).toHaveLength(1);
    expect(routed[0][0]).toMatchObject({ agentId: 'ag-cloud', planetId: 'saturn' });

    const supplement = wrapper.vm.handleQuickSend('Also check mobile');
    expect(sendYeaftAutoRouteMessageMock).toHaveBeenLastCalledWith(expect.objectContaining({
      agentId: 'ag-mac', quickSend: null,
    }));
    resolveRoute({ ok: true, sessionId: 'sess-mac-1', decision: 'matched', delivery: 'appended' });
    expect(await supplement).toBe(true);
    expect(wrapper.vm.statusBanner.text).toBe('cosmos.quick.routedAppended');

    wrapper.vm.selectModel('copilot/mac-only-model', 'high');
    const explicit = wrapper.vm.handleQuickSend('Run it with this model');
    expect(sendYeaftAutoRouteMessageMock).toHaveBeenLastCalledWith(expect.objectContaining({
      quickSend: { model: 'copilot/mac-only-model', effort: null },
    }));
    resolveRoute({ ok: false, code: 'invalid_quick_send', error: 'Invalid model' });
    expect(await explicit).toBe(false);
    expect(wrapper.vm.statusBanner.error).toBe(true);
    expect(wrapper.emitted('routed')).toHaveLength(2);
  });

  it('wires CosmosConversationDrawer search/outline to real store APIs and enforces agent-scoped session lookup', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Vue', Vue);

    const outlineState = Vue.reactive({ results: [{ messageId: 'm-1', preview: 'hello' }], loading: false, hasMore: false, error: null });
    const searchYeaftHistory = vi.fn(() => true);
    const loadYeaftHistoryWindow = vi.fn();
    const revealLease = { token: 'lease-1' };
    const beginYeaftHistoryReveal = vi.fn(() => revealLease);
    const revealYeaftHistoryResult = vi.fn().mockResolvedValue({ messageId: 'm-1', found: true });
    const finishYeaftHistoryReveal = vi.fn();
    const sendYeaftSessionMessage = vi.fn(() => true);

    const store = Vue.reactive({
      currentView: 'yeaft',
      currentAgent: 'ag-earth',
      yeaftActiveSessionFilter: 'sess-shared',
      yeaftAvailableModels: [],
      yeaftModel: '',
      yeaftModelEffort: '',
      yeaftHistorySearchState: { query: '', senderKey: 'user', loading: false, results: [], hasMore: false },
      workbenchExpanded: false,
      getYeaftHistoryOutlineState: vi.fn(() => outlineState),
      searchYeaftHistory,
      loadYeaftHistoryWindow,
      beginYeaftHistoryReveal,
      revealYeaftHistoryResult,
      finishYeaftHistoryReveal,
      sendYeaftSessionMessage,
      hasCapability: (cap) => cap === 'session_history_window_prefetch',
    });

    const sessionById = vi.fn((sid, agentId) => (
      sid === 'sess-shared' && agentId === 'ag-earth'
        ? { id: 'sess-shared', name: 'Earth Session', agentId: 'ag-earth', roster: [{ id: 'vp-1' }] }
        : null
    ));

    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => store,
      useSessionsStore: () => ({ activeSessionId: 'sess-shared', sessionById }),
      useVpStore: () => ({}),
    });

    const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');

    const revealMessage = vi.fn(() => true);
    wrapper = mount(CosmosConversationDrawer, {
      props: {
        agent: { id: 'ag-earth', name: 'Earth', online: true, sessions: [] },
        planetId: 'earth',
        allAgents: [],
      },
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          MessageList: { template: '<div />', methods: { revealMessage } },
          ChatInput: true,
          SessionSceneSelect: true,
          WorkbenchPanel: true,
          YeaftConversationOutline: { template: '<div />', methods: { focus() {}, restoreOlderScroll() {} } },
        },
      },
    });

    // Strict (agentId, sessionId) scoping: every sessionById call must pass 'ag-earth'
    expect(wrapper.vm.activeGroup?.id).toBe('sess-shared');
    expect(sessionById.mock.calls.every(([, ag]) => ag === 'ag-earth')).toBe(true);
    expect(wrapper.vm.historyOutlineState.results).toHaveLength(1);
    expect(wrapper.vm.sendYeaftMessage('fixture')).toBe(true);
    expect(sendYeaftSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
      groupId: 'sess-shared', text: 'fixture', cosmosDelivery: true,
    }));

    // Toggle search opens outline via store.searchYeaftHistory('', { senderKey: 'user' })
    wrapper.vm.toggleSearch();
    expect(wrapper.vm.searchOpen).toBe(true);
    expect(searchYeaftHistory).toHaveBeenCalledWith('', { senderKey: 'user' });

    // Debounced query search
    wrapper.vm.onSearchQuery('shader');
    vi.advanceTimersByTime(230);
    expect(searchYeaftHistory).toHaveBeenCalledWith('shader', { senderKey: 'user' });

    // Preview & select use real prefetch + revealOutlineResult single-object API
    const item = { messageId: 'm-1', seq: 1 };
    wrapper.vm.onSearchPreview(item);
    expect(loadYeaftHistoryWindow).toHaveBeenCalledWith(item);

    await wrapper.vm.onSearchSelect(item);
    expect(beginYeaftHistoryReveal).toHaveBeenCalledWith(item);
    expect(revealYeaftHistoryResult).toHaveBeenCalledWith(item, revealLease);
    expect(revealMessage).toHaveBeenCalled();
    expect(finishYeaftHistoryReveal).toHaveBeenCalledWith(revealLease);
  });

  it('bakes WebGL 1 POT-safe procedural textures and handles webglcontextlost / webglcontextrestored cleanly', () => {
    const texCalls = [];
    const wrapCalls = [];
    let currentTex = null;
    let lost = false;
    let drawArraysCount = 0;
    const uploadedImages = [];

    const fakeGl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
      ARRAY_BUFFER: 5, STATIC_DRAW: 6, DYNAMIC_DRAW: 7, FLOAT: 8, TRIANGLES: 9, POINTS: 10,
      TEXTURE_2D: 11, TEXTURE0: 12, RGBA: 13, UNSIGNED_BYTE: 14, LINEAR: 15,
      TEXTURE_MIN_FILTER: 16, TEXTURE_MAG_FILTER: 17, TEXTURE_WRAP_S: 18, TEXTURE_WRAP_T: 19,
      REPEAT: 20, CLAMP_TO_EDGE: 21, FRAMEBUFFER: 22, COLOR_ATTACHMENT0: 23,
      BLEND: 24, ONE: 25, ONE_MINUS_SRC_ALPHA: 26, RENDERER: 27, UNPACK_FLIP_Y_WEBGL: 28,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => '',
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      getProgramInfoLog: () => '',
      deleteProgram: () => {},
      getAttribLocation: () => 0,
      getUniformLocation: () => ({}),
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: () => {},
      deleteBuffer: () => {},
      createFramebuffer: () => ({}),
      bindFramebuffer: () => {},
      framebufferTexture2D: () => {},
      deleteFramebuffer: () => {},
      createTexture: () => { currentTex = { w: 0, h: 0 }; texCalls.push(currentTex); return currentTex; },
      bindTexture: (_t, tex) => { currentTex = tex; },
      deleteTexture: () => {},
      pixelStorei: () => {},
      texImage2D: (...args) => {
        if (args.length === 6 && args[5] && typeof args[5] === 'object') {
          uploadedImages.push(args[5]);
        } else if (typeof args[3] === 'number' && typeof args[4] === 'number' && currentTex) {
          currentTex.w = args[3];
          currentTex.h = args[4];
        }
      },
      texParameteri: (_t, pname, param) => {
        if ((pname === 18 || pname === 19) && currentTex) {
          wrapCalls.push({ w: currentTex.w, h: currentTex.h, param });
        }
      },
      useProgram: () => {},
      enable: () => {},
      disable: () => {},
      blendFunc: () => {},
      enableVertexAttribArray: () => {},
      disableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      viewport: () => {},
      activeTexture: () => {},
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      uniform3f: () => {},
      uniform4f: () => {},
      drawArrays: () => { drawArraysCount += 1; },
      getParameter: () => 'Mock GPU',
      getExtension: () => null,
      isContextLost: () => lost,
    };

    const baked = bakeProceduralWebGLTextures(fakeGl, {}, 1.0);
    expect(Object.keys(baked)).toHaveLength(15);
    const isPot = (n) => n > 0 && (n & (n - 1)) === 0;
    for (const c of wrapCalls) {
      if (c.param === fakeGl.REPEAT) {
        expect(isPot(c.w) && isPot(c.h)).toBe(true);
      }
    }

    const listeners = {};
    const glCanvas = {
      width: 0, height: 0, clientWidth: 640, clientHeight: 360,
      getContext: (kind) => (kind === 'webgl' ? fakeGl : null),
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      removeEventListener: (ev, fn) => { if (listeners[ev] === fn) delete listeners[ev]; },
    };
    const hudCanvas = {
      width: 0, height: 0,
      getContext: () => ({ setTransform: () => {}, clearRect: () => {} }),
    };

    // Seed cached real earth_day & milky images so we can verify restore re-uploads them
    __resetCosmosTextureCacheForTests();
    const seededImgs = [];
    class SeedImage {
      constructor() { this.naturalWidth = 1024; this.naturalHeight = 512; seededImgs.push(this); }
      set src(v) { this._src = v; }
      get src() { return this._src; }
    }
    const unsubSeed = requestCosmosTextureGroup('solar', null, { ImageCtor: SeedImage });
    for (const im of seededImgs) {
      if (im.src.endsWith('earth_day.webp') || im.src.endsWith('eso_milky_way.webp')) im.onload();
    }
    unsubSeed();

    const drawsBeforeEngine = drawArraysCount;
    const engine = createCosmosEngine(glCanvas, hudCanvas);
    expect(engine.isWebGL).toBe(true);
    // Boot must NOT run 15-FBO procedural texture bake or pre-compile cosmic event shaders
    expect(drawArraysCount).toBe(drawsBeforeEngine);
    expect(engine.getCompiledEventShaderCount()).toBe(0);
    expect(engine.areRealTexturesReady()).toBe(true);
    expect(uploadedImages.length).toBeGreaterThanOrEqual(2);
    expect(typeof listeners.webglcontextlost).toBe('function');
    expect(typeof listeners.webglcontextrestored).toBe('function');

    // Simulate GPU context loss: preventDefault() must be called, real-ready flag cleared, GL draws skipped
    const lostEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    lost = true;
    listeners.webglcontextlost(lostEvent);
    expect(lostEvent.defaultPrevented).toBe(true);
    expect(engine.areRealTexturesReady()).toBe(false);

    const drawsBeforeLost = drawArraysCount;
    const uploadsBeforeRestore = uploadedImages.length;
    const hudDraw = vi.fn();
    engine.renderFrame({ hudDraw });
    expect(drawArraysCount).toBe(drawsBeforeLost);
    expect(hudDraw).toHaveBeenCalledTimes(1);

    // Simulate GPU context restored: cached real NASA/ESO textures re-upload immediately, and GL resumes cleanly
    lost = false;
    listeners.webglcontextrestored();
    expect(uploadedImages.length).toBeGreaterThanOrEqual(uploadsBeforeRestore + 2);
    expect(engine.areRealTexturesReady()).toBe(true);

    // Render one frame with an active deep-space event -> resumes GL draws & lazily compiles ONLY that 1 event shader
    const hudAfterRestore = vi.fn();
    engine.renderFrame({
      time: 1, realTime: 1, scaleLog: 13,
      parallax: { x: 0, y: 0 }, camRot: { x: 0, y: 0 }, warp: 0, fovZoom: 1,
      shockWave: [0, 0, 0, 0], eventLens: [0, 0, 0, 0], eventAmbient: [0, 0, 0, 0],
      skyBright: 1, starDensity: 1,
      bhParams: { x: 0, y: 0, radius: 0.017, strength: 0.9 },
      galParams: { x: 0.4, y: -0.35, radius: 0.09, alpha: 0.7, tilt: 0.5 },
      webParams: { x: -0.4, y: -0.35, radius: 0.08, alpha: 0.5 },
      particleData: null, particleCount: 0,
      eventDraw: {
        id: 'supernova', eventType: 0, layer: 'deep',
        x: 500, y: 120, eventRadiusPx: 64, quadRadiusPx: 156, sunRadiusPx: 22,
        progress: 0.45, elapsed: 9.0, alpha: 0.9, obsBlend: 0, distNorm: 4.5, angle: 0.2, seed: 0.4,
      },
      eventParticleData: null, eventParticleCount: 0,
      solarBodies: [], solarAlpha: 1,
      hudDraw: hudAfterRestore,
    });
    expect(drawArraysCount).toBeGreaterThan(drawsBeforeLost);
    expect(engine.getCompiledEventShaderCount()).toBe(1);
    expect(hudAfterRestore).toHaveBeenCalledWith(expect.anything(), expect.any(Number), expect.any(Number), { eventRenderedInGL: true });

    engine.destroy();
    __resetCosmosTextureCacheForTests();
    expect(listeners.webglcontextlost).toBeUndefined();
    expect(listeners.webglcontextrestored).toBeUndefined();
  });

  it('aborts transient drags cleanly on pointercancel without opening Quick Composer or closing an open drawer', async () => {
    vi.stubGlobal('Vue', Vue);
    const store = Vue.reactive({
      agents: [{ id: 'ag-earth', name: 'MacBook', online: true, capabilities: ['session_auto_route'] }],
      sessionCatalog: [],
      yeaftConversationIdsByAgent: {},
      messagesMap: {},
      workbenchExpanded: false,
      isYeaftSessionProcessing: () => false,
      isYeaftSessionUnread: () => false,
      setUiMode: vi.fn(),
    });
    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => store,
      useSessionsStore: () => ({ sessionList: [] }),
      useVpStore: () => ({}),
    });

    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    wrapper = mount(CosmosPage, {
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          CosmosQuickComposer: true,
          CosmosConversationDrawer: true,
          CosmosConstantsPopover: true,
          CosmosEventsOverlay: true,
          SettingsPanel: true,
          AgentSettingsPanel: true,
          SessionSettingsModal: true,
        },
      },
    });

    // Deep-sky portals (Galaxy, Cosmic Web) must render pure visual hit targets with zero visible text overlay (Black Hole Horizon is entered via Sun zoom only)
    const portalButtons = wrapper.findAll('.cosmos-sky-anomaly');
    expect(portalButtons).toHaveLength(2);
    expect(wrapper.findAll('.cosmos-sky-anomaly-label')).toHaveLength(0);
    for (const btn of portalButtons) {
      expect(btn.text().trim()).toBe('');
      expect(btn.attributes('aria-label')).toBeTruthy();
    }

    // Touch down on planet then cancel -> must NOT open Quick Auto-Route Composer
    wrapper.vm.onPlanetPointerDown('earth', { pointerType: 'touch', pointerId: 1, button: 0, clientX: 100, clientY: 200 });
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch', pointerId: 1 }));
    await flushPromises();
    expect(wrapper.vm.quickAgentId).toBeNull();
    expect(wrapper.vm.dragActive).toBe(false);

    // Touch down on canvas while drawer is open: unrelated pointercancel must leave active orbit intact
    wrapper.vm.drawerOpen = true;
    wrapper.vm.drawerAgentId = 'ag-earth';
    wrapper.vm.onCanvasPointerDown({ pointerType: 'mouse', pointerId: 2, button: 0, clientX: 50, clientY: 50 });
    expect(wrapper.vm.camOrbiting).toBe(true);
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch', pointerId: 99 }));
    await flushPromises();
    expect(wrapper.vm.camOrbiting).toBe(true);
    expect(wrapper.vm.drawerOpen).toBe(true);

    // Matching pointercancel aborts camOrbiting cleanly without dismissing the drawer
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'mouse', pointerId: 2 }));
    await flushPromises();
    expect(wrapper.vm.camOrbiting).toBe(false);
    expect(wrapper.vm.drawerOpen).toBe(true);

    // Unrelated pointercancel during active planet drag must leave planet drag intact so matching pointerup still commits
    wrapper.vm.drawerOpen = false;
    wrapper.vm.onPlanetPointerDown('earth', { pointerType: 'mouse', pointerId: 3, button: 0, clientX: 120, clientY: 220 });
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch', pointerId: 100 }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 3 }));
    await flushPromises();
    expect(wrapper.vm.quickAgentId).toBe('ag-earth');

    // Missing HUD 2D context after acquiring WebGL must release the unused WebGL context before 2D fallback
    const loseContext = vi.fn();
    const glNoHud = {
      getParameter: () => 'Mock GPU',
      getExtension: (name) => (name === 'WEBGL_lose_context' ? { loseContext } : null),
    };
    const fallbackNoHud = createCosmosEngine(
      { width: 0, height: 0, clientWidth: 640, clientHeight: 360, getContext: (k) => (k === 'webgl' ? glNoHud : null) },
      { width: 0, height: 0, getContext: () => null },
      { renderQuality: 'high' },
    );
    expect(fallbackNoHud.mode).toBe('2d');
    expect(loseContext).toHaveBeenCalledTimes(1);
    fallbackNoHud.destroy();

    // Solar gesture mapping: left-drag orbits camera (does NOT pan), Shift+left-drag and right-drag pan canvas (including when started on a planet)
    wrapper.vm.quickAgentId = null;
    wrapper.vm.unfocusPlanet();
    wrapper.vm.resetCanvasPan({ withView: true, silent: true });
    await flushPromises();
    expect(wrapper.vm.canvasPanned).toBe(false);

    // 1) Plain left-drag -> orbits camera, does NOT pan canvas
    wrapper.vm.onCanvasPointerDown({ pointerType: 'mouse', pointerId: 11, button: 0, shiftKey: false, clientX: 200, clientY: 200 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 11, clientX: 380, clientY: 320 }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 11, clientX: 380, clientY: 320 }));
    await flushPromises();
    expect(wrapper.vm.canvasPanned).toBe(false);

    // 2) Shift + left-drag -> pans celestial canvas
    wrapper.vm.onCanvasPointerDown({ pointerType: 'mouse', pointerId: 12, button: 0, shiftKey: true, clientX: 200, clientY: 200 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 12, clientX: 360, clientY: 300 }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 12, clientX: 360, clientY: 300 }));
    await flushPromises();
    expect(wrapper.vm.canvasPanned).toBe(true);

    // 3) Reset, then right-drag -> pans celestial canvas
    wrapper.vm.resetCanvasPan({ withView: true, silent: true });
    await flushPromises();
    expect(wrapper.vm.canvasPanned).toBe(false);
    wrapper.vm.onCanvasPointerDown({ pointerType: 'mouse', pointerId: 13, button: 2, shiftKey: false, clientX: 200, clientY: 200 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 13, clientX: 360, clientY: 300 }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 13, clientX: 360, clientY: 300 }));
    await flushPromises();
    expect(wrapper.vm.canvasPanned).toBe(true);

    // 4) Reset, then Shift + left-drag started directly on a planet -> delegates to canvas pan instead of planet drag
    wrapper.vm.resetCanvasPan({ withView: true, silent: true });
    await flushPromises();
    wrapper.vm.onPlanetPointerDown('earth', { pointerType: 'mouse', pointerId: 14, button: 0, shiftKey: true, clientX: 200, clientY: 200 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 14, clientX: 360, clientY: 300 }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse', pointerId: 14, clientX: 360, clientY: 300 }));
    await flushPromises();
    expect(wrapper.vm.dragActive).toBe(false);
    expect(wrapper.vm.quickAgentId).toBeNull();
    expect(wrapper.vm.canvasPanned).toBe(true);
  });

  it('copies every web source directory in Dockerfile Stage 1 and ships all 18 Cosmos WebP assets', () => {
    const repoRoot = resolve(process.cwd());
    const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf-8');
    const webDir = join(repoRoot, 'web');
    const ignored = new Set(['node_modules', 'dist', 'vendor']);
    const sourceDirs = readdirSync(webDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !ignored.has(d.name))
      .map((d) => d.name);

    expect(sourceDirs).toContain('cosmos');
    expect(sourceDirs).toContain('assets');
    for (const dir of sourceDirs) {
      const pattern = new RegExp(`COPY\\s+web/${dir}\\s+\\./${dir}/`);
      expect(dockerfile, `Dockerfile Stage 1 must COPY web/${dir}`).toMatch(pattern);
    }

    expect(COSMOS_TEXTURE_MANIFEST).toHaveLength(18);
    for (const spec of COSMOS_TEXTURE_MANIFEST) {
      const fullPath = join(webDir, 'assets', 'cosmos', spec.file);
      expect(existsSync(fullPath), `Missing cosmos texture: ${spec.file}`).toBe(true);
      expect(statSync(fullPath).size).toBeGreaterThan(500);
    }
  });

  it('loads Solar textures eagerly, defers Galaxy/Web textures lazily, and uploads safely on WebGL 1', () => {
    __resetCosmosTextureCacheForTests();
    const created = [];
    class FakeImage {
      constructor() {
        this.naturalWidth = 1024;
        this.naturalHeight = 512;
        this._src = '';
        created.push(this);
      }
      set src(v) { this._src = v; }
      get src() { return this._src; }
    }

    const ready = [];
    const unsub = requestCosmosTextureGroup('solar', (k) => ready.push(k), { ImageCtor: FakeImage });
    expect(created).toHaveLength(15);
    expect(created.some((im) => im.src.includes('galaxy_m51.webp'))).toBe(false);
    expect(created.some((im) => im.src.includes('cosmic_web_field.webp'))).toBe(false);

    // Trigger load for earth_day and verify cache reuse + error tolerance on another image
    const earthImg = created.find((im) => im.src.endsWith('earth_day.webp'));
    earthImg.onload();
    expect(ready).toContain('earth_day');
    expect(getLoadedCosmosImage('earth_day')).toBe(earthImg);

    const marsImg = created.find((im) => im.src.endsWith('mars.webp'));
    marsImg.onerror();
    expect(getLoadedCosmosImage('mars')).toBeNull();

    // WebGL 1 NPOT image must clamp instead of using REPEAT
    const params = [];
    const mockGl1 = {
      TEXTURE_2D: 1, RGBA: 2, UNSIGNED_BYTE: 3, LINEAR: 4, LINEAR_MIPMAP_LINEAR: 5,
      TEXTURE_MIN_FILTER: 6, TEXTURE_MAG_FILTER: 7, TEXTURE_WRAP_S: 8, TEXTURE_WRAP_T: 9,
      REPEAT: 10, CLAMP_TO_EDGE: 11, UNPACK_FLIP_Y_WEBGL: 12,
      bindTexture: () => {},
      pixelStorei: () => {},
      texImage2D: () => {},
      generateMipmap: vi.fn(),
      texParameteri: (_t, p, v) => params.push([p, v]),
    };
    uploadImageToWebGLTexture(mockGl1, {}, { naturalWidth: 1024, naturalHeight: 820 }, { wrapS: true, wrapT: true });
    expect(mockGl1.generateMipmap).not.toHaveBeenCalled();
    expect(params).toContainEqual([mockGl1.TEXTURE_WRAP_S, mockGl1.CLAMP_TO_EDGE]);
    expect(params).toContainEqual([mockGl1.TEXTURE_WRAP_T, mockGl1.CLAMP_TO_EDGE]);

    unsub();
    __resetCosmosTextureCacheForTests();
  });

  it('keeps all 8 planets inside a 390x844 portrait phone viewport and supports 2D fallback / software GL routing', () => {
    const mobile = computeSolarProjectionLayout(390, 844);
    expect(mobile.isPortrait).toBe(true);
    expect(mobile.isCompact).toBe(true);
    expect(mobile.tilt).toBeGreaterThan(0.6);

    for (const p of PLANETS) {
      for (let deg = 0; deg < 360; deg += 15) {
        const rad = (deg * Math.PI) / 180;
        const ux = Math.cos(rad) * p.orbitR;
        const uz = Math.sin(rad) * p.orbitR;
        const persp = 1.0 / (1.0 - uz * 0.26);
        const sx = mobile.cx + ux * mobile.span * persp;
        expect(sx, `${p.id} at ${deg}deg clipped portrait viewport`).toBeGreaterThanOrEqual(8);
        expect(sx, `${p.id} at ${deg}deg clipped portrait viewport`).toBeLessThanOrEqual(382);
      }
    }

    const desktop = computeSolarProjectionLayout(1440, 900);
    expect(desktop.isPortrait).toBe(false);
    expect(desktop.span).toBeGreaterThan(700);

    // 2D Eco mode renders all 4 scales cleanly without requesting WebGL
    const stubCtx2d = () => ({
      setTransform: () => {}, clearRect: () => {}, fillRect: () => {},
      save: () => {}, restore: () => {}, translate: () => {}, rotate: () => {}, scale: () => {},
      beginPath: () => {}, arc: () => {}, ellipse: () => {}, rect: () => {}, clip: () => {},
      fill: () => {}, stroke: () => {}, moveTo: () => {}, lineTo: () => {}, drawImage: () => {},
      createRadialGradient: () => ({ addColorStop: () => {} }),
      createLinearGradient: () => ({ addColorStop: () => {} }),
    });
    const getContext = vi.fn((kind) => (kind === '2d' ? stubCtx2d() : null));
    const glCanvas = { width: 0, height: 0, clientWidth: 390, clientHeight: 844, getContext };
    const hudCanvas = { width: 0, height: 0, getContext: () => stubCtx2d() };

    const eng2d = createCosmosEngine(glCanvas, hudCanvas, { renderQuality: 'lite', isMobile: true });
    expect(eng2d.mode).toBe('2d');
    expect(eng2d.isWebGL).toBe(false);
    expect(getContext).toHaveBeenCalledWith('2d');
    expect(getContext).not.toHaveBeenCalledWith('webgl2');

    // Render across Solar, Galaxy, Cosmic Web, and Event Horizon scales cleanly
    const hudDraw = vi.fn();
    eng2d.renderFrame({
      time: 1, realTime: 1, scaleLog: 13,
      parallax: { x: 0, y: 0 }, camRot: { x: 0, y: 0 }, warp: 0.2,
      skyBright: 1.05, starDensity: 1.18,
      bhParams: { x: 0, y: 0, radius: 0.16, strength: 0.9 },
      galParams: { x: 0, y: 0, radius: 0.8, alpha: 0.9, tilt: 0.54 },
      webParams: { x: 0, y: 0, radius: 1.0, alpha: 0.9 },
      solarAlpha: 1,
      solarBodies: [
        { bodyType: 0, texKey: 'sun', screenX: 195, screenY: 400, radiusPx: 24, camZ: 0, spin: 0.1, oblate: 1, lightDir: [0, 0, 1], atmo: [1, 0.7, 0.3], highlight: 0 },
        { bodyType: 6, texKey: 'saturn', screenX: 280, screenY: 460, radiusPx: 20, camZ: 0.2, spin: 0.4, oblate: 0.9, lightDir: [-0.7, 0.2, 0.6], atmo: [0.9, 0.8, 0.6], highlight: 0.5 },
      ],
      hudDraw,
    });
    expect(hudDraw).toHaveBeenCalledTimes(1);
    eng2d.destroy();

    // Persisted renderQuality clamping
    const storage = createMemoryStorage();
    saveCosmosConstants({ renderQuality: 'lite' }, storage);
    expect(loadCosmosConstants(storage).renderQuality).toBe('lite');
    saveCosmosConstants({ renderQuality: 'invalid-mode' }, storage);
    expect(loadCosmosConstants(storage).renderQuality).toBe('auto');
  });

  it('projects nested Project hierarchy, builds collapsible folder trees, and searches sessions across agents', () => {
    const now = Date.now();
    const projects = [
      {
        id: 'proj-root',
        name: 'Yeaft',
        parentId: null,
        sortOrder: 0,
        members: [{ agentId: 'mac', sessionId: 's-1' }],
      },
      {
        id: 'proj-child',
        name: 'Cosmos',
        parentId: 'proj-root',
        sortOrder: 1,
        members: [{ agentId: 'mac', sessionId: 's-2' }],
      },
      {
        id: 'proj-cloud',
        name: 'Infra',
        parentId: null,
        sortOrder: 2,
        members: [{ agentId: 'cloud', sessionId: 's-3' }],
      },
    ];
    const chatStore = {
      currentAgent: 'mac',
      agents: [
        { id: 'mac', name: 'MacBook', online: true, workDir: '/dev/yeaft', capabilities: ['session_auto_route'] },
        { id: 'cloud', name: 'CloudBox', online: true, workDir: '/srv/infra', capabilities: ['session_auto_route'] },
      ],
      sessionProjects: projects,
      sessionCatalog: [
        { catalogKey: 'yeaft:mac:s-1', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-1' }, title: 'Yeaft-Agent', metadataUpdatedAt: now - 1000 },
        { catalogKey: 'yeaft:mac:s-2', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-2' }, title: 'Shader-Lab', metadataUpdatedAt: now - 2000 },
        { catalogKey: 'yeaft:mac:s-free', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-free' }, title: 'Scratchpad', metadataUpdatedAt: now - 3000 },
        { catalogKey: 'yeaft:cloud:s-3', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'cloud', sessionId: 's-3' }, title: 'Nginx-TLS', metadataUpdatedAt: now - 4000 },
      ],
      yeaftConversationIdsByAgent: {},
      messagesMap: {},
      isYeaftSessionProcessing: (sid) => sid === 's-2',
      isYeaftSessionUnread: () => false,
    };

    const projected = projectAgentsForCosmos({ chatStore, sessionsStore: { sessionList: [] }, nowMs: now, isEn: true });
    expect(projected.mac.sessions.find((s) => s.id === 's-1')?.projectPath).toBe('Yeaft');
    expect(projected.mac.sessions.find((s) => s.id === 's-2')?.projectPath).toBe('Yeaft / Cosmos');
    expect(projected.mac.sessions.find((s) => s.id === 's-free')?.projectPath).toBe('');

    const treeExpanded = buildCosmosProjectSessionTree(projects, projected.mac.sessions);
    expect(treeExpanded.hasFolders).toBe(true);
    // Folders containing only sessions on other planets (Infra) are omitted for this planet
    expect(treeExpanded.items.map((i) => `${i.kind}:${i.kind === 'folder' ? `${i.project.name}@${i.depth}(${i.count})` : `${i.session.id}@${i.depth}`}`)).toEqual([
      'folder:Yeaft@0(2)',
      'folder:Cosmos@1(1)',
      'session:s-2@2',
      'session:s-1@1',
      'session:s-free@0',
    ]);
    expect(treeExpanded.items.at(-1)?.groupStart).toBe(true);

    const treeCollapsed = buildCosmosProjectSessionTree(projects, projected.mac.sessions, new Set(['proj-root']));
    expect(treeCollapsed.items.map((i) => i.key)).toEqual(['folder:proj-root', 'yeaft:mac:s-free']);

    // Multi-token search matches across Project path and title on a single Agent scope
    expect(filterCosmosSessions([projected.mac], 'yeaft cosmos').map((h) => h.session.id)).toEqual(['s-2']);
    expect(filterCosmosSessions([projected.mac], 'infra')).toEqual([]);
    expect(filterCosmosSessions([projected.mac], 'scratch').map((h) => h.session.id)).toEqual(['s-free']);

    // Hidden native session exclusion + restore + same-sessionId isolation across Agents:
    // When server catalog is authoritative, a hidden session kept in live sessionsStore MUST NOT be resurrected,
    // while the same session ID on another Agent stays visible, and restoring it brings it back.
    const authChatStore = {
      ...chatStore,
      sessionCatalogLoaded: true,
      sessionCatalogProtocolSupported: true,
      sessionCatalog: [
        { catalogKey: 'yeaft:mac:s-1', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-1' }, title: 'Visible-Mac', metadataUpdatedAt: now - 1000 },
        { catalogKey: 'yeaft:cloud:s-hidden', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'cloud', sessionId: 's-hidden' }, title: 'Cloud-Same-Id', metadataUpdatedAt: now - 1500 },
      ],
      hiddenSessionCatalog: [
        { catalogKey: 'yeaft:mac:s-hidden', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-hidden' }, title: 'Secret-Hidden', hidden: true },
      ],
    };
    const liveSessionsStore = {
      sessionList: [
        { id: 's-1', agentId: 'mac', name: 'Visible-Mac', updatedAt: now - 500 },
        { id: 's-hidden', agentId: 'mac', name: 'Secret-Hidden', updatedAt: now - 100 },
        { id: 's-hidden', agentId: 'cloud', name: 'Cloud-Same-Id', updatedAt: now - 1500 },
      ],
    };
    const projectedHidden = projectAgentsForCosmos({ chatStore: authChatStore, sessionsStore: liveSessionsStore, nowMs: now, isEn: true });
    expect(projectedHidden.mac.sessions.map((s) => s.id)).toEqual(['s-1']);
    expect(projectedHidden.cloud.sessions.map((s) => s.id)).toEqual(['s-hidden']);
    expect(filterCosmosSessions([projectedHidden.mac], 'secret')).toEqual([]);

    // Restore s-hidden back into visible catalog -> reappears cleanly
    const restoredChatStore = {
      ...authChatStore,
      hiddenSessionCatalog: [],
      sessionCatalog: [
        ...authChatStore.sessionCatalog,
        { catalogKey: 'yeaft:mac:s-hidden', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-hidden' }, title: 'Secret-Hidden', hidden: false },
      ],
    };
    const projectedRestored = projectAgentsForCosmos({ chatStore: restoredChatStore, sessionsStore: liveSessionsStore, nowMs: now, isEn: true });
    expect(projectedRestored.mac.sessions.map((s) => s.id)).toContain('s-hidden');

    // Legacy single-Agent fallback via production sidebarSessionCatalogRows adapter:
    // sidebarSessionCatalog is array-valued even for legacy servers and drops ownerless rows (agentId == null),
    // yet Cosmos must still project an unambiguous single-Agent ownerless legacy row ONLY after
    // legacy readiness + auth checks pass — never while hydration is pending, failed, or auth is stale.
    const singleLegacyStore = {
      agents: [{ id: 'mac', name: 'MacBook', online: true, workDir: '/dev/yeaft', capabilities: [] }],
      currentAgent: 'mac',
      conversations: [],
      sessionCatalog: [],
      sidebarLegacySessionCatalog: [
        { catalogKey: 'yeaft:mac:s-retained', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'mac', sessionId: 's-retained' }, title: 'Retained-Read-Model' },
      ],
      hiddenSessionCatalog: [],
      sessionProjects: [],
      sessionCatalogLoaded: false,
      sessionCatalogProtocolSupported: false,
      sidebarSessionCatalogLoading: false,
      _hasHandledAgentList: true,
      _hasHandledYeaftSessionHydrate: true,
      yeaftSessionHydrateError: null,
      yeaftConversationIdsByAgent: {},
      messagesMap: {},
      isYeaftSessionProcessing: () => false,
      isYeaftSessionUnread: () => false,
    };
    const legacySessions = [
      { id: 's-ownerless', agentId: null, name: 'Legacy-Ownerless', updatedAt: now - 200 },
      { id: 's-stamped', agentId: 'mac', name: 'Legacy-Stamped', updatedAt: now - 300 },
      { id: 's-legacy-hidden', agentId: null, name: 'Legacy-Hidden', hidden: true, updatedAt: now - 100 },
    ];

    // Pending legacy hydration: must return only retained read model, never unaccepted sessionsStore rows
    const pendingLegacyStore = { ...singleLegacyStore, _hasHandledYeaftSessionHydrate: false, sidebarSessionCatalogLoading: true };
    pendingLegacyStore.sidebarSessionCatalog = sidebarSessionCatalogRows(pendingLegacyStore, legacySessions);
    const pendingProjected = projectAgentsForCosmos({ chatStore: pendingLegacyStore, sessionsStore: { sessionList: legacySessions }, nowMs: now, isEn: true });
    expect(pendingProjected.mac.sessions.map((s) => s.id)).toEqual(['s-retained']);

    // Failed legacy hydration: must hold the visibility fence closed
    const failedLegacyStore = { ...singleLegacyStore, yeaftSessionHydrateError: 'hydrate_failed', sidebarSessionCatalogLoading: true };
    failedLegacyStore.sidebarSessionCatalog = sidebarSessionCatalogRows(failedLegacyStore, legacySessions);
    const failedProjected = projectAgentsForCosmos({ chatStore: failedLegacyStore, sessionsStore: { sessionList: legacySessions }, nowMs: now, isEn: true });
    expect(failedProjected.mac.sessions.map((s) => s.id)).toEqual(['s-retained']);

    // Stale auth identity (sidebarSessionCatalog empty + loading true): must not leak cached sessions
    const staleAuthLegacyStore = { ...singleLegacyStore, sidebarSessionCatalog: [], sidebarSessionCatalogLoading: true };
    const staleAuthProjected = projectAgentsForCosmos({ chatStore: staleAuthLegacyStore, sessionsStore: { sessionList: legacySessions }, nowMs: now, isEn: true });
    expect(staleAuthProjected.mac.sessions).toEqual([]);

    // Accepted single-Agent legacy hydration: production adapter keeps s-stamped, Cosmos adds unambiguous s-ownerless
    singleLegacyStore.sidebarSessionCatalog = sidebarSessionCatalogRows(singleLegacyStore, legacySessions);
    expect(singleLegacyStore.sidebarSessionCatalog.map((r) => r.routeRef.sessionId)).toEqual(['s-stamped']);
    const legacySingleProjected = projectAgentsForCosmos({
      chatStore: singleLegacyStore,
      sessionsStore: { sessionList: legacySessions },
      nowMs: now,
      isEn: true,
    });
    expect(legacySingleProjected.mac.sessions.map((s) => s.id).sort()).toEqual(['s-ownerless', 's-stamped']);

    // Multi-Agent legacy store must NOT guess an owner for an ownerless row
    const multiLegacyStore = {
      ...singleLegacyStore,
      agents: [
        { id: 'mac', name: 'MacBook', online: true, workDir: '/dev/yeaft', capabilities: [] },
        { id: 'cloud', name: 'Cloud', online: true, workDir: '/srv', capabilities: [] },
      ],
    };
    multiLegacyStore.sidebarSessionCatalog = sidebarSessionCatalogRows(multiLegacyStore, legacySessions);
    const legacyMultiProjected = projectAgentsForCosmos({
      chatStore: multiLegacyStore,
      sessionsStore: { sessionList: legacySessions },
      nowMs: now,
      isEn: true,
    });
    expect(legacyMultiProjected.mac.sessions.map((s) => s.id)).toEqual(['s-stamped']);
    expect(legacyMultiProjected.cloud.sessions).toEqual([]);
  });

  it('mounts real WorkbenchPanel bound to chatStore.workbenchExpanded (no ownerRoute shadowing) and runs Project tree + FTS session search', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Vue', Vue);

    const sentFrames = [];
    const mockWs = {};
    const store = Vue.reactive({
      ws: mockWs,
      connectionState: 'connected',
      sessionDiscoverySupported: true,
      workbenchRouteProtocolSupported: true,
      currentView: 'yeaft',
      currentAgent: 'ag-earth',
      yeaftActiveSessionFilter: 'sess-1',
      activeSessionRoute: { runtimeProvider: 'yeaft', agentId: 'ag-earth', sessionId: 'sess-1' },
      effectiveWorkDir: '/workspace/yeaft',
      yeaftAvailableModels: [],
      yeaftModel: '',
      yeaftModelEffort: '',
      yeaftHistorySearchState: { query: '', senderKey: 'user', loading: false, results: [], hasMore: false },
      workbenchExpanded: false,
      workbenchMaximized: false,
      yeaftTurnDeleteHistoryBySession: {},
      agents: [
        {
          id: 'ag-earth',
          name: 'Earth-Mac',
          online: true,
          capabilities: ['session_discovery', 'workbench_session_routes', 'terminal', 'file_editor'],
        },
        {
          id: 'ag-saturn',
          name: 'Saturn-Cloud',
          online: true,
          capabilities: ['session_discovery', 'workbench_session_routes', 'terminal', 'file_editor'],
        },
      ],
      sessionProjects: [
        {
          id: 'p-yeaft',
          name: 'Yeaft',
          parentId: null,
          sortOrder: 0,
          members: [
            { agentId: 'ag-earth', sessionId: 'sess-1' },
            { agentId: 'ag-earth', sessionId: 'sess-2' },
          ],
        },
      ],
      hasAgentCapability: (aid, cap) => aid === 'ag-earth' && ['session_discovery', 'workbench_session_routes', 'terminal', 'file_editor'].includes(cap),
      toggleWorkbench() {
        this.workbenchExpanded = !this.workbenchExpanded;
        if (!this.workbenchExpanded) this.workbenchMaximized = false;
      },
      toggleWorkbenchMaximized() {
        this.workbenchMaximized = !this.workbenchMaximized;
      },
      rememberWorkbenchPanelState: vi.fn(),
      restoreWorkbenchPanelState: vi.fn(),
      workbenchPanelWidthForRoute: vi.fn(() => null),
      sendWsMessage: vi.fn((frame) => {
        sentFrames.push(frame);
        return true;
      }),
      getYeaftHistoryOutlineState: () => ({ results: [], loading: false, hasMore: false, error: null }),
    });

    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => store,
      useSessionsStore: () => ({
        activeSessionId: 'sess-1',
        sessionById: (sid, aid) => (aid === 'ag-earth' && sid === 'sess-1'
          ? { id: 'sess-1', name: 'Yeaft-Agent', agentId: 'ag-earth', workDir: '/workspace/yeaft', roster: [] }
          : null),
      }),
      useVpStore: () => ({}),
    });

    const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');

    const earthAgent = {
      id: 'ag-earth',
      name: 'Earth-Mac',
      online: true,
      sessions: [
        { id: 'sess-1', agentId: 'ag-earth', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-earth:sess-1', title: 'Yeaft-Agent', status: 'running', updatedLabel: 'now', projectId: 'p-yeaft', projectName: 'Yeaft', projectPath: 'Yeaft', summary: 'working' },
        { id: 'sess-shared', agentId: 'ag-earth', runtimeProvider: 'claude-code', catalogKey: 'chat:sess-shared', title: 'Collision CLI Chat', status: 'done', updatedLabel: '1h', projectId: null, projectName: '', projectPath: '', summary: 'cli session' },
        { id: 'sess-shared', agentId: 'ag-earth', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-earth:sess-shared', title: 'Collision Native Yeaft', status: 'done', updatedLabel: '2h', projectId: 'p-yeaft', projectName: 'Yeaft', projectPath: 'Yeaft', summary: 'native session' },
        { id: 'sess-2', agentId: 'ag-earth', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-earth:sess-2', title: 'Hidden-FTS-Hit', status: 'done', updatedLabel: '3h', projectId: 'p-yeaft', projectName: 'Yeaft', projectPath: 'Yeaft', summary: 'unrelated summary' },
      ],
    };
    const saturnAgent = {
      id: 'ag-saturn',
      name: 'Saturn-Cloud',
      online: true,
      sessions: [
        { id: 'sess-shared', agentId: 'ag-saturn', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-saturn:sess-shared', title: 'Saturn-Collision-Only', status: 'done', updatedLabel: '4h', projectId: null, projectName: '', projectPath: '', summary: 'saturn only' },
      ],
    };

    wrapper = mount(CosmosConversationDrawer, {
      props: {
        agent: earthAgent,
        planetId: 'earth',
        allAgents: [earthAgent, saturnAgent],
        agentToPlanet: { 'ag-earth': 'earth', 'ag-saturn': 'saturn' },
      },
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          MessageList: true,
          ChatInput: true,
          SessionSceneSelect: true,
          YeaftConversationOutline: true,
          WorkbenchCapabilityHost: true,
          BrowserPanel: true,
          NavigationIcon: true,
        },
      },
    });

    // 1. Header displays Project chip for the active session
    expect(wrapper.find('.cosmos-drawer-project-chip').text()).toContain('Yeaft');

    // 2. Real WorkbenchPanel MUST become visible when store.workbenchExpanded flips to true
    //    (regression guard: passing :owner-route previously shadowed workbenchExpanded to false!)
    expect(wrapper.find('.workbench-content').attributes('style')).toContain('display: none');
    await wrapper.find('button[aria-label="cosmos.panel.workbench"]').trigger('click');
    await flushPromises();
    expect(store.workbenchExpanded).toBe(true);
    expect(wrapper.find('.cosmos-workbench-host').attributes('style') || '').not.toContain('display: none');
    expect(wrapper.find('.workbench-content').attributes('style') || '').not.toContain('display: none');
    expect(wrapper.findAll('.workbench-capability-card').length).toBeGreaterThanOrEqual(4);

    // Clicking WorkbenchPanel's own close button collapses chatStore.workbenchExpanded
    // Regression: open launcher then collapse Workbench via keyboard shortcut (toggleWorkbench)
    // must clear launcher state without restoring focus and MUST NOT consume the next Escape.
    wrapper.unmount();
    wrapper = mount(CosmosConversationDrawer, {
      attachTo: document.body,
      props: {
        agent: earthAgent,
        planetId: 'earth',
        allAgents: [earthAgent, saturnAgent],
        agentToPlanet: { 'ag-earth': 'earth', 'ag-saturn': 'saturn' },
      },
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          MessageList: true,
          ChatInput: true,
          SessionSceneSelect: true,
          YeaftConversationOutline: true,
          WorkbenchCapabilityHost: true,
          BrowserPanel: true,
          NavigationIcon: true,
        },
      },
    });
    await wrapper.find('.workbench-add-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('.workbench-add-menu').exists()).toBe(true);
    // Simulate Alt+W keyboard collapse while launcher is open
    store.toggleWorkbench();
    await flushPromises();
    expect(store.workbenchExpanded).toBe(false);
    expect(wrapper.find('.workbench-add-menu').exists()).toBe(false);
    const escAfterCollapse = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
    document.dispatchEvent(escAfterCollapse);
    expect(escAfterCollapse.defaultPrevented).toBe(false);

    // Re-open Workbench: even if an ancestor hides it via v-show (display:none) without collapsing
    // workbenchExpanded, fallback Escape must NOT consume the key for the invisible menu.
    store.toggleWorkbench();
    await flushPromises();
    await wrapper.find('.workbench-add-btn').trigger('click');
    await flushPromises();
    const hostEl = wrapper.find('.cosmos-workbench-host').element;
    hostEl.style.display = 'none';
    const escWhileAncestorHidden = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
    document.dispatchEvent(escWhileAncestorHidden);
    expect(escWhileAncestorHidden.defaultPrevented).toBe(false);
    hostEl.style.display = '';
    await flushPromises();

    // When the menu IS rendered and visible (even with focus on document.body), fallback Escape consumes it.
    document.body.focus();
    const escWhileVisible = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
    document.dispatchEvent(escWhileVisible);
    await flushPromises();
    expect(escWhileVisible.defaultPrevented).toBe(true);
    expect(wrapper.find('.workbench-add-menu').exists()).toBe(false);

    await wrapper.find('.workbench-panel-close').trigger('click');
    await flushPromises();
    expect(store.workbenchExpanded).toBe(false);

    // 3. Open ☰ switcher -> defaults to ALL planets/Agents with planetary micro-orbs & scope filter pills
    await wrapper.find('button[aria-label="cosmos.panel.history"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('.cosmos-history-folder-name').text()).toBe('Yeaft');
    expect(wrapper.find('.cosmos-history-drawer').text()).toContain('Saturn-Collision-Only');
    const scopePills = wrapper.findAll('.cosmos-history-scope-pill');
    expect(scopePills).toHaveLength(3); // All + Earth-Mac + Saturn-Cloud
    expect(scopePills[0].attributes('aria-pressed')).toBe('true');
    const saturnRowInAll = wrapper.findAll('.cosmos-history-row').find((el) => el.text().includes('Saturn-Collision-Only'));
    expect(saturnRowInAll).toBeDefined();
    expect(saturnRowInAll.attributes('data-planet-orb')).toBe('saturn');
    expect(saturnRowInAll.find('.cosmos-history-row-agent').text()).toBe('Saturn-Cloud');

    // 4. Cross-planet search keeps BOTH CLI and native Yeaft rows, dispatches parallel FTS across
    //    both Agents, and joins FTS snippets strictly by (agentId, native yeaft sessionId).
    const input = wrapper.find('.cosmos-history-search-input');
    await input.setValue('Collision');
    vi.advanceTimersByTime(250);
    await flushPromises();

    const discoveryReqs1 = sentFrames.filter((f) => f.type === 'session_discovery_request');
    expect(discoveryReqs1).toHaveLength(2);
    const earthDiscReq = discoveryReqs1.find((f) => f.agentId === 'ag-earth');
    const saturnDiscReq = discoveryReqs1.find((f) => f.agentId === 'ag-saturn');
    expect(earthDiscReq).toBeDefined();
    expect(saturnDiscReq).toBeDefined();

    acceptSessionDiscoveryResponse(store, {
      requestId: earthDiscReq.requestId,
      agentId: 'ag-earth',
      op: 'search',
      ok: true,
      data: {
        indexedAt: Date.now(),
        results: [{ sessionId: 'sess-shared', snippet: 'Native Yeaft transcript match' }],
      },
    });
    acceptSessionDiscoveryResponse(store, {
      requestId: saturnDiscReq.requestId,
      agentId: 'ag-saturn',
      op: 'search',
      ok: true,
      data: {
        indexedAt: Date.now(),
        results: [{ sessionId: 'sess-shared', snippet: 'Saturn native transcript match' }],
      },
    });
    await flushPromises();

    const collisionHits = wrapper.findAll('.cosmos-history-search-hit');
    expect(collisionHits).toHaveLength(3);
    const cliHit = collisionHits.find((el) => el.text().includes('Collision CLI Chat'));
    const yeaftHit = collisionHits.find((el) => el.text().includes('Collision Native Yeaft'));
    const saturnHit = collisionHits.find((el) => el.text().includes('Saturn-Collision-Only'));
    expect(cliHit).toBeDefined();
    expect(yeaftHit).toBeDefined();
    expect(saturnHit).toBeDefined();
    expect(cliHit.text()).not.toContain('Native Yeaft transcript match');
    expect(yeaftHit.text()).toContain('Native Yeaft transcript match');
    expect(yeaftHit.text()).not.toContain('Saturn native transcript match');
    expect(saturnHit.text()).toContain('Saturn native transcript match');
    expect(saturnHit.attributes('data-planet-orb')).toBe('saturn');

    // 4b. Selecting the Earth planetary filter pill scopes results & FTS strictly to ag-earth
    sentFrames.length = 0;
    const earthFilterPill = wrapper.find('.cosmos-history-scope-pill[data-planet-orb="earth"]');
    await earthFilterPill.trigger('click');
    vi.advanceTimersByTime(250);
    await flushPromises();
    expect(earthFilterPill.attributes('aria-pressed')).toBe('true');
    const scopedCollisionHits = wrapper.findAll('.cosmos-history-search-hit');
    expect(scopedCollisionHits).toHaveLength(2);
    expect(wrapper.find('.cosmos-history-drawer').text()).not.toContain('Saturn-Collision-Only');
    const scopedReqs = sentFrames.filter((f) => f.type === 'session_discovery_request');
    expect(scopedReqs).toHaveLength(1);
    expect(scopedReqs[0].agentId).toBe('ag-earth');

    // 5. Turn deletion epoch change immediately clears stale FTS snippet, aborts obsolete in-flight
    //    discovery response, and dispatches a fresh request for the active query.
    await input.setValue('quantum-flux');
    vi.advanceTimersByTime(250);
    await flushPromises();
    const firstQuantumReq = sentFrames.filter((f) => f.type === 'session_discovery_request').at(-1);
    acceptSessionDiscoveryResponse(store, {
      requestId: firstQuantumReq.requestId,
      agentId: 'ag-earth',
      op: 'search',
      ok: true,
      data: {
        indexedAt: Date.now(),
        results: [{ sessionId: 'sess-2', snippet: 'Pre-deletion snippet' }],
      },
    });
    await flushPromises();
    expect(wrapper.find('.cosmos-history-snippet').text()).toContain('Pre-deletion snippet');

    // Trigger a second search + simulate turn deletion before its response arrives
    store.yeaftTurnDeleteHistoryBySession = {
      'ag-earth\u001fsess-2': { agentId: 'ag-earth', sessionId: 'sess-2', epoch: 1 },
    };
    await flushPromises();
    // Stale pre-deletion snippet is cleared immediately
    expect(wrapper.findAll('.cosmos-history-snippet')).toHaveLength(0);
    vi.advanceTimersByTime(10);
    await flushPromises();
    const postDeleteReq = sentFrames.filter((f) => f.type === 'session_discovery_request').at(-1);
    expect(postDeleteReq.requestId).not.toBe(firstQuantumReq.requestId);

    // Trigger another deletion while postDeleteReq is in flight -> postDeleteReq must be aborted/ignored
    store.yeaftTurnDeleteHistoryBySession = {
      'ag-earth\u001fsess-2': { agentId: 'ag-earth', sessionId: 'sess-2', epoch: 2 },
    };
    await flushPromises();
    acceptSessionDiscoveryResponse(store, {
      requestId: postDeleteReq.requestId,
      agentId: 'ag-earth',
      op: 'search',
      ok: true,
      data: { indexedAt: Date.now(), results: [{ sessionId: 'sess-2', snippet: 'Stale delayed snippet' }] },
    });
    await flushPromises();
    expect(wrapper.find('.cosmos-history-drawer').text()).not.toContain('Stale delayed snippet');

    vi.advanceTimersByTime(10);
    await flushPromises();
    const freshReq = sentFrames.filter((f) => f.type === 'session_discovery_request').at(-1);
    acceptSessionDiscoveryResponse(store, {
      requestId: freshReq.requestId,
      agentId: 'ag-earth',
      op: 'search',
      ok: true,
      data: { indexedAt: Date.now(), results: [{ sessionId: 'sess-2', snippet: 'Fresh post-delete match' }] },
    });
    await flushPromises();
    expect(wrapper.find('.cosmos-history-snippet').text()).toContain('Fresh post-delete match');

    // Verify clicking the native FTS hit selects the native Yeaft session on ag-earth
    await wrapper.find('.cosmos-history-search-hit').trigger('click');
    const selected = wrapper.emitted('select-session');
    expect(selected.at(-1)[0]).toMatchObject({
      agentId: 'ag-earth',
      session: expect.objectContaining({ id: 'sess-2', runtimeProvider: 'yeaft' }),
    });

    // Verify user-bubble CSS keeps outer .message.user transparent and workbench host overrides light-theme tokens
    const convCss = readFileSync(join(resolve(process.cwd()), 'web', 'styles', 'cosmos', 'conversation.css'), 'utf-8');
    expect(convCss).toMatch(/\.cosmos-drawer\s+\.message\.user[\s\S]*?background:\s*transparent\s*!important/);
    expect(convCss).toMatch(/\.cosmos-workbench-host[\s\S]*?--bg-workbench:/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.resize-handle/);
  });

  it('validates Cmd+K against live Agents, respects defaultPrevented on Escape, and computes containing-block-relative menu coordinates', async () => {
    vi.stubGlobal('Vue', Vue);
    const enterYeaft = vi.fn();
    const toggleWorkbench = vi.fn(function () {
      this.workbenchExpanded = !this.workbenchExpanded;
      if (!this.workbenchExpanded) this.workbenchMaximized = false;
    });
    const store = Vue.reactive({
      agents: [
        { id: 'ag-removed', name: 'Old-Mac', online: true, workDir: '/old', capabilities: [] },
        { id: 'ag-live', name: 'Live-Linux', online: true, workDir: '/live', capabilities: [] },
      ],
      currentAgent: 'ag-removed',
      sessionCatalog: [],
      yeaftConversationIdsByAgent: {},
      messagesMap: {},
      workbenchExpanded: false,
      workbenchMaximized: false,
      isYeaftSessionProcessing: () => false,
      isYeaftSessionUnread: () => false,
      enterYeaft,
      toggleWorkbench,
      setUiMode: vi.fn(),
    });
    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => store,
      useSessionsStore: () => ({ sessionList: [] }),
      useVpStore: () => ({}),
    });

    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    wrapper = mount(CosmosPage, {
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          CosmosQuickComposer: true,
          CosmosConversationDrawer: { template: '<div />', methods: { openSessionSwitcher() {}, closeSessionSwitcher() {}, isHistoryOpen: () => false, isSearchOpen: () => false, closeSearch() {}, isSessionStatusOpen: () => false, closeSessionStatus() {} } },
          CosmosConstantsPopover: true,
          CosmosEventsOverlay: true,
          SettingsPanel: true,
          AgentSettingsPanel: true,
          SessionSettingsModal: true,
        },
      },
    });

    // Open drawer for ag-removed, close it, then remove ag-removed from inventory -> Cmd+K must fall back to ag-live
    wrapper.vm.drawerOpen = true;
    wrapper.vm.drawerAgentId = 'ag-removed';
    wrapper.vm.closeDrawer();
    store.agents = [{ id: 'ag-live', name: 'Live-Linux', online: true, workDir: '/live', capabilities: [] }];
    store.currentAgent = 'ag-removed';
    await flushPromises();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(true);
    expect(wrapper.vm.drawerAgent?.id).toBe('ag-live');
    expect(enterYeaft).not.toHaveBeenCalledWith('ag-removed');

    // Escape already consumed by a child menu (defaultPrevented=true) must NOT collapse Workbench
    store.workbenchExpanded = true;
    const consumedEsc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    consumedEsc.preventDefault();
    window.dispatchEvent(consumedEsc);
    await flushPromises();
    expect(store.workbenchExpanded).toBe(true);

    // Subsequent unhandled Escape DOES collapse Workbench cleanly
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await flushPromises();
    expect(store.workbenchExpanded).toBe(false);

    // If all agents disappear, Cmd+K must leave drawer closed and not call enterYeaft
    wrapper.vm.closeDrawer();
    enterYeaft.mockClear();
    store.agents = [];
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(enterYeaft).not.toHaveBeenCalled();

    // Containing-block-relative menu coordinates & maxHeight constraint under a short backdrop-filter ancestor
    const host = document.createElement('div');
    host.style.backdropFilter = 'blur(28px)';
    host.getBoundingClientRect = () => ({ left: 952, top: 52, width: 488, height: 220, right: 1440, bottom: 272 });
    const menu = document.createElement('div');
    host.appendChild(menu);
    document.body.appendChild(host);
    try {
      const pos = clampFixedMenuCoordinates(menu, { viewportX: 1350, viewportY: 100, width: 200, height: 360, margin: 8, maxHeightCap: 420 });
      // Clamped inside host's 488px width (488 - 200 - 8 = 280) and constrained maxHeight (220 - 16 = 204)
      expect(pos.x).toBe(280);
      expect(pos.y).toBe(8);
      expect(pos.maxHeight).toBe(204);
    } finally {
      host.remove();
    }
  });

  it('localizes Quick Composer scenes via yeaft.session.scene.*, filters by agent capability, and renders unified upward tuning across Quick Composer & Drawer', async () => {
    vi.stubGlobal('Vue', Vue);
    const { default: zhCN } = await import('../../web/i18n/zh-CN.js');
    const { default: en } = await import('../../web/i18n/en.js');
    const { zhCN: cosmosZh, en: cosmosEn } = await import('../../web/i18n/cosmos.js');
    const zhDict = { ...zhCN, ...cosmosZh };
    const enDict = { ...en, ...cosmosEn };
    const tZh = (k) => zhDict[k] ?? k;
    const tEn = (k) => enDict[k] ?? k;

    const updateYeaftSessionScene = vi.fn().mockResolvedValue({ ok: true });
    const switchYeaftModel = vi.fn().mockResolvedValue({ ok: true });
    const store = Vue.reactive({
      currentView: 'yeaft',
      currentAgent: 'ag-earth',
      connectionState: 'connected',
      yeaftActiveSessionFilter: 'sess-1',
      yeaftModel: 'copilot/gemini-4-neon',
      yeaftModelEffort: 'medium',
      yeaftAvailableModels: [
        { id: 'copilot/gemini-4-neon', label: 'gemini-4-neon', provider: 'copilot', effortOptions: ['medium', 'high', 'xhigh'] },
      ],
      llmConfig: {
        'ag-saturn': {
          agentConfig: {
            primaryModel: 'copilot/gpt-6.2-sol',
            defaultEffort: 'xhigh',
            availableModels: [
              { id: 'copilot/gpt-6.2-sol', label: 'gpt-6.2-sol', provider: 'copilot', effortOptions: ['medium', 'xhigh', 'max'] },
            ],
          },
        },
      },
      yeaftHistorySearchState: { query: '', senderKey: 'user', loading: false, results: [], hasMore: false },
      workbenchExpanded: false,
      activeSessionRoute: { runtimeProvider: 'yeaft', agentId: 'ag-earth', sessionId: 'sess-1' },
      sessionProjects: [],
      hasAgentCapability: (agentId, cap) => {
        if (agentId === 'ag-earth') return cap === 'session_scenes' || cap === 'session_scene_frontend';
        return cap === 'session_scenes';
      },
      sendWsMessage: vi.fn(() => true),
      sendYeaftAutoRouteMessage: vi.fn().mockResolvedValue({ ok: true, sessionId: 'sess-1', decision: 'matched' }),
      updateYeaftSessionScene,
      switchYeaftModel,
    });
    const sessionRow = Vue.reactive({
      id: 'sess-1',
      name: 'Cosmos UI',
      agentId: 'ag-earth',
      sceneId: 'general',
      roster: [{ id: 'vp-1' }],
    });
    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => store,
      useSessionsStore: () => ({
        activeSessionId: 'sess-1',
        sessionById: (sid, aid) => (sid === 'sess-1' && aid === 'ag-earth' ? sessionRow : null),
      }),
      useVpStore: () => ({}),
    });

    const { default: CosmosQuickComposer } = await import('../../web/components/cosmos/CosmosQuickComposer.js');
    const { default: CosmosComposerTuning } = await import('../../web/components/cosmos/CosmosComposerTuning.js');
    const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');

    // 1. Quick Composer localized zh-CN scenes (no raw English IDs) + capability filter
    wrapper = mount(CosmosQuickComposer, {
      props: { agent: { id: 'ag-earth', name: 'Earth', online: true, liveSessions: [], sessions: [] }, planetId: 'earth' },
      global: {
        config: { globalProperties: { $t: tZh } },
        stubs: {
          ChatInput: { template: '<div><slot name="actions-start" /><slot name="actions-end-before" /></div>' },
        },
      },
    });
    const labelsZh = wrapper.vm.sceneOptions.map((o) => o.label);
    expect(labelsZh).toContain('AI 自动');
    expect(labelsZh).toContain('不指定场景');
    expect(labelsZh).toContain('软件开发');
    expect(labelsZh).toContain('前端开发');
    expect(labelsZh).toContain('内容创作');
    expect(labelsZh).toContain('投资');
    expect(labelsZh).not.toContain('short-video');
    expect(labelsZh).not.toContain('software');
    expect(labelsZh).not.toContain('视频剪辑'); // excluded when capability not advertised

    // Open unified tuning popover, verify scene chips + Escape closes ONLY popover
    const trigger = wrapper.find('.cosmos-tune-trigger');
    expect(trigger.exists()).toBe(true);
    await trigger.trigger('click');
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(true);
    const chipTexts = wrapper.findAll('.cosmos-tune-chip').map((c) => c.text());
    expect(chipTexts).toContain('前端开发');
    expect(chipTexts).toContain('内容创作');
    await wrapper.findAll('.cosmos-tune-chip').find((c) => c.text() === '前端开发').trigger('click');
    expect(wrapper.vm.selectedScene).toBe('frontend');
    expect(trigger.text()).toContain('前端开发');

    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
    wrapper.find('.cosmos-tune').element.dispatchEvent(escEvent);
    await flushPromises();
    expect(escEvent.defaultPrevented).toBe(true);
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(false);
    expect(wrapper.emitted('close')).toBeUndefined();
    wrapper.unmount();

    // 2. Quick Composer EN localization check
    wrapper = mount(CosmosQuickComposer, {
      props: { agent: { id: 'ag-earth', name: 'Earth', online: true, liveSessions: [], sessions: [] }, planetId: 'earth' },
      global: {
        config: { globalProperties: { $t: tEn } },
        stubs: {
          ChatInput: { template: '<div><slot name="actions-start" /><slot name="actions-end-before" /></div>' },
        },
      },
    });
    const labelsEn = wrapper.vm.sceneOptions.map((o) => o.label);
    expect(labelsEn).toContain('AI Auto');
    expect(labelsEn).toContain('Software');
    expect(labelsEn).toContain('Frontend');
    expect(labelsEn).toContain('Content creation');
    wrapper.unmount();

    // 3. Drawer uses per-agent llmConfig fallback, unified tuning popover updates session scene,
    //    and closes popover when Workbench opens
    wrapper = mount(CosmosConversationDrawer, {
      props: {
        agent: { id: 'ag-earth', name: 'Earth', online: true, sessions: [{ id: 'sess-1', agentId: 'ag-earth', runtimeProvider: 'yeaft', title: 'Cosmos UI', status: 'idle', updatedLabel: 'now' }] },
        planetId: 'earth',
      },
      global: {
        config: { globalProperties: { $t: tZh } },
        stubs: {
          MessageList: true,
          WorkbenchPanel: true,
          YeaftConversationOutline: true,
          ChatInput: { template: '<div><slot name="actions-start" :in-action-menu="false" /><slot name="actions-end-before" /></div>' },
        },
      },
    });
    const drawerTrigger = wrapper.find('.cosmos-tune-trigger');
    expect(drawerTrigger.text()).toContain('gemini-4-neon');
    await drawerTrigger.trigger('click');
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(true);
    const frontendChip = wrapper.findAll('.cosmos-tune-chip').find((c) => c.text() === '前端开发');
    expect(frontendChip).toBeTruthy();
    await frontendChip.trigger('click');
    await flushPromises();
    expect(updateYeaftSessionScene).toHaveBeenCalledWith('sess-1', 'frontend', 'ag-earth');

    // Opening Workbench must cleanly close the open tuning popover
    store.workbenchExpanded = true;
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(false);
    wrapper.unmount();

    // 4. CosmosComposerTuning emits open-llm-config and closes immediately on Configure click
    wrapper = mount(CosmosComposerTuning, {
      props: {
        modelRows: [{ modelRef: 'copilot/gemini-4-neon', label: 'gemini-4-neon', model: { id: 'copilot/gemini-4-neon', provider: 'copilot' } }],
        activeModel: 'copilot/gemini-4-neon',
        activeModelLabel: 'gemini-4-neon',
        effortOptions: ['medium', 'high'],
        activeEffort: 'medium',
      },
      global: { config: { globalProperties: { $t: tZh } } },
    });
    await wrapper.find('.cosmos-tune-trigger').trigger('click');
    await wrapper.find('.cosmos-tune-config-link').trigger('click');
    expect(wrapper.emitted('open-llm-config')).toHaveLength(1);
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(false);
    wrapper.unmount();

    // 5. CSS preserves .attachment-item.has-error visual distinction in Cosmos composers
    const composerCss = readFileSync(resolve(process.cwd(), 'web/styles/cosmos/composer.css'), 'utf8');
    expect(composerCss).toMatch(/\.cosmos-composer-surface\s+\.attachment-item\.has-error\b/);
    expect(composerCss).toMatch(/\.cosmos-composer-surface\s+\.attachment-item\.has-error\s+\.attachment-status\b/);
  });

  it('enforces Quick Composer session_scenes gating, Drawer pending-model race safety, Workbench inertness, ARIA radiogroup keyboard nav & deferred scene races', async () => {
    vi.stubGlobal('Vue', Vue);
    const { default: zhCN } = await import('../../web/i18n/zh-CN.js');
    const { zhCN: cosmosZh } = await import('../../web/i18n/cosmos.js');
    const zhDict = { ...zhCN, ...cosmosZh };
    const tZh = (k) => zhDict[k] ?? k;

    // 1. Quick Composer: auto-route-only agent (no session_scenes) never renders or sends explicit scene;
    //    capability loss after selecting a scene resets and revalidates to 'auto' at send time.
    const capState = Vue.reactive({ hasScenes: false, hasFrontend: true });
    const sendAutoRoute = vi.fn().mockResolvedValue({ ok: true, sessionId: 'sess-1', decision: 'matched' });
    const quickStore = Vue.reactive({
      currentAgent: 'ag-earth',
      yeaftModel: 'copilot/gemini-4-neon',
      yeaftModelEffort: 'medium',
      yeaftAvailableModels: [
        { id: 'copilot/gemini-4-neon', label: 'gemini-4-neon', provider: 'copilot', effortOptions: ['medium', 'high'] },
      ],
      llmConfig: {},
      hasAgentCapability: (_aid, cap) => {
        if (cap === 'session_scenes') return capState.hasScenes;
        if (cap === 'session_scene_frontend') return capState.hasFrontend;
        return false;
      },
      sendWsMessage: vi.fn(() => true),
      sendYeaftAutoRouteMessage: sendAutoRoute,
    });
    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => quickStore,
      useSessionsStore: () => ({}),
      useVpStore: () => ({}),
    });

    const { default: CosmosQuickComposer } = await import('../../web/components/cosmos/CosmosQuickComposer.js');
    wrapper = mount(CosmosQuickComposer, {
      props: { agent: { id: 'ag-earth', name: 'Earth', online: true, liveSessions: [], sessions: [] }, planetId: 'earth' },
      global: {
        config: { globalProperties: { $t: tZh } },
        stubs: { ChatInput: { template: '<div><slot name="actions-end-before" /></div>' } },
      },
    });
    expect(wrapper.vm.supportsExplicitScenes).toBe(false);
    expect(wrapper.vm.sceneOptions).toEqual([]);
    await wrapper.find('.cosmos-tune-trigger').trigger('click');
    expect(wrapper.findAll('.cosmos-tune-chip')).toHaveLength(0);
    wrapper.vm.selectScene('software');
    expect(wrapper.vm.selectedScene).toBe('auto');
    await wrapper.vm.handleQuickSend('Hello auto-route');
    expect(sendAutoRoute).toHaveBeenLastCalledWith(expect.objectContaining({ preferredSceneId: 'auto' }));

    // Enable session_scenes, pick frontend, then revoke session_scenes before sending -> must revert to 'auto'
    capState.hasScenes = true;
    await flushPromises();
    expect(wrapper.vm.sceneOptions.some((o) => o.id === 'frontend')).toBe(true);
    wrapper.vm.selectScene('frontend');
    expect(wrapper.vm.selectedScene).toBe('frontend');
    capState.hasScenes = false;
    await flushPromises();
    expect(wrapper.vm.selectedScene).toBe('auto');
    await wrapper.vm.handleQuickSend('After capability loss');
    expect(sendAutoRoute).toHaveBeenLastCalledWith(expect.objectContaining({ preferredSceneId: 'auto' }));
    wrapper.unmount();

    // 2. Drawer: pending model preview prevents effort click reverting to old model, requires resolved Session,
    //    Workbench makes chat inert & blocks keyboard reopening, ARIA roving tabindex + Arrow nav,
    //    and deferred scene requests preserve focus, handle unconfirmed/late-ack/rejection & stale session switch.
    const modelA = { id: 'model-a', label: 'model-a', provider: 'copilot', effortOptions: ['low', 'medium'] };
    const modelB = { id: 'model-b', label: 'model-b', provider: 'copilot', effortOptions: ['medium', 'xhigh', 'max'] };
    const pendingModelMap = Vue.reactive({});
    const modelCalls = [];
    const switchYeaftModel = vi.fn((modelId, sessionId, effort) => {
      const key = `ag-earth\u001f${sessionId}`;
      pendingModelMap[key] = { model: modelId, modelEffort: effort || null };
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      modelCalls.push({ modelId, sessionId, effort, resolve, key });
      return promise;
    });

    const sceneCalls = [];
    const updateYeaftSessionScene = vi.fn((sessionId, sceneId, agentId) => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      sceneCalls.push({ sessionId, sceneId, agentId, resolve, reject });
      return promise;
    });

    const sessionsMap = Vue.reactive({
      'sess-1': Vue.reactive({ id: 'sess-1', name: 'Session One', agentId: 'ag-earth', sceneId: 'general', config: { model: 'copilot/model-a', modelEffort: 'low' }, roster: [{ id: 'vp-1' }] }),
      'sess-2': Vue.reactive({ id: 'sess-2', name: 'Session Two', agentId: 'ag-earth', sceneId: 'software', config: { model: 'copilot/model-a', modelEffort: 'low' }, roster: [{ id: 'vp-1' }] }),
    });

    const drawerStore = Vue.reactive({
      currentView: 'yeaft',
      currentAgent: 'ag-earth',
      connectionState: 'connected',
      yeaftActiveSessionFilter: 'sess-1',
      yeaftModel: 'copilot/model-a',
      yeaftModelEffort: 'low',
      yeaftAvailableModels: [modelA, modelB],
      llmConfig: {},
      yeaftHistorySearchState: { query: '', senderKey: 'user', loading: false, results: [], hasMore: false },
      workbenchExpanded: false,
      activeSessionRoute: { runtimeProvider: 'yeaft', agentId: 'ag-earth', sessionId: 'sess-1' },
      sessionProjects: [],
      hasAgentCapability: (_aid, cap) => cap === 'session_scenes' || cap === 'session_scene_frontend',
      sessionModelSelectionFor: (sid, aid) => pendingModelMap[`${aid}\u001f${sid}`] || null,
      switchYeaftModel,
      updateYeaftSessionScene,
    });
    vi.stubGlobal('Pinia', {
      defineStore: () => () => ({}),
      useChatStore: () => drawerStore,
      useSessionsStore: () => ({
        get activeSessionId() { return drawerStore.yeaftActiveSessionFilter; },
        sessionById: (sid, aid) => (aid === 'ag-earth' ? (sessionsMap[sid] || null) : null),
      }),
      useVpStore: () => ({}),
    });

    const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');
    wrapper = mount(CosmosConversationDrawer, {
      attachTo: document.body,
      props: {
        agent: {
          id: 'ag-earth',
          name: 'Earth',
          online: true,
          sessions: [
            { id: 'sess-1', agentId: 'ag-earth', runtimeProvider: 'yeaft', title: 'Session One', status: 'idle', updatedLabel: 'now' },
            { id: 'sess-2', agentId: 'ag-earth', runtimeProvider: 'yeaft', title: 'Session Two', status: 'idle', updatedLabel: 'now' },
          ],
        },
        planetId: 'earth',
      },
      global: {
        config: { globalProperties: { $t: tZh } },
        stubs: {
          MessageList: true,
          WorkbenchPanel: true,
          YeaftConversationOutline: true,
          ChatInput: { template: '<div><slot name="actions-end-before" /></div>' },
        },
      },
    });

    // Open tuning via ArrowDown on trigger -> focus moves into popover & roving tabindex has exactly 1 tabbable radio per group
    const triggerEl = wrapper.find('.cosmos-tune-trigger').element;
    triggerEl.focus();
    await wrapper.find('.cosmos-tune').trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(true);
    expect(wrapper.find('.cosmos-tune-popover').element.contains(document.activeElement)).toBe(true);
    const modelRadios = wrapper.findAll('.cosmos-tune-model-row');
    expect(modelRadios.filter((r) => r.attributes('tabindex') === '0')).toHaveLength(1);
    // Home on the already-checked first model preserves non-default effort and does NOT issue a Drawer write
    sessionsMap['sess-1'].config = { model: 'copilot/model-a', modelEffort: 'medium' };
    await flushPromises();
    const callsBeforeHome = modelCalls.length;
    await modelRadios[0].trigger('keydown', { key: 'Home' });
    await flushPromises();
    expect(document.activeElement).toBe(modelRadios[0].element);
    expect(modelCalls).toHaveLength(callsBeforeHome);
    expect(wrapper.vm.activeEffort).toBe('medium');

    // ArrowDown on the focused model radio moves focus, updates roving tabindex, AND immediately selects model-b
    // (WAI-ARIA APG standalone radiogroup: no click needed; first write is still pending!)
    await modelRadios[0].trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(document.activeElement).toBe(modelRadios[1].element);
    expect(modelRadios[1].attributes('tabindex')).toBe('0');
    expect(modelRadios[1].attributes('aria-checked')).toBe('true');
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0]).toMatchObject({ modelId: 'copilot/model-b', sessionId: 'sess-1' });
    const segButtons = wrapper.findAll('.cosmos-tune-seg');
    expect(segButtons.map((b) => b.text())).toEqual(['中', '超高', '最高']);
    // Click '最高' ('max') BEFORE first write settles -> second write MUST target 'copilot/model-b', NOT old 'copilot/model-a'
    await segButtons[2].trigger('click');
    await flushPromises();
    expect(modelCalls).toHaveLength(2);
    expect(modelCalls[1]).toMatchObject({ modelId: 'copilot/model-b', sessionId: 'sess-1', effort: 'max' });
    delete pendingModelMap['ag-earth\u001fsess-1'];
    sessionsMap['sess-1'].config = { model: 'copilot/model-b', modelEffort: 'max' };
    modelCalls[0].resolve({ ok: true, superseded: true });
    modelCalls[1].resolve({ ok: true, superseded: false });
    await flushPromises();

    // Deferred Drawer scene change: preserves focus while pending, guards arrow/click during pending,
    // and handles unconfirmed + late snapshot ack + rejection
    const frontendChip = wrapper.findAll('.cosmos-tune-chip').find((c) => c.text() === '前端开发');
    frontendChip.element.focus();
    await frontendChip.trigger('click');
    await flushPromises();
    expect(sceneCalls).toHaveLength(1);
    expect(frontendChip.attributes('aria-busy')).toBe('true');
    expect(frontendChip.attributes('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(frontendChip.element); // focus NEVER drops to body!
    // Arrow navigation and clicks during pending scene write must NOT fire a duplicate scene update
    await frontendChip.trigger('keydown', { key: 'ArrowRight' });
    const writingChip = wrapper.findAll('.cosmos-tune-chip').find((c) => c.text() === '写作');
    await writingChip.trigger('click');
    expect(sceneCalls).toHaveLength(1);
    // Unconfirmed response shows error; late snapshot confirmation clears it
    sceneCalls[0].resolve({ ok: false, error: { code: 'scene_unconfirmed' } });
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-error').exists()).toBe(true);
    sessionsMap['sess-1'].sceneId = 'frontend';
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-error').exists()).toBe(false);

    // Rejection shows updateError
    await writingChip.trigger('click');
    await flushPromises();
    expect(sceneCalls).toHaveLength(2);
    sceneCalls[1].reject(new Error('network fail'));
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-error').exists()).toBe(true);

    // Stale completion after switching session MUST NOT pollute sess-2
    const softwareChip = wrapper.findAll('.cosmos-tune-chip').find((c) => c.text() === '软件开发');
    await softwareChip.trigger('click');
    await flushPromises();
    expect(sceneCalls).toHaveLength(3);
    drawerStore.yeaftActiveSessionFilter = 'sess-2';
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(false);
    sceneCalls[2].resolve({ ok: false, error: { code: 'failed' } });
    await flushPromises();
    await wrapper.find('.cosmos-tune-trigger').trigger('click');
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-error').exists()).toBe(false);

    // Workbench active makes .cosmos-drawer-chat inert, blocks keyboard reopening, and does NOT steal Escape
    drawerStore.workbenchExpanded = true;
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(false);
    expect(wrapper.find('.cosmos-drawer-chat').attributes('inert')).toBeDefined();
    expect(wrapper.find('.cosmos-drawer-chat').attributes('aria-hidden')).toBe('true');
    expect(wrapper.find('.cosmos-tune-trigger').attributes('disabled')).toBeDefined();
    await wrapper.find('.cosmos-tune').trigger('keydown', { key: 'ArrowDown' });
    await wrapper.find('.cosmos-tune-trigger').trigger('click');
    await flushPromises();
    expect(wrapper.find('.cosmos-tune-popover').exists()).toBe(false);
    const wbEsc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    document.dispatchEvent(wbEsc);
    expect(wbEsc.defaultPrevented).toBe(false);

    // Unresolved session (activeGroup === null) disables model/effort writes cleanly
    drawerStore.workbenchExpanded = false;
    drawerStore.yeaftActiveSessionFilter = 'sess-unresolved';
    await flushPromises();
    const beforeCalls = switchYeaftModel.mock.calls.length;
    wrapper.vm.selectModel('copilot/model-b', 'max');
    await flushPromises();
    expect(switchYeaftModel.mock.calls.length).toBe(beforeCalls);
    wrapper.unmount();

    // 3. visualViewport-only shrink (mobile soft keyboard keeping fixed layout anchor below visible bottom)
    //    must switch to the viewport-contained fallback so both popover edges stay strictly inside visualViewport.
    const { default: CosmosComposerTuning } = await import('../../web/components/cosmos/CosmosComposerTuning.js');
    const anchorHost = document.createElement('div');
    anchorHost.className = 'cosmos-quick-composer';
    anchorHost.getBoundingClientRect = () => ({ left: 20, top: 680, width: 320, height: 140, right: 340, bottom: 820 });
    document.body.appendChild(anchorHost);
    const prevVV = window.visualViewport;
    const vvMock = {
      offsetTop: 0,
      height: 360,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(window, 'visualViewport', { value: vvMock, configurable: true });
    try {
      wrapper = mount(CosmosComposerTuning, {
        attachTo: anchorHost,
        props: {
          modelRows: [
            { modelRef: 'copilot/model-a', label: 'model-a', model: { id: 'model-a', provider: 'copilot' } },
            { modelRef: 'copilot/model-b', label: 'model-b', model: { id: 'model-b', provider: 'copilot' } },
          ],
          activeModel: 'copilot/model-a',
          activeModelLabel: 'model-a',
          effortOptions: ['medium', 'high'],
          activeEffort: 'high',
        },
        global: { config: { globalProperties: { $t: tZh } } },
      });
      await wrapper.find('.cosmos-tune-trigger').trigger('click');
      await flushPromises();
      wrapper.vm.updatePopoverBounds();
      await flushPromises();
      const popEl = wrapper.find('.cosmos-tune-popover').element;
      expect(popEl.style.bottom).toBe('auto');
      const topPx = Number.parseFloat(popEl.style.top);
      const maxHPx = Number.parseFloat(popEl.style.maxHeight);
      const renderedTop = 680 + topPx;
      expect(renderedTop).toBeGreaterThanOrEqual(0);
      expect(renderedTop).toBeLessThanOrEqual(20);
      expect(renderedTop + maxHPx).toBeLessThanOrEqual(vvMock.height);

      // Home on the already-checked first model in Quick Composer preserves custom effort ('high') and emits nothing
      const firstRow = wrapper.findAll('.cosmos-tune-model-row')[0];
      firstRow.element.focus();
      await firstRow.trigger('keydown', { key: 'Home' });
      await flushPromises();
      expect(wrapper.emitted('select-model')).toBeUndefined();
      expect(wrapper.props('activeEffort')).toBe('high');
    } finally {
      wrapper?.unmount();
      wrapper = null;
      Object.defineProperty(window, 'visualViewport', { value: prevVV, configurable: true });
      anchorHost.remove();
    }
  });

  it('enforces WebGL event shader/particle orientation parity, async parallel compile failure fallback, non-leaking event textures, shockwave parallax, timeline a11y & cold-cache Mermaid drain', async () => {
    vi.stubGlobal('Vue', Vue);
    const { getEventFrag } = await import('../../web/cosmos/shaders-events.js');
    const { fillEventGpuParticles } = await import('../../web/cosmos/events-renderer.js');
    const { default: CosmosEventsOverlay } = await import('../../web/components/cosmos/CosmosEventsOverlay.js');
    const { renderMermaidIn, resetMermaidForTests } = await import('../../web/utils/markdown.js');

    // 1. All 8 modular event fragment shaders use strictly ascending GLSL ES 1.00 smoothstep / sstepDown
    for (let t = 0; t < 8; t++) {
      const src = getEventFrag(t);
      expect(src).toContain('sstepDown');
      // Check no literal numeric descending smoothstep(hi, lo, x)
      const numericSmoothsteps = [...src.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g)];
      for (const m of numericSmoothsteps) {
        expect(Number(m[1]), `Event ${t} descending smoothstep(${m[1]}, ${m[2]})`).toBeLessThan(Number(m[2]));
      }
    }

    // 2. GPU event particles align pixel-for-pixel with EVENT_VERT (Y-up) + GLSL rot2(uAngle)
    const buf = new Float32Array(520 * 7);
    // Gamma-Ray Burst (uAngle = -0.52): shader beam runs along (cos(-0.52), -sin(-0.52)) = (+0.868, +0.497) in Y-down
    // so particles with dx > 0 MUST have dy > 0 (same quadrant as shader beam, NOT counter-angled X!)
    const grbCount = fillEventGpuParticles(buf, {
      eventType: 5, x: 500, y: 400, eventRadiusPx: 200, progress: 0.45, elapsed: 9.0, alpha: 1.0, angle: -0.52, seed: 0.3,
    }, 1000, 800, 1.0, 1.0);
    expect(grbCount).toBeGreaterThan(50);
    let grbAligned = 0;
    for (let i = 0; i < grbCount; i++) {
      const dx = buf[i * 7] - 500;
      const dy = buf[i * 7 + 1] - 400;
      if (Math.hypot(dx, dy) > 40 && dx * dy > 0) grbAligned++;
    }
    expect(grbAligned / grbCount).toBeGreaterThan(0.7);

    // Stellar Superflare (Event 4, uAngle = -0.58): shader uses rot2(-uAngle) -> erupts upper-right (dx > 0, dy < 0 in Y-down)
    const flareCount = fillEventGpuParticles(buf, {
      eventType: 4, x: 500, y: 400, eventRadiusPx: 200, sunRadiusPx: 70, progress: 0.45, elapsed: 8.0, alpha: 1.0, angle: -0.58, seed: 0.2,
    }, 1000, 800, 1.0, 1.0);
    expect(flareCount).toBeGreaterThan(50);
    let flareUpperRight = 0;
    for (let i = 0; i < flareCount; i++) {
      const dx = buf[i * 7] - 500;
      const dy = buf[i * 7 + 1] - 400;
      if (dx > 0 && dy < 0) flareUpperRight++;
    }
    expect(flareUpperRight / flareCount).toBeGreaterThan(0.65);

    // Comet Breakup (Event 7, uAngle = 0): shader ionDir = (-0.94, +0.34) in Y-up -> trails up-left (dx < 0, dy < 0 in Y-down)
    const cometCount = fillEventGpuParticles(buf, {
      eventType: 7, x: 500, y: 400, eventRadiusPx: 200, progress: 0.48, elapsed: 9.0, alpha: 1.0, angle: 0, seed: 0.5,
    }, 1000, 800, 1.0, 1.0);
    expect(cometCount).toBeGreaterThan(50);
    let cometUpLeft = 0;
    for (let i = 0; i < cometCount; i++) {
      const dx = buf[i * 7] - 500;
      const dy = buf[i * 7 + 1] - 400;
      if (dx < 0 && dy < 0) cometUpLeft++;
    }
    expect(cometUpLeft / cometCount).toBeGreaterThan(0.6);

    // 3. Shockwave epicenter tracks camRot/parallax identically to computeEventFrame (while observing) & focusActiveCosmicEvent rewinds >84%
    const simSw = createCosmicEventState({ autoEnabled: true, autoZoom: false, rng: () => 0.4 });
    startCosmicEvent(simSw, 'supernova', { observe: true, rng: () => 0.4 });
    simSw.active.elapsed = simSw.active.duration * 0.5;
    simSw.focusProgress = 0.6;
    const camRot = { x: 0.45, y: -0.25 };
    const parallax = { x: 0.6, y: -0.4 };
    const evFrame = computeEventFrame(simSw, 1280, 720, 0, null, 1.0, camRot, parallax);
    const sw = getEventShockWave(simSw, 1280, 720, 0, null, 1.0, camRot, parallax);
    const expectedSwX = (evFrame.x / 1280 - 0.5) * (1280 / 720);
    const expectedSwY = 0.5 - evFrame.y / 720;
    expect(sw[0]).toBeCloseTo(expectedSwX, 5);
    expect(sw[1]).toBeCloseTo(expectedSwY, 5);

    simSw.active.elapsed = simSw.active.duration * 0.90;
    focusActiveCosmicEvent(simSw);
    expect(simSw.active.elapsed / simSw.active.duration).toBeCloseTo(0.14, 3);

    // 4. KHR_parallel_shader_compile: async polling -> fatal link failure notifies onFatalError & sets isFailed()
    const COMPLETION_STATUS_KHR = 0x91b1;
    let compileDone = false;
    let linkOk = false;
    const disabledAttribs = [];
    const makeParallelGl = (succeedLink) => {
      compileDone = false;
      linkOk = succeedLink;
      return {
        VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
        ARRAY_BUFFER: 5, STATIC_DRAW: 6, DYNAMIC_DRAW: 7, TEXTURE_2D: 8,
        RGBA: 9, UNSIGNED_BYTE: 10, LINEAR: 11, LINEAR_MIPMAP_LINEAR: 12,
        TEXTURE_MIN_FILTER: 13, TEXTURE_MAG_FILTER: 14, TEXTURE_WRAP_S: 15, TEXTURE_WRAP_T: 16,
        REPEAT: 17, CLAMP_TO_EDGE: 18, BLEND: 19, ONE: 20, ONE_MINUS_SRC_ALPHA: 21,
        TRIANGLES: 22, POINTS: 23, FLOAT: 24, TEXTURE0: 25, COLOR_BUFFER_BIT: 26,
        createShader: () => ({}),
        shaderSource: () => {},
        compileShader: () => {},
        deleteShader: () => {},
        createProgram: () => ({}),
        attachShader: () => {},
        bindAttribLocation: () => {},
        linkProgram: () => {},
        getProgramParameter: (_p, param) => (param === COMPLETION_STATUS_KHR ? compileDone : linkOk),
        getProgramInfoLog: () => 'mock link error',
        getShaderInfoLog: () => '',
        deleteProgram: () => {},
        createBuffer: () => ({}),
        bindBuffer: () => {},
        bufferData: () => {},
        deleteBuffer: () => {},
        createTexture: () => ({}),
        bindTexture: () => {},
        texImage2D: () => {},
        texParameteri: () => {},
        deleteTexture: () => {},
        getAttribLocation: (_p, name) => (name === 'aPosPx' ? 0 : name === 'aSize' ? 1 : 2),
        getUniformLocation: () => ({}),
        useProgram: () => {},
        enable: () => {},
        disable: () => {},
        blendFunc: () => {},
        enableVertexAttribArray: () => {},
        disableVertexAttribArray: (loc) => disabledAttribs.push(loc),
        vertexAttribPointer: () => {},
        viewport: () => {},
        clearColor: () => {},
        clear: () => {},
        activeTexture: () => {},
        uniform1i: () => {},
        uniform1f: () => {},
        uniform2f: () => {},
        uniform3f: () => {},
        uniform4f: () => {},
        drawArrays: () => {},
        getParameter: () => 'Mock GPU',
        getExtension: (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null),
        isContextLost: () => false,
      };
    };

    const mkCanvas = (mockGl) => ({
      width: 0, height: 0, clientWidth: 640, clientHeight: 360,
      getContext: (k) => (k === 'webgl' ? mockGl : null),
      addEventListener: () => {}, removeEventListener: () => {},
    });
    const mkHud = () => ({ width: 0, height: 0, getContext: () => ({ setTransform: () => {}, clearRect: () => {} }) });

    // Re-entrant onFatalError that synchronously destroys and nulls the engine (matching CosmosPage.js)
    // must NOT throw or run post-destroy gl.clear() / hudDraw() calls.
    let clearCount = 0;
    const failGl = makeParallelGl(false);
    failGl.clear = () => { clearCount += 1; };
    let failEngine = null;
    const reentrantFatal = vi.fn(() => {
      failEngine?.destroy();
      failEngine = null;
    });
    failEngine = createCosmosEngine(mkCanvas(failGl), mkHud(), { onFatalError: reentrantFatal });
    expect(failEngine.isWebGL).toBe(true);
    expect(failEngine.isFailed()).toBe(false);
    // Frame 1: still compiling in background -> clears once, no fatal error yet
    const hud1 = vi.fn();
    failEngine.renderFrame({ hudDraw: hud1 });
    expect(reentrantFatal).not.toHaveBeenCalled();
    expect(clearCount).toBe(1);
    expect(hud1).toHaveBeenCalledTimes(1);
    // Frame 2: compile finishes with link failure -> fires reentrantFatal once, destroys engine, skips post-destroy clear/hudDraw
    compileDone = true;
    const hud2 = vi.fn();
    failEngine.renderFrame({ hudDraw: hud2 });
    expect(reentrantFatal).toHaveBeenCalledTimes(1);
    expect(failEngine).toBeNull();
    expect(clearCount).toBe(1);
    expect(hud2).not.toHaveBeenCalled();

    // Sync boot link failure (no parallel ext) falls back to 2D without prematurely firing onFatalError
    const syncFailGl = makeParallelGl(false);
    syncFailGl.getExtension = () => null;
    const syncFatalSpy = vi.fn();
    const syncFallback = createCosmosEngine(mkCanvas(syncFailGl), mkHud(), { onFatalError: syncFatalSpy });
    expect(syncFallback.mode).toBe('2d');
    expect(syncFatalSpy).not.toHaveBeenCalled();
    syncFallback.destroy();

    // Multi-frame drawCosmicEvent must disable aPosPx after drawParticles and request/upload nebula at most once
    disabledAttribs.length = 0;
    __resetCosmosTextureCacheForTests();
    const origImage = globalThis.Image;
    const spawnedNebulaImgs = [];
    class TrackedImage {
      constructor() { this.naturalWidth = 512; this.naturalHeight = 512; this._src = ''; }
      set src(v) { this._src = v; if (v.includes('veil_nebula.webp')) spawnedNebulaImgs.push(this); }
      get src() { return this._src; }
    }
    globalThis.Image = TrackedImage;
    let nebulaUploads = 0;
    const okGl = makeParallelGl(true);
    okGl.texImage2D = (_t, _l, _i, _w, _h, _b) => {
      if (_b instanceof TrackedImage && _b.src.includes('veil_nebula.webp')) nebulaUploads += 1;
    };
    let okEngine = null;
    try {
      okEngine = createCosmosEngine(mkCanvas(okGl), mkHud());
      compileDone = true;
      const sampleFrame = {
        time: 1, realTime: 1, scaleLog: 13,
        parallax: { x: 0, y: 0 }, camRot: { x: 0, y: 0 }, warp: 0, fovZoom: 1,
        shockWave: [0, 0, 0, 0], eventLens: [0, 0, 0, 0], eventAmbient: [0, 0, 0, 0],
        skyBright: 1, starDensity: 1,
        bhParams: { x: 0, y: 0, radius: 0.017, strength: 0.9 },
        galParams: { x: 0.4, y: -0.35, radius: 0.09, alpha: 0.7, tilt: 0.5 },
        webParams: { x: -0.4, y: -0.35, radius: 0.08, alpha: 0.5 },
        particleData: new Float32Array(2 * 7), particleCount: 2,
        eventDraw: {
          id: 'supernova', eventType: 0, layer: 'deep',
          x: 320, y: 180, eventRadiusPx: 80, quadRadiusPx: 196, sunRadiusPx: 27,
          progress: 0.45, elapsed: 9, alpha: 0.9, obsBlend: 0, distNorm: 4, angle: 0.2, seed: 0.4,
        },
        eventParticleData: new Float32Array(3 * 7), eventParticleCount: 3,
        solarBodies: [], solarAlpha: 1, hudDraw: vi.fn(),
      };
      okEngine.renderFrame(sampleFrame);
      okEngine.renderFrame(sampleFrame);
      okEngine.renderFrame(sampleFrame);
      expect(spawnedNebulaImgs).toHaveLength(1);
      spawnedNebulaImgs[0].onload();
      okEngine.renderFrame(sampleFrame);
      okEngine.renderFrame(sampleFrame);
      expect(nebulaUploads).toBe(1);
      expect(disabledAttribs).toContain(0);
      expect(disabledAttribs).toContain(1);
      expect(disabledAttribs).toContain(2);
    } finally {
      okEngine?.destroy();
      globalThis.Image = origImage;
      __resetCosmosTextureCacheForTests();
    }

    // 5. CosmosEventsOverlay timeline APG keyboard nav, distinct zoom slider label & Watch forceObserve
    wrapper = mount(CosmosEventsOverlay, {
      props: {
        visible: true,
        autoEnabled: true,
        autoZoom: false,
        activeEvent: {
          def: COSMIC_EVENTS[0],
          location: { sector: 'ne', distanceLy: 1600 },
          elapsed: 10.5,
          duration: 21,
          paused: false,
          targetZoom: 1.55,
          observing: true,
          effDist: 1.1,
          ambientDist: 4.5,
        },
        nextEventIndex: 1,
        countdownSec: 45,
      },
      global: { config: { globalProperties: { $t: (k) => k } } },
    });
    const zoomSlider = wrapper.find('.cosmos-ewd-range');
    expect(zoomSlider.attributes('aria-label')).toBe('cosmos.events.zoomRange');
    const timeline = wrapper.find('.cosmos-ewd-timeline');
    expect(timeline.attributes('aria-valuetext')).toContain('50%');
    await timeline.trigger('keydown', { key: 'Home' });
    await timeline.trigger('keydown', { key: 'End' });
    await timeline.trigger('keydown', { key: 'PageUp' });
    const scrubs = wrapper.emitted('scrub').map((a) => a[0]);
    expect(scrubs[0]).toBeCloseTo(0.005, 3);
    expect(scrubs[1]).toBeCloseTo(0.99, 3);
    expect(scrubs[2]).toBeCloseTo(0.65, 2);
    wrapper.unmount();
    wrapper = null;

    // 6. Cold-cache Mermaid auto-drain: calling renderMermaidIn before mermaid loads renders once loaded
    resetMermaidForTests();
    const prevMermaid = globalThis.mermaid;
    delete globalThis.mermaid;
    const host = document.createElement('div');
    host.innerHTML = '<div class="code-block-wrapper"><pre><code class="language-mermaid">graph TD; A-->B;</code></pre></div>';
    document.body.appendChild(host);
    try {
      await renderMermaidIn(host);
      expect(host.querySelector('.mermaid-rendered')).toBeNull();
      const renderMock = vi.fn(async () => ({ svg: '<svg><g/></svg>' }));
      globalThis.mermaid = { initialize: vi.fn(), render: renderMock };
      window.dispatchEvent(new Event('load'));
      await flushPromises();
      expect(renderMock).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.mermaid-rendered')).not.toBeNull();
    } finally {
      host.remove();
      if (prevMermaid === undefined) delete globalThis.mermaid;
      else globalThis.mermaid = prevMermaid;
      resetMermaidForTests();
    }
  });
});

describe('Cosmos Drawer Waiting Suppression, Horizontal Drag Resize & Session Status', () => {
  let prevVue;
  let prevPinia;
  let wrapper;

  beforeEach(() => {
    prevVue = globalThis.Vue;
    prevPinia = globalThis.Pinia;
    globalThis.Vue = Vue;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    globalThis.Vue = prevVue;
    globalThis.Pinia = prevPinia;
  });

  it('clamps and persists custom Cosmos drawer widths cleanly across viewports', () => {
    const storage = createMemoryStorage();
    expect(loadCosmosDrawerWidth(storage)).toBeNull();
    expect(clampCosmosDrawerWidth(120, 1440)).toBe(COSMOS_DRAWER_WIDTH.min);
    expect(clampCosmosDrawerWidth(2000, 1440)).toBe(1440 - COSMOS_DRAWER_WIDTH.minRemaining);
    expect(clampCosmosDrawerWidth(2000, 2000)).toBe(COSMOS_DRAWER_WIDTH.max);
    expect(saveCosmosDrawerWidth(820, storage)).toBe(820);
    expect(loadCosmosDrawerWidth(storage)).toBe(820);
    expect(saveCosmosDrawerWidth(null, storage)).toBeNull();
    expect(loadCosmosDrawerWidth(storage)).toBeNull();
  });

  it('removes header create-session icon, suppresses MessageList waiting animations, supports horizontal resize, and integrates Session Status overlay/docked modes', async () => {
    const stopYeaftTurn = vi.fn();
    const setYeaftTurnPaused = vi.fn(() => true);
    const cancelYeaftTask = vi.fn();
    const toggleWorkbench = vi.fn(() => { drawerStore.workbenchExpanded = !drawerStore.workbenchExpanded; });

    const activeSession = Vue.reactive({
      id: 'sess-1',
      name: 'Atmospheric Drawer',
      agentId: 'ag-1',
      sceneId: 'frontend',
      announcement: 'Stay weightless',
      roster: [{ id: 'vp-1' }],
    });

    const drawerStore = Vue.reactive({
      connectionState: 'connected',
      chatHistoryConnectionGeneration: 1,
      currentView: 'yeaft',
      currentAgent: 'ag-1',
      yeaftActiveSessionFilter: 'sess-1',
      yeaftConversationId: 'yeaft_ag-1',
      yeaftConversationIdsByAgent: { 'ag-1': 'yeaft_ag-1' },
      activeSessionRoute: { agentId: 'ag-1', sessionId: 'sess-1' },
      workbenchExpanded: false,
      agents: [{ id: 'ag-1', name: 'server', online: true, capabilities: ['session_scenes', 'session_scene_frontend', 'session_turn_pause'] }],
      llmConfig: {
        'ag-1': { agentConfig: { primaryModel: 'copilot/gemini-4-neon', defaultEffort: 'high', availableModels: [] } },
      },
      yeaftAvailableModels: [],
      yeaftModel: 'copilot/gemini-4-neon',
      yeaftModelEffort: 'high',
      yeaftSessionTurnsBySession: {
        'ag-1\u001fsess-1': {
          connectionGeneration: 1,
          conversationId: 'yeaft_ag-1',
          turns: [{
            userTurnId: 'ut-1',
            userMessageId: 'u-1',
            state: 'running',
            canPause: true,
            startedAt: Date.now() - 8000,
            executions: [{ vpId: 'vp-1', turnId: 't-1', threadId: 'th-1', state: 'running' }],
          }],
        },
      },
      activeVpTurns: {
        'ag-1\u001ft-1': {
          agentId: 'ag-1',
          sessionId: 'sess-1',
          vpId: 'vp-1',
          turnId: 't-1',
          threadId: 'th-1',
          userTurnId: 'ut-1',
          conversationId: 'yeaft_ag-1',
          connectionGeneration: 1,
          startedAt: Date.now() - 8000,
        },
      },
      vpStatuses: {},
      yeaftActiveTasksBySession: {
        'ag-1\u001fsess-1': {
          'bg-1': { id: 'bg-1', agentId: 'ag-1', sessionId: 'sess-1', kind: 'sub_agent', status: 'running', title: 'reviewer', startedAt: new Date().toISOString() },
          'bg-done': { id: 'bg-done', agentId: 'ag-1', sessionId: 'sess-1', kind: 'shell', status: 'completed', title: 'old' },
        },
      },
      yeaftStoppingTasksById: {},
      messagesMap: { 'yeaft_ag-1': [] },
      sessionProjects: [],
      yeaftTurnDeleteHistoryBySession: {},
      yeaftHistorySearchState: { results: [], loading: false, hasMore: false, error: null },
      getYeaftHistoryOutlineState: () => ({ results: [], loading: false, hasMore: false, error: null }),
      isYeaftSessionProcessing: () => true,
      hasAgentCapability: () => true,
      sessionModelSelectionFor: () => null,
      pendingSessionSceneSelectionFor: () => '',
      toggleWorkbench,
      stopYeaftTurn,
      setYeaftTurnPaused,
      cancelYeaftTask,
    });

    const sessionsStore = {
      activeSessionId: 'sess-1',
      sessionList: [activeSession],
      sessionById: (id, aid) => (id === 'sess-1' && aid === 'ag-1' ? activeSession : null),
    };
    globalThis.Pinia = {
      useChatStore: () => drawerStore,
      useSessionsStore: () => sessionsStore,
    };

    const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');
    const MessageListStub = {
      name: 'MessageList',
      props: ['hideSpeakerIdentity', 'hideWaitingAnimation', 'toolsInStatus', 'liveExecutionKeys', 'sessionActivity'],
      template: '<div class="message-list-stub" />',
    };
    const VpTimelinePaneStub = {
      name: 'VpTimelinePane',
      props: ['rows', 'toolsByExecution', 'visible', 'tasks', 'announcementText', 'stoppingTasksById'],
      emits: ['stop-turn', 'toggle-pause-turn', 'edit-announcement', 'cancel-task', 'close'],
      template: '<aside class="vp-timeline-stub"><button class="yeaft-session-status-close" @click="$emit(\'close\')">x</button></aside>',
    };
    const ChatInputStub = {
      name: 'ChatInput',
      template: '<div class="chat-input-stub"><slot name="actions-end-before" /></div>',
    };

    wrapper = mount(CosmosConversationDrawer, {
      props: {
        agent: { id: 'ag-1', name: 'server', online: true, sessions: [{ id: 'sess-1', agentId: 'ag-1', runtimeProvider: 'yeaft', title: 'Atmospheric Drawer', status: 'running' }] },
        planetId: 'jupiter',
        drawerWidth: 460,
        minDrawerWidth: 340,
        maxDrawerWidth: 1100,
        viewportWidth: 1440,
      },
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          MessageList: MessageListStub,
          VpTimelinePane: VpTimelinePaneStub,
          ChatInput: ChatInputStub,
          WorkbenchPanel: { template: '<div class="wb-stub" />' },
          YeaftConversationOutline: true,
          ScheduledTaskBar: true,
        },
      },
    });
    await flushPromises();

    // 1. Header has NO create-session icon, HAS Session Status toggle with live indicator dot
    expect(wrapper.find('button[aria-label="cosmos.panel.newSession"]').exists()).toBe(false);
    const statusToggle = wrapper.find('.cosmos-session-status-btn');
    expect(statusToggle.exists()).toBe(true);
    expect(statusToggle.classes()).toContain('has-live');

    // 2. MessageList receives hideWaitingAnimation=true AND real object-wired sessionActivity + liveExecutionKeys
    const msgList = wrapper.findComponent(MessageListStub);
    expect(msgList.props('hideWaitingAnimation')).toBe(true);
    expect(msgList.props('sessionActivity')).toHaveLength(1);
    expect(msgList.props('sessionActivity')[0].userTurnId).toBe('ut-1');
    expect(msgList.props('liveExecutionKeys').size).toBe(1);

    // 3. No live Session Status strip renders above the composer; clicking the header toggle opens overlay Session Status
    expect(wrapper.find('.cosmos-status-strip').exists()).toBe(false);
    await statusToggle.trigger('click');
    await flushPromises();
    expect(wrapper.find('.cosmos-status-strip').exists()).toBe(false);
    expect(wrapper.find('.cosmos-status-host').classes()).toContain('is-overlay');
    expect(wrapper.find('.cosmos-drawer-chat').attributes('inert')).toBeDefined();

    // Real tasks (running only) and announcement flow into VpTimelinePane
    const timeline = wrapper.findComponent(VpTimelinePaneStub);
    expect(timeline.props('tasks')).toHaveLength(1);
    expect(timeline.props('tasks')[0].id).toBe('bg-1');
    expect(timeline.props('announcementText')).toBe('Stay weightless');

    // Actions emit cleanly to store / parent
    timeline.vm.$emit('stop-turn', msgList.props('sessionActivity')[0]);
    expect(stopYeaftTurn).toHaveBeenCalledTimes(1);
    timeline.vm.$emit('toggle-pause-turn', { agentId: 'ag-1', sessionId: 'sess-1', userTurnId: 'ut-1', paused: true });
    expect(setYeaftTurnPaused).toHaveBeenCalledWith({
      userTurnId: 'ut-1',
      sessionId: 'sess-1',
      agentId: 'ag-1',
      paused: true,
    });
    timeline.vm.$emit('cancel-task', timeline.props('tasks')[0]);
    expect(cancelYeaftTask).toHaveBeenCalledWith({ agentId: 'ag-1', sessionId: 'sess-1', taskId: 'bg-1' });
    timeline.vm.$emit('edit-announcement');
    expect(wrapper.emitted('open-session-settings')?.[0]?.[0]).toEqual({
      sessionId: 'sess-1',
      agentId: 'ag-1',
      section: 'session',
    });

    // 4. Widening drawer >= 780px switches Session Status to side-by-side docked mode (chat no longer inert)
    await wrapper.setProps({ drawerWidth: 840 });
    await flushPromises();
    expect(wrapper.find('.cosmos-status-host').classes()).toContain('is-docked');
    expect(wrapper.find('.cosmos-drawer-chat').attributes('inert')).toBeUndefined();

    // 5. Mutual exclusivity: opening Workbench closes Session Status, and closing Workbench never shows a composer status strip
    drawerStore.workbenchExpanded = true;
    await flushPromises();
    expect(wrapper.vm.sessionStatusOpen).toBe(false);
    expect(wrapper.find('.cosmos-status-strip').exists()).toBe(false);
    drawerStore.workbenchExpanded = false;
    await flushPromises();
    expect(wrapper.find('.cosmos-status-strip').exists()).toBe(false);

    // 5b. Multi-VP sessions (roster.length > 1) still expose live tool details in Session Status,
    //     openSessionStatus closes inline outline search, and openSearch closes overlay Session Status.
    const { recordLiveSessionTool } = await import('../../web/stores/helpers/session-tool-details.js');
    activeSession.roster = [{ id: 'vp-1' }, { id: 'vp-2' }];
    recordLiveSessionTool(
      drawerStore,
      { agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 'sess-1', vpId: 'vp-1', turnId: 't-1', threadId: 'th-1' },
      { toolId: 'tl-1', toolName: 'FileRead', toolInput: { file_path: 'a.js' }, startTime: Date.now() },
    );
    drawerStore.searchYeaftHistory = vi.fn();
    await wrapper.setProps({ drawerWidth: 460 });
    await flushPromises();
    wrapper.vm.toggleSearch();
    await flushPromises();
    expect(wrapper.vm.searchOpen).toBe(true);
    wrapper.vm.openSessionStatus();
    await flushPromises();
    expect(wrapper.vm.searchOpen).toBe(false);
    expect(wrapper.vm.sessionStatusOpen).toBe(true);
    expect(wrapper.findComponent(VpTimelinePaneStub).props('toolsByExecution').size).toBe(1);
    wrapper.vm.toggleSearch();
    await flushPromises();
    expect(wrapper.vm.searchOpen).toBe(true);
    expect(wrapper.vm.sessionStatusOpen).toBe(false);
    wrapper.vm.closeSearch();
    await flushPromises();

    // 5c. Non-live error rows mark the header status button without rendering any composer status strip
    drawerStore.yeaftSessionTurnsBySession['ag-1\u001fsess-1'].turns = [];
    drawerStore.activeVpTurns = {};
    drawerStore.vpStatuses = {
      'vp-1': {
        vpId: 'vp-1',
        agentId: 'ag-1',
        sessionId: 'sess-1',
        conversationId: 'yeaft_ag-1',
        connectionGeneration: 1,
        state: 'error',
        error: { message: 'boom', turnId: 't-err', at: Date.now() },
      },
    };
    await flushPromises();
    expect(wrapper.vm.hasSessionActivityError).toBe(true);
    expect(wrapper.vm.sessionActivity[0]?.status).toBe('error');
    expect(statusToggle.classes()).toContain('has-error');
    expect(wrapper.find('.cosmos-status-strip').exists()).toBe(false);

    // 6. Horizontal resize handle:
    //    - Plain 0px click must NOT emit resize-start / resize-end
    //    - Pointer drag over window works even when setPointerCapture throws, and cleans up on pointercancel & blur
    //    - Keyboard ArrowLeft/ArrowRight/Home/End and dblclick reset work cleanly
    await wrapper.setProps({ drawerWidth: 840 });
    await flushPromises();
    const handle = wrapper.find('.cosmos-drawer-resize-handle');
    expect(handle.attributes('role')).toBe('separator');
    expect(Number(handle.attributes('aria-valuenow'))).toBeLessThanOrEqual(Number(handle.attributes('aria-valuemax')));

    handle.element.setPointerCapture = () => { throw new Error('unsupported'); };
    await handle.trigger('pointerdown', { isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 7, clientX: 600 });
    await handle.trigger('pointerup', { pointerId: 7, clientX: 600 });
    await flushPromises();
    expect(wrapper.emitted('resize-start')).toBeUndefined();
    expect(wrapper.emitted('resize-end')).toBeUndefined();

    await handle.trigger('pointerdown', { isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 8, clientX: 600 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 8, clientX: 540 }));
    await flushPromises();
    expect(wrapper.emitted('resize-start')).toHaveLength(1);
    expect(wrapper.emitted('resize')?.at(-1)?.[0]).toBe(900);
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');
    expect(document.body.style.getPropertyValue('-webkit-user-select')).toBe('none');
    window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 8 }));
    await flushPromises();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.getPropertyValue('-webkit-user-select')).toBe('');
    expect(wrapper.emitted('resize-end')).toHaveLength(1);

    // Window blur during active drag also cleans up cursor/userSelect
    await handle.trigger('pointerdown', { isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 9, clientX: 600 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 9, clientX: 560 }));
    await flushPromises();
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');
    window.dispatchEvent(new Event('blur'));
    await flushPromises();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.getPropertyValue('-webkit-user-select')).toBe('');

    await handle.trigger('keydown', { key: 'ArrowLeft' });
    expect(wrapper.emitted('resize')?.at(-1)?.[0]).toBe(864);
    await handle.trigger('keydown', { key: 'ArrowRight', shiftKey: true });
    expect(wrapper.emitted('resize')?.at(-1)?.[0]).toBe(776);
    await handle.trigger('keydown', { key: 'End' });
    expect(wrapper.emitted('resize')?.at(-1)?.[0]).toBe(1100);
    await handle.trigger('keydown', { key: 'Home' });
    expect(wrapper.emitted('resize-reset')).toHaveLength(1);
    await handle.trigger('dblclick');
    expect(wrapper.emitted('resize-reset')).toHaveLength(2);

    // 7. Empty state emits open-quick-composer (no create-session button)
    drawerStore.yeaftActiveSessionFilter = '';
    sessionsStore.activeSessionId = '';
    await flushPromises();
    const cta = wrapper.find('.cosmos-drawer-cta');
    expect(cta.exists()).toBe(true);
    await cta.trigger('click');
    expect(wrapper.emitted('open-quick-composer')?.[0]?.[0]).toBe('ag-1');
  });

  it('verifies real MessageList hideWaitingAnimation reactivity and CosmosPage Escape/maximize/widen boundaries', async () => {
    // 1. Real MessageList waiting-animation suppression & dynamic reactivity
    const msgStore = Vue.reactive({
      currentView: 'yeaft',
      currentAgent: 'ag-1',
      yeaftActiveSessionFilter: 'sess-1',
      currentConversation: 'yeaft_ag-1',
      activeConversationId: 'yeaft_ag-1',
      connectionState: 'connected',
      agents: [{ id: 'ag-1', online: true }],
      isProcessing: true,
      waitingAnimation: 'none',
      messages: [{ id: 'u1', type: 'user', content: 'hi', timestamp: 1 }],
      yeaftSessionTurns: [],
      yeaftSessionTurnsBySession: {},
      yeaftRetryableTurnsBySession: {},
      yeaftWaitingStagesBySession: {},
      yeaftWaitingFailuresBySession: {},
      isConversationConnecting: () => false,
    });
    globalThis.Pinia = {
      defineStore: () => () => ({}),
      useChatStore: () => msgStore,
      useSessionsStore: () => ({ activeSessionId: 'sess-1', sessionById: () => null, sessionList: [] }),
    };

    const { default: MessageList } = await import('../../web/components/MessageList.js');
    wrapper = mount(MessageList, {
      props: { hideWaitingAnimation: false, toolsInStatus: true },
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          AgentInstaller: true,
          MessageItem: true,
          AssistantTurn: true,
          VpTurnBlock: true,
          VpSpeakerHeader: true,
          ReflectionCard: true,
          SubAgentCard: true,
          UserTurnBlock: true,
          VirtualTranscript: { template: '<div class="vt-stub" />' },
          MessageBlock: true,
          ConcurrentUserTurns: true,
          SessionLaneWait: true,
        },
      },
    });
    await flushPromises();
    // Classic default (hideWaitingAnimation=false) renders .typing-indicator
    expect(wrapper.find('.typing-indicator').exists()).toBe(true);
    // Toggling hideWaitingAnimation -> true immediately removes .typing-indicator
    await wrapper.setProps({ hideWaitingAnimation: true });
    await flushPromises();
    expect(wrapper.find('.typing-indicator').exists()).toBe(false);
    // Dynamic toggle true -> false while still processing re-arms .typing-indicator
    await wrapper.setProps({ hideWaitingAnimation: false });
    await flushPromises();
    expect(wrapper.find('.typing-indicator').exists()).toBe(true);
    wrapper.unmount();
    wrapper = null;

    // 2. CosmosPage SessionSettingsModal Escape handoff, History-before-SessionStatus Escape precedence,
    //    workbenchMaximized alignment with drawerMaxWidth, and toggleWorkbenchWiden restore when custom >= wideDefault
    const closeHistorySpy = vi.fn();
    const closeStatusSpy = vi.fn();
    let historyIsOpen = true;
    let statusIsOpen = true;
    const pageStore = Vue.reactive({
      agents: [{ id: 'ag-1', name: 'server', online: true, workDir: '/srv', capabilities: [] }],
      currentAgent: 'ag-1',
      currentView: 'yeaft',
      workbenchExpanded: false,
      workbenchMaximized: false,
      sessionCatalog: [],
      sessionProjects: [],
      yeaftProcessingSessions: {},
      yeaftActiveTasksBySession: {},
      messagesMap: {},
      toggleWorkbenchMaximized() { this.workbenchMaximized = !this.workbenchMaximized; },
      toggleWorkbench() { this.workbenchExpanded = !this.workbenchExpanded; },
    });
    globalThis.Pinia = {
      defineStore: () => () => ({}),
      useChatStore: () => pageStore,
      useSessionsStore: () => ({ sessionList: [], activeSessionId: null, sessionById: () => null }),
    };

    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    try {
      wrapper = mount(CosmosPage, {
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: {
            CosmosQuickComposer: true,
            CosmosConversationDrawer: {
              template: '<div class="drawer-stub" />',
              methods: {
                isHistoryOpen: () => historyIsOpen,
                closeSessionSwitcher: () => { historyIsOpen = false; closeHistorySpy(); },
                isSearchOpen: () => false,
                closeSearch: () => {},
                isSessionStatusOpen: () => statusIsOpen,
                closeSessionStatus: () => { statusIsOpen = false; closeStatusSpy(); },
              },
            },
            CosmosConstantsPopover: true,
            CosmosEventsOverlay: true,
            SettingsPanel: true,
            AgentSettingsPanel: true,
            SessionSettingsModal: true,
          },
        },
      });
      await flushPromises();

      wrapper.vm.openSessionInDrawer('ag-1', { id: 'sess-1' });
      await flushPromises();

      // workbenchMaximized stays strictly within drawerMaxWidth (no jump / ARIA overflow)
      pageStore.workbenchExpanded = true;
      pageStore.workbenchMaximized = true;
      await flushPromises();
      expect(wrapper.vm.effectiveDrawerWidth).toBe(wrapper.vm.drawerMaxWidth);
      pageStore.workbenchMaximized = false;
      pageStore.workbenchExpanded = false;
      await flushPromises();

      // toggleWorkbenchWiden visibly restores width when customDrawerWidth >= wideDefault
      wrapper.vm.onDrawerResize(840);
      await flushPromises();
      expect(wrapper.vm.effectiveDrawerWidth).toBe(840);
      wrapper.vm.toggleWorkbenchWiden();
      await flushPromises();
      expect(wrapper.vm.effectiveDrawerWidth).toBeLessThan(600);

      // Escape with SessionSettingsModal open MUST NOT close it (SessionSettingsModal owns Escape & busy guards)
      wrapper.vm.openSessionSettings({ sessionId: 'sess-1', agentId: 'ag-1', section: 'session' });
      await flushPromises();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(wrapper.vm.sessionSettingsModal.open).toBe(true);
      wrapper.vm.closeSessionSettings();
      await flushPromises();

      // Escape closes topmost History switcher BEFORE docked Session Status
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(closeHistorySpy).toHaveBeenCalledTimes(1);
      expect(closeStatusSpy).toHaveBeenCalledTimes(0);

      // Next Escape closes Session Status while keeping drawer open
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(closeStatusSpy).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.drawerOpen).toBe(true);

      // Text selection guard: .cosmos-page root must NOT set static user-select:none;
      // stage orbiting applies transient .is-orbiting class and window blur clears it cleanly.
      const baseCss = readFileSync(resolve(process.cwd(), 'web/styles/cosmos/base.css'), 'utf8');
      const rootRuleMatch = baseCss.match(/\.cosmos-page\s*\{([^}]*)\}/);
      expect(rootRuleMatch).toBeTruthy();
      expect(rootRuleMatch[1]).not.toMatch(/user-select\s*:\s*none/i);
      expect(baseCss).toMatch(/\.cosmos-page\.is-orbiting[\s\S]*?user-select\s*:\s*none/i);
      expect(baseCss).not.toMatch(/\.cosmos-corner-dock[^{]*\{[^}]*user-select\s*:\s*none/i);
      expect(baseCss).toMatch(/\.cosmos-book-input\s*\{[^}]*-webkit-user-select\s*:\s*text/i);
      const glCanvas = wrapper.find('.cosmos-gl-canvas');
      await glCanvas.trigger('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 31, clientX: 200, clientY: 200 });
      await flushPromises();
      expect(wrapper.find('.cosmos-page').classes()).toContain('is-orbiting');
      window.dispatchEvent(new Event('blur'));
      await flushPromises();
      expect(wrapper.find('.cosmos-page').classes()).not.toContain('is-orbiting');
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: prevInnerWidth, configurable: true });
    }
  });

  it('supports staggered multi-event concurrency, distance-correlated slower flight, Keplerian orbits & Sun-only Black Hole zoom', async () => {
    // 1. Keplerian elliptical orbits (Sun at focus) & 11 3D natural moons
    const mercury = PLANETS.find((p) => p.id === 'mercury');
    const peri = keplerOrbitPoint(mercury, 0);
    const aph = keplerOrbitPoint(mercury, Math.PI);
    expect(Math.hypot(peri.x, peri.z, peri.y)).toBeLessThan(Math.hypot(aph.x, aph.z, aph.y));
    const pNow = keplerPos(mercury, 1.5);
    expect(Number.isFinite(pNow.x) && Number.isFinite(pNow.y) && Number.isFinite(pNow.z)).toBe(true);
    const totalMoons = PLANETS.reduce((sum, p) => sum + (p.moons?.length || 0), 0);
    expect(totalMoons).toBe(11);

    // 2. Distance-correlated slower S-curve flight: Mly > ly > AU
    const evAu = COSMIC_EVENTS.find((e) => e.id === 'comet-breakup');
    const evLy = COSMIC_EVENTS.find((e) => e.id === 'supernova');
    const evMly = COSMIC_EVENTS.find((e) => e.id === 'gamma-burst');
    const dAu = computeEventDistDepth(evAu, { depth: 0.5 });
    const dLy = computeEventDistDepth(evLy, { depth: 0.5 });
    const dMly = computeEventDistDepth(evMly, { depth: 0.5 });
    expect(dMly).toBeGreaterThan(dLy);
    expect(dLy).toBeGreaterThan(dAu);
    expect(computeEventFlightDuration(dMly, false)).toBeGreaterThan(computeEventFlightDuration(dLy, false));
    expect(computeEventFlightDuration(dLy, false)).toBeGreaterThan(computeEventFlightDuration(dAu, false));
    expect(computeEventFlightDuration(dMly, false)).toBeGreaterThanOrEqual(3.0);

    // Mid-flight warp energy is nonzero and scales with distance depth
    const simFlight = createCosmicEventState({ autoEnabled: true, autoZoom: false, rng: () => 0.5 });
    startCosmicEvent(simFlight, 'gamma-burst', { observe: true, rng: () => 0.5 });
    tickCosmicEvents(simFlight, 0.8, { showCountdown: true, autoEnabled: false, rng: () => 0.5 });
    // After 0.8s of a ~3.2s flight, we are still smoothly approaching (NOT snapped to 1.0!)
    expect(simFlight.focusProgress).toBeGreaterThan(0.02);
    expect(simFlight.focusProgress).toBeLessThan(0.5);
    expect(getFlightWarpEnergy(simFlight)).toBeGreaterThan(0.2);

    // 3. Multiple staggered concurrent cosmic events (independent lifecycles, distinct types & sky sectors)
    let seq = 0;
    const seqRng = () => {
      seq = (seq + 0.27) % 1;
      return seq;
    };
    const simMulti = createCosmicEventState({ autoEnabled: true, autoZoom: false, rng: seqRng });
    simMulti.countdown = 0.2;
    tickCosmicEvents(simMulti, 0.5, { showCountdown: true, autoEnabled: true, autoZoom: false, rng: seqRng });
    expect(simMulti.events.length).toBe(1);
    const firstEv = simMulti.events[0];
    // Staggered second event spawns naturally while first event is still unfolding!
    simMulti.countdown = 0.2;
    tickCosmicEvents(simMulti, 0.5, { showCountdown: true, autoEnabled: true, autoZoom: false, rng: seqRng });
    expect(simMulti.events.length).toBe(2);
    expect(simMulti.events[1].def.id).not.toBe(firstEv.def.id);
    expect(simMulti.events[1].location.sector).not.toBe(firstEv.location.sector);
    expect(simMulti.events[0].elapsed).toBeGreaterThan(simMulti.events[1].elapsed);

    // computeEventFrames returns both events & hitTestAmbientEvent hits each independently
    const frames = computeEventFrames(simMulti, 1440, 900, 0, null, 1.0);
    expect(frames.length).toBe(2);
    const hitSecond = hitTestAmbientEvent(frames, frames[1].x, frames[1].y);
    expect(hitSecond?.uid).toBe(frames[1].uid);

    // Focusing one concurrent event keeps the sibling event alive on the shared canvas
    focusCosmicEventByUid(simMulti, frames[0].uid);
    expect(simMulti.events.length).toBe(2);
    expect(simMulti.active?.uid).toBe(frames[0].uid);
    expect(simMulti.active?.observing).toBe(true);
    // Advance flight to arrival, then unfocus: sibling event[1] must NEVER teleport to center and Solar pan direction stays anchored to event[0]
    for (let k = 0; k < 70; k++) {
      tickCosmicEvents(simMulti, 0.05, { showCountdown: false, autoEnabled: false, rng: seqRng });
    }
    const panBeforeExit = getSolarTelescopeTransform(simMulti, 1440, 900);
    // Scrolling out below 0.62x smoothly returns to Solar System while preserving concurrent events
    const zoomOutRes = setCosmicEventZoom(simMulti, 0.55, { allowExit: true });
    expect(zoomOutRes.exited).toBe(true);
    expect(simMulti.events.length).toBe(2);
    expect(simMulti.events.some((e) => e.observing)).toBe(false);
    // Mid-return frame: sibling event[1] stays distant (focusProgress === 0), and Solar pan keeps the exact same quadrant sign
    tickCosmicEvents(simMulti, 0.1, { showCountdown: false, autoEnabled: false, rng: seqRng });
    const midReturnFrames = computeEventFrames(simMulti, 1440, 900, 0, null, 1.0);
    const siblingMid = midReturnFrames.find((f) => f.uid === frames[1].uid);
    expect(siblingMid?.isDistant).toBe(true);
    expect(siblingMid?.focusProgress).toBe(0);
    const panMidReturn = getSolarTelescopeTransform(simMulti, 1440, 900);
    expect(Math.sign(panMidReturn.offsetX)).toBe(Math.sign(panBeforeExit.offsetX));
    expect(Math.sign(panMidReturn.offsetY)).toBe(Math.sign(panBeforeExit.offsetY));

    // Cap concurrency cleanly at MAX_CONCURRENT_EVENTS
    for (let k = 0; k < 5; k++) {
      startCosmicEvent(simMulti, COSMIC_EVENTS[k % COSMIC_EVENTS.length].id, { observe: false, rng: seqRng });
    }
    expect(simMulti.events.length).toBeLessThanOrEqual(MAX_CONCURRENT_EVENTS);

    // 4. CosmosPage planet focus locks camera, allows 0.8x-24x zoom, and NEVER enters Black Hole Horizon while focused on a planet
    const focusStore = Vue.reactive({
      agents: [{ id: 'ag-earth', name: 'EarthBot', online: true, capabilities: ['yeaft'] }],
      currentAgent: 'ag-earth',
      currentView: 'yeaft',
      workbenchExpanded: false,
      workbenchMaximized: false,
      sessionCatalog: [],
      sessionProjects: [],
      yeaftProcessingSessions: {},
      yeaftActiveTasksBySession: {},
      messagesMap: {},
      setUiMode: vi.fn(),
    });
    globalThis.Pinia = {
      defineStore: () => () => ({}),
      useChatStore: () => focusStore,
      useSessionsStore: () => ({ sessionList: [], activeSessionId: null, sessionById: () => null }),
    };
    const { default: CosmosPageMod } = await import('../../web/components/cosmos/CosmosPage.js');
    const wrapper = mount(CosmosPageMod, {
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          CosmosQuickComposer: true,
          CosmosConversationDrawer: true,
          CosmosConstantsPopover: true,
          CosmosEventsOverlay: true,
          SettingsPanel: true,
          AgentSettingsPanel: true,
          SessionSettingsModal: true,
        },
      },
    });
    await flushPromises();
    wrapper.vm.focusPlanet('earth', { defaultZoom: 2.4 });
    await flushPromises();
    expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
    expect(wrapper.find('.cosmos-planet-focus-dock').exists()).toBe(true);
    // Repeated zoom-in wheel events while focused on Earth zoom Earth up to 24x, staying strictly in 'solar' band
    for (let i = 0; i < 20; i++) {
      wrapper.vm.onStageWheel({
        deltaY: -120,
        preventDefault: () => {},
        target: { closest: () => null },
      });
    }
    expect(wrapper.vm.planetFocusZoom).toBeGreaterThan(10);
    expect(wrapper.vm.planetFocusZoom).toBeLessThanOrEqual(24);
    expect(wrapper.vm.currentBand).toBe('solar');

    // Return to Sun clears planet focus cleanly
    wrapper.vm.unfocusPlanet();
    await flushPromises();
    expect(wrapper.vm.focusedCameraPlanetId).toBeNull();
    expect(wrapper.find('.cosmos-planet-focus-dock').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('Cosmos Interstellar Signal Stream (Unified Top-Right Replies, Scheduled Notices & Stage Subtraction)', () => {
  let wrapper = null;
  let savedGlobalPinia;
  let savedWindowPinia;
  let savedVue;

  beforeEach(() => {
    savedGlobalPinia = globalThis.Pinia;
    savedWindowPinia = window.Pinia;
    savedVue = globalThis.Vue;
    globalThis.Vue = Vue;
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
      wrapper = null;
    }
    globalThis.Pinia = savedGlobalPinia;
    window.Pinia = savedWindowPinia;
    globalThis.Vue = savedVue;
  });

  it('tracks reply previews across pruning, marks unread accurately when Cosmos drawer is closed, acknowledges signals atomically, and orders waiting > unread > running', async () => {
    const {
      normalizeCosmosConstants,
    } = await import('../../web/cosmos/constants.js');
    expect(normalizeCosmosConstants({ livePreviewMode: 'hover' }).livePreviewMode).toBe('collapsed');
    expect(normalizeCosmosConstants({ livePreviewMode: 'collapsed' }).livePreviewMode).toBe('collapsed');

    const {
      recordYeaftSessionReplyPreview,
      clearYeaftSessionReplyPreview,
      clearYeaftAgentAskPreviews,
      extractLatestAssistantPreview,
    } = await import('../../web/stores/helpers/yeaft-reply-preview.js');
    const { buildCosmosSignalStream } = await import('../../web/cosmos/signal-stream.js');

    // 1. Reply preview helper strips markdown, isolates unscoped rows, avoids no-op map clones, and scopes AskUser clearing
    const previewStore = { yeaftSessionReplyPreviewByKey: {} };
    const extracted = extractLatestAssistantPreview([
      { type: 'user', sessionId: 's1', content: 'Check deployment status' },
      { type: 'assistant', sessionId: 's1', turnId: 't1', content: '## Status\nAll **3 clusters** healthy (`v1.0.799`).', timestamp: 2000 },
      { type: 'assistant', content: 'Unscoped message must NOT bleed into s1', timestamp: 3000 },
    ], 's1', 't1');
    expect(extracted.text).toBe('Status All 3 clusters healthy (v1.0.799).');

    expect(recordYeaftSessionReplyPreview(previewStore, {
      catalogKey: 'yeaft:ag-1:s1',
      text: extracted.text,
      at: 2000,
    })).toBe(true);
    const mapRefAfterFirst = previewStore.yeaftSessionReplyPreviewByKey;
    // Identical streaming preview must NOT clone the preview map again
    expect(recordYeaftSessionReplyPreview(previewStore, {
      catalogKey: 'yeaft:ag-1:s1',
      text: extracted.text,
      at: 2100,
    })).toBe(false);
    expect(previewStore.yeaftSessionReplyPreviewByKey).toBe(mapRefAfterFirst);

    recordYeaftSessionReplyPreview(previewStore, {
      catalogKey: 'yeaft:ag-1:s1',
      askQuestion: 'Deploy canary to **eu-west**?',
      askRequestId: 'ask-9',
      askTurnId: 'turn-ask-9',
      askExpiresAt: 10000,
      at: 2500,
    });
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s1'].askQuestion).toBe('Deploy canary to eu-west?');
    // Mismatched askRequestId / askTurnId must NOT clear the active question
    expect(recordYeaftSessionReplyPreview(previewStore, {
      catalogKey: 'yeaft:ag-1:s1',
      clearAsk: true,
      askRequestId: 'ask-other',
    })).toBe(false);
    expect(recordYeaftSessionReplyPreview(previewStore, {
      catalogKey: 'yeaft:ag-1:s1',
      clearAsk: true,
      askTurnId: 'turn-other',
    })).toBe(false);
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s1'].askQuestion).toBe('Deploy canary to eu-west?');
    // Matching askTurnId clears askQuestion while retaining the assistant reply preview
    expect(recordYeaftSessionReplyPreview(previewStore, {
      catalogKey: 'yeaft:ag-1:s1',
      clearAsk: true,
      askTurnId: 'turn-ask-9',
    })).toBe(true);
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s1'].askQuestion).toBe('');
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s1'].text).toBe('Status All 3 clusters healthy (v1.0.799).');

    // clearYeaftAgentAskPreviews parses colon-containing Agent IDs strictly via lastIndexOf(':')
    recordYeaftSessionReplyPreview(previewStore, { catalogKey: 'yeaft:owner:s1', askQuestion: 'Owner ask?', askRequestId: 'a1' });
    recordYeaftSessionReplyPreview(previewStore, { catalogKey: 'yeaft:owner:ag-1:s1', askQuestion: 'Scoped ask?', askRequestId: 'a2' });
    expect(clearYeaftAgentAskPreviews(previewStore, 'owner')).toBe(true);
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:owner:s1']).toBeUndefined();
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:owner:ag-1:s1']?.askQuestion).toBe('Scoped ask?');

    clearYeaftSessionReplyPreview(previewStore, 'yeaft:ag-1:s1');
    expect(previewStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s1']).toBeUndefined();

    // 2. Real chatStore:
    //    - yeaftConversationCovered=true marks even the last-viewed session unread;
    //    - Classic Yeaft returning from overlay clears active unread via markVisibleScheduledTaskSessionRead();
    //    - Card dismissal (sessionRead:false) sends exact-run receipts ONLY (NEVER sessionRead:true for deleted/non-Yeaft sessions);
    //    - Single-session deletion & full history clear wipe reply previews & unread keys;
    //    - Aborted / ended turns & expired askExpiresAt never leave a session permanently stuck in waiting.
    const runtimeStores = new Map();
    const miniDefineStore = (id, options) => () => {
      if (runtimeStores.has(id)) return runtimeStores.get(id);
      const instance = Vue.reactive({ ...(typeof options.state === 'function' ? options.state() : {}) });
      for (const [name, getter] of Object.entries(options.getters || {})) {
        Object.defineProperty(instance, name, {
          enumerable: true,
          get() { return getter.call(instance, instance); },
        });
      }
      for (const [name, action] of Object.entries(options.actions || {})) {
        instance[name] = action.bind(instance);
      }
      runtimeStores.set(id, instance);
      return instance;
    };
    const stubSessionsStore = { sessionList: [], sessionById: () => null };
    const stubAuthStore = { userId: 'u-1', authGeneration: 1, skipAuth: false, logout: () => {} };
    globalThis.Pinia = {
      defineStore: miniDefineStore,
      useAuthStore: () => stubAuthStore,
      useSessionsStore: () => stubSessionsStore,
    };
    window.Pinia = globalThis.Pinia;
    vi.resetModules();
    const { useAuthStore } = await import('../../web/stores/auth.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    globalThis.Pinia.useAuthStore = useAuthStore;
    globalThis.Pinia.useChatStore = useChatStore;

    const authStore = useAuthStore();
    const chatStore = useChatStore();
    chatStore.sidebarCatalogAuthGeneration = authStore.authGeneration;
    chatStore.sidebarCatalogOwnerId = authStore.userId || null;
    chatStore.sessionCatalogProtocolSupported = true;
    chatStore.currentView = 'yeaft';
    chatStore.currentAgent = 'owner:ag-1';
    chatStore.yeaftActiveSessionFilter = 'sess-1';
    chatStore.agents = [{ id: 'owner:ag-1', name: 'Earth-Mac', online: true }, { id: 'ag-2', name: 'Saturn-Srv', online: true }];
    chatStore.yeaftSessionAgentById = { 'sess-1': 'owner:ag-1', 'sess-2': 'ag-2', 'sess-deleted': 'ag-2' };
    const sentFrames = [];
    chatStore.sendWsMessage = vi.fn((frame) => { sentFrames.push(frame); return true; });
    chatStore.scheduledTaskReceiptProtocolSupported = true;

    // Drawer open & uncovered on sess-1 -> NOT marked unread
    chatStore.yeaftConversationCovered = false;
    expect(chatStore.markYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(false);
    // Cosmos drawer closed / Classic modal open (yeaftConversationCovered=true) -> SAME session IS marked unread!
    chatStore.yeaftConversationCovered = true;
    expect(chatStore.markYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(true);
    expect(chatStore.isYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(true);
    // Classic Yeaft overlay closes -> markVisibleScheduledTaskSessionRead clears unread on the active session
    chatStore.yeaftConversationCovered = false;
    expect(chatStore.markVisibleScheduledTaskSessionRead()).toBe(true);
    expect(chatStore.isYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(false);

    // Dismissing a deleted-session scheduled task card (sessionRead: false) MUST send exact run receipt ONLY (no sessionRead:true!)
    chatStore.yeaftConversationCovered = true;
    expect(chatStore.markYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(true);
    expect(chatStore.markYeaftSessionUnread('sess-deleted', 'ag-2')).toBe(true);
    chatStore.scheduledTaskNotifications = [{
      id: JSON.stringify(['ag-2', 'sess-deleted', 'run-del-1']),
      agentId: 'ag-2',
      sessionId: 'sess-deleted',
      runId: 'run-del-1',
      taskName: 'Deleted Task',
      status: 'completed',
      error: '',
      createdAt: 5000,
    }];
    sentFrames.length = 0;
    expect(chatStore.acknowledgeYeaftSessionSignals('sess-deleted', 'ag-2', { sessionRead: false })).toBe(true);
    expect(chatStore.isYeaftSessionUnread('sess-deleted', 'ag-2')).toBe(false);
    expect(chatStore.scheduledTaskNotifications).toHaveLength(0);
    expect(sentFrames.some((f) => f?.sessionRead === true)).toBe(false);

    expect(chatStore.acknowledgeAllYeaftSessionSignals()).toBe(true);
    expect(chatStore.isYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(false);
    expect(Object.keys(chatStore.yeaftUnreadSessionKeys)).toHaveLength(0);
    expect(sentFrames.some((f) => f?.sessionRead === true)).toBe(false);

    // Single-session deletion & full history clear wipe preview & unread cleanly
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-2:sess-2': true, 'yeaft:owner:ag-1:sess-1': true };
    chatStore.recordYeaftSessionPreview('sess-2', 'ag-2', { text: 'Confidential reply', at: 6000 });
    chatStore.recordYeaftSessionPreview('sess-1', 'owner:ag-1', { text: 'Keep until full clear', at: 6000 });
    chatStore.clearYeaftHistoryMemory({ agentId: 'ag-2', sessionId: 'sess-2' });
    expect(chatStore.yeaftSessionReplyPreviewByKey['yeaft:ag-2:sess-2']).toBeUndefined();
    expect(chatStore.isYeaftSessionUnread('sess-2', 'ag-2')).toBe(false);
    expect(chatStore.isYeaftSessionUnread('sess-1', 'owner:ag-1')).toBe(true);
    chatStore.clearYeaftHistoryMemory();
    expect(Object.keys(chatStore.yeaftUnreadSessionKeys)).toHaveLength(0);
    expect(Object.keys(chatStore.yeaftSessionReplyPreviewByKey)).toHaveLength(0);

    // Aborted turn clears matching pending askQuestion in preview cache
    chatStore.recordYeaftSessionPreview('sess-1', 'owner:ag-1', {
      askQuestion: 'Pending before abort?',
      askRequestId: 'ask-abort',
      askTurnId: 'turn-abort-1',
      at: 7000,
    });
    chatStore.handleYeaftOutput({
      agentId: 'owner:ag-1',
      conversationId: 'yeaft_owner:ag-1',
      sessionId: 'sess-1',
      event: { type: 'yeaft_aborted', sessionId: 'sess-1' },
    });
    expect(chatStore.yeaftSessionReplyPreviewByKey['yeaft:owner:ag-1:sess-1']?.askQuestion || '').toBe('');

    // 3. Projection + Signal Stream builder: priority waiting > unread > running, deduped with scheduled notices,
    //    preserves same signalKey across running -> unread transition, and hides active drawer unread session.
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-2:sess-unread': true };
    chatStore.yeaftSessionReplyPreviewByKey = {
      'yeaft:ag-2:sess-unread': {
        text: 'Build succeeded with zero warnings and 379 tests passing.',
        at: 9000,
        kind: 'assistant',
        askQuestion: '',
        updatedAt: 9000,
      },
      'yeaft:owner:ag-1:sess-wait': {
        text: '',
        at: 8000,
        kind: 'assistant',
        askQuestion: 'Approve production tag v1.0.800?',
        askRequestId: 'ask-1',
        askAt: 9500,
        updatedAt: 9500,
      },
    };
    chatStore.yeaftProcessingSessions = { 'owner:ag-1\u001fsess-run': true };
    chatStore.applySessionCatalogSnapshot([
      { catalogKey: 'yeaft:owner:ag-1:sess-wait', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'owner:ag-1', sessionId: 'sess-wait' }, title: 'Release Gate', availability: 'online', metadataUpdatedAt: new Date(9500).toISOString() },
      { catalogKey: 'yeaft:owner:ag-1:sess-run', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'owner:ag-1', sessionId: 'sess-run' }, title: 'Shader Audit', availability: 'online', metadataUpdatedAt: new Date(9200).toISOString() },
      { catalogKey: 'yeaft:ag-2:sess-unread', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-2', sessionId: 'sess-unread' }, title: 'CI Verification', availability: 'online', metadataUpdatedAt: new Date(9000).toISOString() },
    ], []);

    const projected = projectAgentsForCosmos({
      chatStore,
      sessionsStore: { sessionList: [] },
      nowMs: 10000,
      isEn: true,
    });
    expect(projected['owner:ag-1'].attentionCount).toBe(1);
    expect(projected['ag-2'].unreadCount).toBe(1);
    expect(projected['ag-2'].hasUnread).toBe(true);

    const stream = buildCosmosSignalStream({
      projectedAgents: Object.values(projected),
      agentToPlanet: { 'owner:ag-1': 'earth', 'ag-2': 'saturn' },
      scheduledTaskNotifications: [{
        id: JSON.stringify(['ag-2', 'sess-orphan-task', 'run-7']),
        agentId: 'ag-2',
        sessionId: 'sess-orphan-task',
        runId: 'run-7',
        taskName: 'Hourly Health Check',
        status: 'failed',
        error: 'Gateway timeout 504',
        createdAt: 9600,
      }],
      activeDrawerKey: '',
      nowMs: 10000,
      isEn: true,
    });
    expect(stream.items.map((x) => `${x.kind}:${x.sessionId}`)).toEqual([
      'waiting:sess-wait',
      'unread:sess-orphan-task',
      'unread:sess-unread',
      'running:sess-run',
    ]);
    expect(stream.items[0].preview).toBe('Approve production tag v1.0.800?');
    expect(stream.items[1].isError).toBe(true);
    expect(stream.items[2].planetId).toBe('saturn');
    expect(stream.items[2].preview).toContain('Build succeeded');
    expect(stream.badgeCount).toBe(3);
    expect(stream.runningCount).toBe(1);

    // Same signalKey when running finishes into unread (in-place evolution!)
    const runningKey = stream.items[3].signalKey;
    chatStore.yeaftProcessingSessions = {};
    chatStore.yeaftUnreadSessionKeys = { ...chatStore.yeaftUnreadSessionKeys, 'yeaft:owner:ag-1:sess-run': true };
    chatStore.yeaftSessionReplyPreviewByKey['yeaft:owner:ag-1:sess-run'] = {
      text: 'All shaders verified at 60fps.',
      at: 9900,
      kind: 'assistant',
      updatedAt: 9900,
    };
    const projectedAfter = projectAgentsForCosmos({ chatStore, sessionsStore: { sessionList: [] }, nowMs: 10000, isEn: true });
    const streamAfter = buildCosmosSignalStream({
      projectedAgents: Object.values(projectedAfter),
      agentToPlanet: { 'owner:ag-1': 'earth', 'ag-2': 'saturn' },
      activeDrawerKey: 'ag-2\u001fsess-unread',
      nowMs: 10000,
      isEn: true,
    });
    // Active drawer session is hidden from unread stream; evolved session keeps identical signalKey
    expect(streamAfter.items.some((x) => x.sessionId === 'sess-unread')).toBe(false);
    const evolved = streamAfter.items.find((x) => x.sessionId === 'sess-run');
    expect(evolved?.signalKey).toBe(runningKey);
    expect(evolved?.kind).toBe('unread');
    expect(evolved?.preview).toBe('All shaders verified at 60fps.');
  });

  it('renders frameless Signal Stream cards with 3-card cap, drawer-docked popover, mobile micro-banner, and CosmosPage stage subtraction', async () => {
    const { default: CosmosSignalStream } = await import('../../web/components/cosmos/CosmosSignalStream.js');
    const items = [
      { signalKey: 'a:1', kind: 'waiting', agentId: 'a', agentName: 'Earth-Mac', planetId: 'earth', sessionId: '1', sessionTitle: 'Deploy Gate', preview: 'Proceed with rollout?', timeLabel: 'now', dismissible: true, stateSignature: 'waiting\u001fask-1', scheduledTask: null, isError: false },
      { signalKey: 'b:2', kind: 'unread', agentId: 'b', agentName: 'Saturn-Srv', planetId: 'saturn', sessionId: '2', sessionTitle: 'Test Run', preview: 'All 379 tests passed cleanly.', timeLabel: '1m', dismissible: true, stateSignature: 'unread\u001f2000\u001f', scheduledTask: null, isError: false },
      { signalKey: 'b:3', kind: 'unread', agentId: 'b', agentName: 'Saturn-Srv', planetId: 'saturn', sessionId: '3', sessionTitle: 'Nightly Task', preview: 'Backup completed.', timeLabel: '2m', dismissible: true, stateSignature: 'unread\u001f\u001ft1:completed', scheduledTask: { id: 't1', status: 'completed' }, isError: false },
      { signalKey: 'a:4', kind: 'running', agentId: 'a', agentName: 'Earth-Mac', planetId: 'earth', sessionId: '4', sessionTitle: 'Index Build', preview: 'Scanning workspace…', timeLabel: 'now', dismissible: true, stateSignature: 'running\u001f', scheduledTask: null, isError: false },
    ];

    wrapper = mount(CosmosSignalStream, {
      attachTo: document.body,
      props: {
        items,
        waitingCount: 1,
        unreadCount: 2,
        runningCount: 1,
        badgeCount: 3,
        drawerOpen: false,
        isCompact: false,
        previewMode: '2',
        popoverOpen: false,
      },
      global: { config: { globalProperties: { $t: (k) => k } } },
    });

    // 1. Desktop free stage caps at 3 cards, never nests buttons, renders × dismiss on EVERY card (waiting/unread/running)
    //    and shows the folded stacked-card peek bar (.cosmos-signal-deck-peek) with no expanded top header yet.
    expect(wrapper.findAll('.cosmos-signal-stream .cosmos-signal-card')).toHaveLength(3);
    expect(wrapper.findAll('.cosmos-signal-stream .cosmos-signal-ack')).toHaveLength(3);
    expect(wrapper.find('.cosmos-signal-deck-peek').exists()).toBe(true);
    expect(wrapper.find('.cosmos-signal-deck-head').exists()).toBe(false);
    expect(wrapper.find('.cosmos-signal-quiet-row').exists()).toBe(false);
    expect(wrapper.findAll('button button')).toHaveLength(0);

    // Keyboard dismiss (detail=0) on card #0 skips leaving/dismissed card #0 and focuses adjacent card #1
    await wrapper.findAll('.cosmos-signal-ack')[0].trigger('click', { detail: 0 });
    expect(wrapper.emitted('dismiss-signal')?.[0]?.[0]?.signalKey).toBe('a:1');
    expect(document.activeElement).toBe(wrapper.findAll('.cosmos-signal-card .cosmos-signal-main')[1].element);
    await wrapper.findAll('.cosmos-signal-ack')[1].trigger('click');
    expect(wrapper.emitted('dismiss-signal')?.[1]?.[0]?.signalKey).toBe('b:2');

    // Keyboard Expand moves focus to pinned top Collapse button; Collapse moves focus back to Expand peek button
    await wrapper.find('.cosmos-signal-foot-btn.is-peek-expand').trigger('click', { detail: 0 });
    expect(wrapper.find('.cosmos-signal-deck-head').exists()).toBe(true);
    expect(wrapper.find('.cosmos-signal-deck-peek').exists()).toBe(false);
    expect(wrapper.findAll('.cosmos-signal-stream .cosmos-signal-card')).toHaveLength(4);
    expect(wrapper.findAll('.cosmos-signal-stream .cosmos-signal-ack')).toHaveLength(4);
    expect(document.activeElement).toBe(wrapper.find('.cosmos-signal-foot-btn.is-toggle').element);
    await wrapper.findAll('.cosmos-signal-ack')[3].trigger('click');
    expect(wrapper.emitted('dismiss-signal')?.[2]?.[0]?.signalKey).toBe('a:4');
    await wrapper.find('.cosmos-signal-foot-btn.is-mark-all').trigger('click');
    expect(wrapper.emitted('mark-all-read')).toHaveLength(1);
    await wrapper.find('.cosmos-signal-foot-btn.is-toggle').trigger('click', { detail: 0 });
    expect(wrapper.find('.cosmos-signal-deck-peek').exists()).toBe(true);
    expect(document.activeElement).toBe(wrapper.find('.cosmos-signal-foot-btn.is-peek-expand').element);

    // <=3 cards with >=2 unread shows quiet bare row only; <=1 unread shows zero deck chrome;
    // keyboard-dismissing the final floating card emits restore-trigger-focus instead of stranding focus on body.
    await wrapper.setProps({ items: items.slice(0, 3), unreadCount: 2, runningCount: 0 });
    expect(wrapper.find('.cosmos-signal-deck-peek').exists()).toBe(false);
    expect(wrapper.find('.cosmos-signal-deck-head').exists()).toBe(false);
    expect(wrapper.find('.cosmos-signal-quiet-row').exists()).toBe(true);
    await wrapper.setProps({ items: items.slice(0, 1), unreadCount: 0, waitingCount: 1, badgeCount: 1 });
    expect(wrapper.find('.cosmos-signal-quiet-row').exists()).toBe(false);
    await wrapper.find('.cosmos-signal-ack').trigger('click', { detail: 0 });
    expect(wrapper.emitted('restore-trigger-focus')).toHaveLength(1);
    await wrapper.setProps({ items, waitingCount: 1, unreadCount: 2, runningCount: 1, badgeCount: 3 });

    // 2. Drawer open hides free-floating stream and renders docked popover when opened
    await wrapper.setProps({ drawerOpen: true, popoverOpen: true });
    expect(wrapper.find('.cosmos-signal-stream').exists()).toBe(false);
    expect(wrapper.find('.cosmos-signal-popover.is-drawer-docked').exists()).toBe(true);
    expect(wrapper.findAll('.cosmos-signal-popover .cosmos-signal-card')).toHaveLength(4);

    // 3. Mobile compact renders single arrival micro-banner instead of floating stack (without duplicate aria-live)
    await wrapper.setProps({ drawerOpen: false, isCompact: true, popoverOpen: false });
    expect(wrapper.find('.cosmos-signal-stream').exists()).toBe(false);
    const mobileBanner = wrapper.find('.cosmos-signal-mobile-banner');
    expect(mobileBanner.exists()).toBe(true);
    expect(mobileBanner.attributes('aria-live')).toBeUndefined();
    expect(mobileBanner.attributes('role')).toBeUndefined();
    await wrapper.find('.cosmos-signal-banner-close').trigger('click');
    expect(wrapper.find('.cosmos-signal-mobile-banner').exists()).toBe(false);
    wrapper.unmount();
    wrapper = null;

    // 4. CosmosPage stage subtraction: NO per-planet .cosmos-live-card, syncs yeaftConversationCovered,
    //    and Escape dismisses signalPopoverOpen BEFORE closing the open drawer.
    const ackSpy = vi.fn();
    const pageStore = Vue.reactive({
      agents: [{ id: 'ag-1', name: 'Earth-Mac', online: true, workDir: '/srv', capabilities: [] }],
      currentAgent: 'ag-1',
      currentView: 'yeaft',
      yeaftActiveSessionFilter: 'sess-1',
      yeaftConversationCovered: false,
      workbenchExpanded: false,
      workbenchMaximized: false,
      sessionCatalog: [{
        catalogKey: 'yeaft:ag-1:sess-1',
        runtimeProvider: 'yeaft',
        routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 'sess-1' },
        title: 'Live Orbit Session',
        metadataUpdatedAt: new Date().toISOString(),
      }],
      sessionProjects: [],
      yeaftProcessingSessions: { 'ag-1\u001fsess-1': true },
      yeaftUnreadSessionKeys: {},
      yeaftSessionReplyPreviewByKey: {},
      scheduledTaskNotifications: [],
      yeaftActiveTasksBySession: {},
      messagesMap: {},
      isYeaftSessionProcessing: (sid, aid) => Boolean(pageStore.yeaftProcessingSessions[`${aid}\u001f${sid}`]),
      isYeaftSessionUnread: () => false,
      acknowledgeYeaftSessionSignals: ackSpy,
    });
    globalThis.Pinia = {
      defineStore: () => () => ({}),
      useChatStore: () => pageStore,
      useSessionsStore: () => ({ sessionList: [], activeSessionId: 'sess-1', sessionById: () => null }),
    };

    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    wrapper = mount(CosmosPage, {
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          CosmosQuickComposer: true,
          CosmosConversationDrawer: { template: '<div class="drawer-stub" />' },
          CosmosConstantsPopover: true,
          CosmosEventsOverlay: true,
          SettingsPanel: true,
          AgentSettingsPanel: true,
          SessionSettingsModal: true,
          CosmosWebOverlay: true,
        },
      },
    });
    await flushPromises();

    // Zero per-planet micro-list cards on stage; conversation is covered while drawer is closed
    expect(wrapper.find('.cosmos-live-card').exists()).toBe(false);
    expect(pageStore.yeaftConversationCovered).toBe(true);

    // Opening drawer marks conversation uncovered & acknowledges native Yeaft session signals (with sessionRead:true),
    // while CLI Chat sessions NEVER trigger acknowledgeYeaftSessionSignals!
    pageStore.currentView = 'chat';
    wrapper.vm.openSessionInDrawer('ag-1', { id: 'cli-1', runtimeProvider: 'claude-code' });
    await flushPromises();
    expect(ackSpy).not.toHaveBeenCalled();

    // Opening a native signal while Workbench is expanded collapses Workbench first so the reply is visible
    pageStore.currentView = 'yeaft';
    pageStore.workbenchExpanded = true;
    await flushPromises();
    expect(pageStore.yeaftConversationCovered).toBe(true);
    wrapper.vm.openSessionInDrawer('ag-1', { id: 'sess-1', runtimeProvider: 'yeaft' });
    await flushPromises();
    expect(pageStore.workbenchExpanded).toBe(false);
    expect(pageStore.yeaftConversationCovered).toBe(false);
    expect(ackSpy).toHaveBeenCalledWith('sess-1', 'ag-1', { sessionRead: true });

    // Opening an orphan signal for an unknown/offline Agent OR a deleted/uncataloged session on an online Agent
    // must NOT open a ghost drawer and must acknowledge with sessionRead:false (exact run receipt only)
    wrapper.vm.closeDrawer();
    await flushPromises();
    ackSpy.mockClear();
    wrapper.vm.onOpenSignal({ agentId: 'ghost-agent', sessionId: 's-ghost', scheduledTask: { id: 't-ghost' } });
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(ackSpy).toHaveBeenCalledWith('s-ghost', 'ghost-agent', { sessionRead: false });

    ackSpy.mockClear();
    wrapper.vm.onOpenSignal({ agentId: 'ag-1', sessionId: 'sess-deleted-online', scheduledTask: { id: 't-del' } });
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(ackSpy).toHaveBeenCalledWith('sess-deleted-online', 'ag-1', { sessionRead: false });

    // Re-open drawer, test modal cover sync: closing settingsModal over an open drawer re-arms activeDrawerSessionKey
    // and acknowledges signals (sessionRead:true) on the revealed session!
    wrapper.vm.openSessionInDrawer('ag-1', { id: 'sess-1', runtimeProvider: 'yeaft' });
    await flushPromises();
    ackSpy.mockClear();
    wrapper.vm.openYeaftSettings({ tab: 'general' });
    await flushPromises();
    expect(pageStore.yeaftConversationCovered).toBe(true);
    wrapper.vm.settingsModal.open = false;
    await flushPromises();
    expect(pageStore.yeaftConversationCovered).toBe(false);
    expect(ackSpy).toHaveBeenCalledWith('sess-1', 'ag-1', { sessionRead: true });

    // Clicking signal trigger while drawer is open opens popover; 1st Escape closes ONLY popover
    await wrapper.find('.cosmos-signal-trigger').trigger('click');
    await flushPromises();
    expect(wrapper.vm.signalPopoverOpen).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await flushPromises();
    expect(wrapper.vm.signalPopoverOpen).toBe(false);
    expect(wrapper.vm.drawerOpen).toBe(true);

    // An issue is not a Session: use its read handler, and navigate before opening the issue reader.
    const markIntelligenceRead = vi.fn().mockResolvedValue(true);
    await wrapper.setProps({ markIntelligenceRead });
    const issueReader = vi.fn(() => expect(wrapper.vm.currentBand).toBe('web'));
    const webStore = wrapper.vm.cosmicWebStore;
    const originalReader = webStore.openDailyBriefing;
    const originalEnter = webStore.enterWebBand;
    webStore.openDailyBriefing = issueReader;
    webStore.enterWebBand = vi.fn();
    const intelligenceSignal = { kind: 'unread', intelligenceId: 'weekly-issue' };
    ackSpy.mockClear();
    await wrapper.vm.onDismissSignal(intelligenceSignal);
    expect(markIntelligenceRead).toHaveBeenCalledExactlyOnceWith('weekly-issue');
    expect(ackSpy).not.toHaveBeenCalled();
    try {
      await wrapper.vm.onOpenSignal(intelligenceSignal);
      await Vue.nextTick();
    } finally {
      webStore.openDailyBriefing = originalReader;
      webStore.enterWebBand = originalEnter;
    }
    expect(issueReader).toHaveBeenCalledExactlyOnceWith({ issueId: 'weekly-issue' });
    expect(wrapper.vm.drawerOpen).toBe(false);

    // Unmounting CosmosPage resets yeaftConversationCovered to false for Classic mode
    wrapper.unmount();
    wrapper = null;
    expect(pageStore.yeaftConversationCovered).toBe(false);
  });

  it('dismisses any Signal Stream item (waiting/running/unread) until a genuine state change occurs', async () => {
    const { buildCosmosSignalStream } = await import('../../web/cosmos/signal-stream.js');

    const runtimeStores = new Map();
    const miniDefineStore = (id, options) => () => {
      if (runtimeStores.has(id)) return runtimeStores.get(id);
      const instance = Vue.reactive({ ...(typeof options.state === 'function' ? options.state() : {}) });
      for (const [name, getter] of Object.entries(options.getters || {})) {
        Object.defineProperty(instance, name, {
          enumerable: true,
          get() { return getter.call(instance, instance); },
        });
      }
      for (const [name, action] of Object.entries(options.actions || {})) {
        instance[name] = action.bind(instance);
      }
      runtimeStores.set(id, instance);
      return instance;
    };
    const stubSessionsStore = { sessionList: [], sessionById: () => null };
    const stubAuthStore = { userId: 'u-1', authGeneration: 1, skipAuth: false, logout: () => {} };
    globalThis.Pinia = {
      defineStore: miniDefineStore,
      useAuthStore: () => stubAuthStore,
      useSessionsStore: () => stubSessionsStore,
    };
    window.Pinia = globalThis.Pinia;
    vi.resetModules();
    const { useAuthStore } = await import('../../web/stores/auth.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    globalThis.Pinia.useAuthStore = useAuthStore;
    globalThis.Pinia.useChatStore = useChatStore;

    const authStore = useAuthStore();
    const chatStore = useChatStore();
    chatStore.sidebarCatalogAuthGeneration = authStore.authGeneration;
    chatStore.sidebarCatalogOwnerId = authStore.userId || null;
    chatStore.sessionCatalogProtocolSupported = true;
    chatStore.yeaftConversationCovered = true;
    chatStore.currentView = 'yeaft';
    chatStore.currentAgent = 'ag-1';
    chatStore.agents = [{ id: 'ag-1', name: 'Earth-Mac', online: true }];
    chatStore.yeaftSessionAgentById = { 's-run': 'ag-1', 's-wait': 'ag-1', 's-unread': 'ag-1' };
    chatStore.applySessionCatalogSnapshot([
      { catalogKey: 'yeaft:ag-1:s-run', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 's-run' }, title: 'Shader Build', availability: 'online', metadataUpdatedAt: new Date(5000).toISOString() },
      { catalogKey: 'yeaft:ag-1:s-wait', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 's-wait' }, title: 'Deploy Gate', availability: 'online', metadataUpdatedAt: new Date(6000).toISOString() },
      { catalogKey: 'yeaft:ag-1:s-unread', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 's-unread' }, title: 'Daily Digest', availability: 'online', metadataUpdatedAt: new Date(7000).toISOString() },
    ], []);

    chatStore.yeaftProcessingSessions = { 'ag-1\u001fs-run': true };
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-1:s-unread': true };
    chatStore.recordYeaftSessionPreview('s-wait', 'ag-1', {
      askQuestion: 'Continue?',
      askRequestId: 'ask-1',
      askTurnId: 't-wait-1',
      at: 6000,
    });
    chatStore.recordYeaftSessionPreview('s-unread', 'ag-1', {
      text: 'Summary ready.',
      at: 7000,
    });

    const projectStream = (nowMs = 8000) => {
      const projected = projectAgentsForCosmos({ chatStore, sessionsStore: { sessionList: [] }, nowMs, isEn: true });
      return buildCosmosSignalStream({
        projectedAgents: Object.values(projected),
        agentToPlanet: { 'ag-1': 'earth' },
        scheduledTaskNotifications: chatStore.scheduledTaskNotifications,
        dismissedSignals: chatStore.cosmosDismissedSignalsByKey,
        nowMs,
        isEn: true,
      });
    };

    const s0 = projectStream(8000);
    expect(s0.items.map((x) => `${x.kind}:${x.sessionId}`)).toEqual(['waiting:s-wait', 'unread:s-unread', 'running:s-run']);
    expect(s0.items.every((x) => x.dismissible === true)).toBe(true);

    // 1. Dismiss running item -> stays hidden across streaming preview & clock updates
    const runItem = s0.items.find((x) => x.sessionId === 's-run');
    expect(chatStore.dismissCosmosSignal(runItem.signalKey, runItem.stateSignature)).toBe(true);
    chatStore.recordYeaftSessionPreview('s-run', 'ag-1', { text: 'Compiling chunk 42/100…', at: 8500 });
    const s1 = projectStream(65000);
    expect(s1.items.some((x) => x.sessionId === 's-run')).toBe(false);
    expect(chatStore.pruneCosmosDismissedSignals(s1.rawSignatures)).toBe(false);

    // 2. Running -> waiting (AskUser arrives) immediately resurfaces s-run
    chatStore.recordYeaftSessionPreview('s-run', 'ag-1', {
      askQuestion: 'Overwrite shader cache?',
      askRequestId: 'ask-run-1',
      askTurnId: 't-run-1',
      at: 66000,
    });
    const s2 = projectStream(66000);
    const resurfacedWait = s2.items.find((x) => x.sessionId === 's-run');
    expect(resurfacedWait?.kind).toBe('waiting');
    expect(resurfacedWait?.preview).toBe('Overwrite shader cache?');

    // 3. Dismiss waiting item (s-wait) -> stays hidden across clock ticks, resurfaces on new askRequestId even with identical text!
    const waitItem = s2.items.find((x) => x.sessionId === 's-wait');
    expect(chatStore.dismissCosmosSignal(waitItem.signalKey, waitItem.stateSignature)).toBe(true);
    expect(projectStream(120000).items.some((x) => x.sessionId === 's-wait')).toBe(false);

    chatStore.recordYeaftSessionPreview('s-wait', 'ag-1', {
      askQuestion: 'Continue?',
      askRequestId: 'ask-2',
      askTurnId: 't-wait-2',
      at: 121000,
    });
    const s3 = projectStream(121000);
    expect(s3.items.find((x) => x.sessionId === 's-wait')?.kind).toBe('waiting');
    expect(s3.items.find((x) => x.sessionId === 's-wait')?.askRequestId).toBe('ask-2');

    // 4. Dismiss running s-run again -> finishes cleanly to idle -> starts a NEW run later -> resurfaces!
    chatStore.recordYeaftSessionPreview('s-run', 'ag-1', { clearAsk: true, askRequestId: 'ask-run-1' });
    const s4 = projectStream(122000);
    const runAgain = s4.items.find((x) => x.sessionId === 's-run');
    expect(runAgain?.kind).toBe('running');
    chatStore.dismissCosmosSignal(runAgain.signalKey, runAgain.stateSignature);
    expect(projectStream(123000).items.some((x) => x.sessionId === 's-run')).toBe(false);

    // Session finishes cleanly (idle) without unread -> clearYeaftSessionProcessingIfIdle clears running dismissal
    chatStore.clearYeaftSessionProcessingIfIdle('s-run', { agentId: 'ag-1' });
    expect(chatStore.cosmosDismissedSignalsByKey['ag-1\u001fs-run']).toBeUndefined();
    // Later starts a fresh turn -> reappears!
    chatStore.yeaftProcessingSessions = { 'ag-1\u001fs-run': true };
    expect(projectStream(125000).items.find((x) => x.sessionId === 's-run')?.kind).toBe('running');

    // 5. Dismiss running s-run -> transitions to unread (markYeaftSessionUnread) -> immediately resurfaces!
    const runThird = projectStream(125000).items.find((x) => x.sessionId === 's-run');
    chatStore.dismissCosmosSignal(runThird.signalKey, runThird.stateSignature);
    expect(projectStream(126000).items.some((x) => x.sessionId === 's-run')).toBe(false);
    chatStore.yeaftProcessingSessions = {};
    chatStore.markYeaftSessionUnread('s-run', 'ag-1');
    chatStore.recordYeaftSessionPreview('s-run', 'ag-1', { text: 'Shaders compiled cleanly.', at: 127000 });
    const s5 = projectStream(127000);
    expect(s5.items.find((x) => x.sessionId === 's-run')?.kind).toBe('unread');
    expect(s5.items.find((x) => x.sessionId === 's-run')?.preview).toBe('Shaders compiled cleanly.');

    // 6. Multi-agent same-sessionId isolation, colon-containing agentId, Mark-all-read stability on dismissed
    //    running/waiting scheduled-task items, vp_status_snapshot idle drop, uncached clearAsk, and CLI running->done->running
    const { handleAssistantOutputFrame } = await import('../../web/stores/helpers/assistantOutput.js');
    const { handleTurnCompleted } = await import('../../web/stores/helpers/handlers/conversationHandler.js');
    chatStore.agents = [
      { id: 'owner:ag-1', name: 'Earth-Mac', online: true },
      { id: 'owner:ag-2', name: 'Saturn-Srv', online: true },
    ];
    chatStore.currentAgent = 'owner:ag-1';
    chatStore.yeaftSessionAgentById = { 'shared-s': 'owner:ag-1' };
    chatStore.applySessionCatalogSnapshot([
      { catalogKey: 'yeaft:owner:ag-1:shared-s', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'owner:ag-1', sessionId: 'shared-s' }, title: 'Shared A', availability: 'online', metadataUpdatedAt: new Date(130000).toISOString() },
      { catalogKey: 'yeaft:owner:ag-2:shared-s', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'owner:ag-2', sessionId: 'shared-s' }, title: 'Shared B', availability: 'online', metadataUpdatedAt: new Date(130000).toISOString() },
      { catalogKey: 'claude:owner:ag-2:cli-conv-9', runtimeProvider: 'claude-code', routeRef: { runtimeProvider: 'claude-code', agentId: 'owner:ag-2', sessionId: 'cli-conv-9' }, title: 'CLI Worker', availability: 'online', metadataUpdatedAt: new Date(130000).toISOString() },
    ], []);
    chatStore.yeaftProcessingSessions = {
      'owner:ag-1\u001fshared-s': true,
      'owner:ag-2\u001fshared-s': true,
    };
    chatStore.processingConversations = { 'cli-conv-9': true };
    chatStore.scheduledTaskNotifications = [{
      id: JSON.stringify(['owner:ag-1', 'shared-s', 'run-sched-1']),
      agentId: 'owner:ag-1',
      sessionId: 'shared-s',
      runId: 'run-sched-1',
      taskName: 'Shared A',
      status: 'completed',
      error: '',
      createdAt: 130000,
    }];
    const projectMulti = (nowMs = 131000) => {
      const projected = projectAgentsForCosmos({ chatStore, sessionsStore: { sessionList: [] }, nowMs, isEn: true });
      return buildCosmosSignalStream({
        projectedAgents: Object.values(projected),
        agentToPlanet: { 'owner:ag-1': 'earth', 'owner:ag-2': 'saturn' },
        scheduledTaskNotifications: chatStore.scheduledTaskNotifications,
        dismissedSignals: chatStore.cosmosDismissedSignalsByKey,
        nowMs,
        isEn: true,
      });
    };

    const m0 = projectMulti(131000);
    const sharedA = m0.items.find((x) => x.agentId === 'owner:ag-1' && x.sessionId === 'shared-s');
    const sharedB = m0.items.find((x) => x.agentId === 'owner:ag-2' && x.sessionId === 'shared-s');
    const cliItem = m0.items.find((x) => x.agentId === 'owner:ag-2' && x.sessionId === 'cli-conv-9');
    expect(sharedA?.kind).toBe('running');
    expect(sharedB?.kind).toBe('running');
    expect(cliItem?.kind).toBe('running');

    // Dismiss sharedA only -> sharedB on owner:ag-2 remains visible; Mark-all-read clearing scheduledTaskNotifications
    // MUST NOT falsely resurface dismissed running sharedA!
    chatStore.dismissCosmosSignal(sharedA.signalKey, sharedA.stateSignature);
    chatStore.acknowledgeAllYeaftSessionSignals();
    const m1 = projectMulti(132000);
    expect(m1.items.some((x) => x.signalKey === sharedA.signalKey)).toBe(false);
    expect(m1.items.some((x) => x.signalKey === sharedB.signalKey)).toBe(true);

    // vp_status_snapshot dropping owner:ag-1\u001fshared-s to idle clears its running dismissal cleanly
    chatStore.handleYeaftOutput({
      agentId: 'owner:ag-1',
      conversationId: 'yeaft_owner:ag-1',
      event: { type: 'vp_status_snapshot', statuses: [{ vpId: 'vp-1', sessionId: 'shared-s', state: 'idle' }] },
    });
    expect(chatStore.cosmosDismissedSignalsByKey['owner:ag-1\u001fshared-s']).toBeUndefined();

    // Uncached clearAsk still clears a stale waiting dismissal for that exact session
    chatStore.dismissCosmosSignal('owner:ag-2\u001fshared-s', 'waiting\u001fask-from-history');
    chatStore.recordYeaftSessionPreview('shared-s', 'owner:ag-2', { clearAsk: true, askRequestId: 'ask-from-history' });
    expect(chatStore.cosmosDismissedSignalsByKey['owner:ag-2\u001fshared-s']).toBeUndefined();

    // CLI session on non-current agent (owner:ag-2 while currentAgent='owner:ag-1'):
    // dismiss -> result clears processing & dismissal via catalog lookup -> next run resurfaces!
    chatStore.dismissCosmosSignal(cliItem.signalKey, cliItem.stateSignature);
    expect(projectMulti(133000).items.some((x) => x.signalKey === cliItem.signalKey)).toBe(false);
    handleAssistantOutputFrame(chatStore, 'cli-conv-9', { type: 'result' });
    expect(chatStore.cosmosDismissedSignalsByKey[cliItem.signalKey]).toBeUndefined();
    // And handleTurnCompleted also clears running dismissal cleanly
    chatStore.processingConversations['cli-conv-9'] = true;
    chatStore.dismissCosmosSignal(cliItem.signalKey, 'running\u001f');
    handleTurnCompleted(chatStore, { conversationId: 'cli-conv-9' });
    expect(chatStore.cosmosDismissedSignalsByKey[cliItem.signalKey]).toBeUndefined();

    // Full history clear wipes dismissed map cleanly
    chatStore.dismissCosmosSignal('owner:ag-1\u001fshared-s', 'waiting\u001fask-2');
    expect(Object.keys(chatStore.cosmosDismissedSignalsByKey).length).toBeGreaterThan(0);
    chatStore.clearYeaftHistoryMemory();
    expect(Object.keys(chatStore.cosmosDismissedSignalsByKey)).toHaveLength(0);
  });

  it('never leaks previous-turn AI responses into in-progress or empty-turn Signal Stream items', async () => {
    const {
      extractLatestAssistantPreview,
    } = await import('../../web/stores/helpers/yeaft-reply-preview.js');
    const { buildCosmosSignalStream } = await import('../../web/cosmos/signal-stream.js');
    const { default: CosmosSignalStream } = await import('../../web/components/cosmos/CosmosSignalStream.js');

    // 1. extractLatestAssistantPreview MUST NOT fall back across turnId or across a newer user message
    const multiTurnRows = [
      { type: 'user', sessionId: 's1', content: 'Turn 1 question', timestamp: 1000 },
      { type: 'assistant', sessionId: 's1', turnId: 't1', content: 'Turn 1 old answer', timestamp: 2000, status: 'completed' },
      { type: 'user', sessionId: 's1', content: 'Turn 2 question', timestamp: 5000 },
      { type: 'tool-use', sessionId: 's1', turnId: 't2', toolName: 'Bash', hasResult: false, timestamp: 5200 },
    ];
    expect(extractLatestAssistantPreview(multiTurnRows, 's1', 't2').text).toBe('');
    expect(extractLatestAssistantPreview(multiTurnRows, 's1', null).text).toBe('');
    expect(extractLatestAssistantPreview(multiTurnRows, 's1', 't1').text).toBe('Turn 1 old answer');
    // Even without user2 in messagesMap yet, mismatched turnId 't1' MUST NOT satisfy 't2'
    expect(extractLatestAssistantPreview(multiTurnRows.slice(0, 2), 's1', 't2').text).toBe('');

    // 2. Real chatStore full multi-turn lifecycle: Turn 1 unread -> Turn 2 running (no response yet) ->
    //    live streaming -> Turn 2 unread -> Turn 3 empty -> silent model_reentry sub-agent -> CLI chat Turn 2
    const runtimeStores = new Map();
    const miniDefineStore = (id, options) => () => {
      if (runtimeStores.has(id)) return runtimeStores.get(id);
      const instance = Vue.reactive({ ...(typeof options.state === 'function' ? options.state() : {}) });
      for (const [name, getter] of Object.entries(options.getters || {})) {
        Object.defineProperty(instance, name, {
          enumerable: true,
          get() { return getter.call(instance, instance); },
        });
      }
      for (const [name, action] of Object.entries(options.actions || {})) {
        instance[name] = action.bind(instance);
      }
      runtimeStores.set(id, instance);
      return instance;
    };
    const stubSessionsStore = { sessionList: [], sessionById: () => null };
    const stubAuthStore = { userId: 'u-resp', authGeneration: 1, skipAuth: false, logout: () => {} };
    globalThis.Pinia = {
      defineStore: miniDefineStore,
      useAuthStore: () => stubAuthStore,
      useSessionsStore: () => stubSessionsStore,
    };
    window.Pinia = globalThis.Pinia;
    vi.resetModules();
    const { useAuthStore } = await import('../../web/stores/auth.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    globalThis.Pinia.useAuthStore = useAuthStore;
    globalThis.Pinia.useChatStore = useChatStore;

    const authStore = useAuthStore();
    const chatStore = useChatStore();
    chatStore.sidebarCatalogAuthGeneration = authStore.authGeneration;
    chatStore.sidebarCatalogOwnerId = authStore.userId || null;
    chatStore.sessionCatalogProtocolSupported = true;
    chatStore.currentView = 'yeaft';
    chatStore.currentAgent = 'ag-1';
    chatStore.yeaftConversationCovered = true;
    chatStore.agents = [{ id: 'ag-1', name: 'Earth-Mac', online: true }];
    chatStore.yeaftConversationIdsByAgent = { 'ag-1': 'yeaft_ag-1' };
    chatStore.yeaftSessionAgentById = { 's-1': 'ag-1', 's-bg': 'ag-1' };
    chatStore.messagesMap = { 'yeaft_ag-1': [], 'cli-1': [] };
    chatStore.sendWsMessage = vi.fn(() => true);
    chatStore.applySessionCatalogSnapshot([
      { catalogKey: 'yeaft:ag-1:s-1', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 's-1' }, title: 'Signal Audit', availability: 'online', metadataUpdatedAt: new Date(1000).toISOString() },
      { catalogKey: 'yeaft:ag-1:s-bg', runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 's-bg' }, title: 'Background Task', availability: 'online', metadataUpdatedAt: new Date(1000).toISOString() },
      { catalogKey: 'chat:cli-1', runtimeProvider: 'claude-code', routeRef: { runtimeProvider: 'claude-code', agentId: 'ag-1', sessionId: 'cli-1' }, title: 'CLI Session', availability: 'online', metadataUpdatedAt: new Date(1000).toISOString() },
    ], []);

    const projectSignals = (nowMs, sessionsList = []) => {
      const projected = projectAgentsForCosmos({
        chatStore,
        sessionsStore: { sessionList: sessionsList },
        nowMs,
        isEn: true,
      });
      return buildCosmosSignalStream({
        projectedAgents: Object.values(projected),
        agentToPlanet: { 'ag-1': 'earth' },
        nowMs,
        isEn: true,
      });
    };

    // Turn 1 completes cleanly -> unread shows Turn 1's response
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't1', ts: 2000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      vpId: 'vp-1',
      turnId: 't1',
      data: { type: 'assistant', ts: 2500, message: { id: 'm-a1', content: [{ type: 'text', text: 'Turn 1 finished response.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't1', reason: 'end_turn' },
    });
    const afterT1 = projectSignals(3000).items.find((x) => x.sessionId === 's-1');
    expect(afterT1?.kind).toBe('unread');
    expect(afterT1?.preview).toBe('Turn 1 finished response.');

    // Stale detail.running=true in sessionsStore MUST NOT keep s-1 stuck in running once vpStatuses settled idle
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      event: { type: 'vp_status_changed', sessionId: 's-1', vpId: 'vp-1', state: 'idle' },
    });
    const afterIdleWithStaleSnapshot = projectSignals(3100, [{ id: 's-1', agentId: 'ag-1', running: true, runningVpCount: 1 }])
      .items.find((x) => x.sessionId === 's-1');
    expect(afterIdleWithStaleSnapshot?.kind).toBe('unread');
    expect(afterIdleWithStaleSnapshot?.preview).toBe('Turn 1 finished response.');

    // Turn 2 begins: live user message + vp_turn_start('t2') + thinking -> MUST be running with live status, NEVER Turn 1's response!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      data: { type: 'user', ts: 4000, message: { id: 'm-u2', content: 'Now check deployment logs' } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't2', ts: 4100 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_status_changed', sessionId: 's-1', vpId: 'vp-1', turnId: 't2', state: 'thinking', since: 4100 },
    });
    const t2Thinking = projectSignals(4200).items.find((x) => x.sessionId === 's-1');
    expect(t2Thinking?.kind).toBe('running');
    expect(t2Thinking?.hasLiveReply).toBe(false);
    expect(t2Thinking?.preview).toBe('Thinking…');
    expect(t2Thinking?.preview).not.toContain('Turn 1');

    // Turn 2 invokes a tool (Bash) before writing text -> shows tool name, STILL never Turn 1's response!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      vpId: 'vp-1',
      turnId: 't2',
      data: { type: 'assistant', ts: 4300, message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }] } },
    });
    const t2Tool = projectSignals(4400).items.find((x) => x.sessionId === 's-1');
    expect(t2Tool?.kind).toBe('running');
    expect(t2Tool?.preview).toBe('Running Bash…');
    expect(t2Tool?.preview).not.toContain('Turn 1');

    // Turn 2 starts streaming actual Turn 2 text -> stays running, shows Turn 2 live text + Running chip
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      vpId: 'vp-1',
      turnId: 't2',
      data: { type: 'assistant', ts: 4600, message: { id: 'm-a2', content: [{ type: 'text', text: 'Turn 2 live stream answer.' }] } },
    });
    const t2Streaming = projectSignals(4700).items.find((x) => x.sessionId === 's-1');
    expect(t2Streaming?.kind).toBe('running');
    expect(t2Streaming?.hasLiveReply).toBe(true);
    expect(t2Streaming?.preview).toBe('Turn 2 live stream answer.');

    // CosmosSignalStream renders the Running chip on running cards (both floating and popover)
    vi.stubGlobal('Vue', Vue);
    const sigWrapper = mount(CosmosSignalStream, {
      props: {
        items: [t2Streaming],
        runningCount: 1,
        unreadCount: 0,
        waitingCount: 0,
        badgeCount: 0,
        drawerOpen: false,
        isCompact: false,
        previewMode: '2',
      },
      global: { config: { globalProperties: { $t: (k) => k } } },
    });
    expect(sigWrapper.find('.cosmos-signal-card.is-running .cosmos-signal-chip.is-running').text()).toBe('cosmos.signals.runningBadge');
    sigWrapper.unmount();

    // Turn 2 completes -> unread shows Turn 2 final response
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't2', reason: 'end_turn' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      event: { type: 'vp_status_changed', sessionId: 's-1', vpId: 'vp-1', state: 'idle' },
    });
    const afterT2 = projectSignals(5000).items.find((x) => x.sessionId === 's-1');
    expect(afterT2?.kind).toBe('unread');
    expect(afterT2?.preview).toBe('Turn 2 live stream answer.');

    // Turn 3 ends cleanly with ZERO assistant text -> MUST NOT resurrect Turn 2's reply!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't3', ts: 6000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't3', reason: 'end_turn' },
    });
    const afterEmptyT3 = projectSignals(6500).items.find((x) => x.sessionId === 's-1');
    expect(afterEmptyT3?.kind).toBe('unread');
    expect(afterEmptyT3?.preview).toBe('Response ready');
    expect(afterEmptyT3?.preview).not.toContain('Turn 2');

    // Background session with prior cached reply + silent sub-agent handoff (no text in this turn):
    // MUST stay running showing sub-agent status, NOT unread showing prior reply!
    chatStore.recordYeaftSessionPreview('s-bg', 'ag-1', { text: 'Old background turn reply.', turnId: 'bg-t0', at: 7000 });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-bg',
      event: { type: 'vp_turn_start', sessionId: 's-bg', vpId: 'vp-1', turnId: 'bg-t1', ts: 7500 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-bg',
      event: {
        type: 'yeaft_task_event',
        task: { id: 'sub-1', sessionId: 's-bg', kind: 'sub_agent', resultDelivery: 'model_reentry', status: 'running', title: 'reviewer' },
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-bg',
      event: { type: 'vp_turn_end', sessionId: 's-bg', vpId: 'vp-1', turnId: 'bg-t1', reason: 'end_turn' },
    });
    const bgItem = projectSignals(8000).items.find((x) => x.sessionId === 's-bg');
    expect(bgItem?.kind).toBe('running');
    expect(bgItem?.preview).toBe('Sub-agent "reviewer" running…');
    expect(bgItem?.preview).not.toContain('Old background');

    // CLI Chat Turn 2 (user2 after assistant1 while processing) MUST NOT show Turn 1's assistant reply,
    // and CLI currentTool must apply the same inline-tool exclusion (AskUser/TodoWrite) as Yeaft!
    chatStore.messagesMap['cli-1'] = [
      { type: 'user', content: 'CLI Turn 1', timestamp: 1000 },
      { type: 'assistant', content: 'CLI Turn 1 stale answer', timestamp: 2000 },
      { type: 'user', content: 'CLI Turn 2', timestamp: 3000 },
    ];
    chatStore.processingConversations = { 'cli-1': true };
    chatStore.executionStatusMap = { 'cli-1': { currentTool: { name: 'Grep' }, toolHistory: [], lastActivity: 3100 } };
    const cliRunning = projectSignals(3200).items.find((x) => x.sessionId === 'cli-1');
    expect(cliRunning?.kind).toBe('running');
    expect(cliRunning?.preview).toBe('Running Grep…');
    expect(cliRunning?.preview).not.toContain('CLI Turn 1 stale answer');
    chatStore.executionStatusMap['cli-1'].currentTool = { name: 'AskUser' };
    const cliInlineExcluded = projectSignals(3300).items.find((x) => x.sessionId === 'cli-1');
    expect(cliInlineExcluded?.preview).toBe('Working…');

    // sendYeaftSessionMessage marks processing & starts a new preview root even when BOTH
    // yeaftConversationIdsByAgent and yeaftConversationId are empty, WITHOUT consuming Classic unread state!
    chatStore.yeaftConversationIdsByAgent = {};
    chatStore.yeaftConversationId = null;
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-1:s-1': true };
    expect(chatStore.sendYeaftSessionMessage({ groupId: 's-1', text: 'Send without conv id yet' })).toBe(true);
    expect(chatStore.isYeaftSessionProcessing('s-1', 'ag-1')).toBe(true);
    expect(chatStore.isYeaftSessionUnread('s-1', 'ag-1')).toBe(true);
    expect(chatStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s-1']?.inFlight).toBe(true);

    // 3. Dedicated turn-ownership, wire-order, fan-out, reconnect, receipt & UI badge regressions
    chatStore.yeaftConversationIdsByAgent = { 'ag-1': 'yeaft_ag-1' };
    chatStore.yeaftConversationId = 'yeaft_ag-1';
    chatStore.messagesMap['yeaft_ag-1'] = [];
    chatStore.yeaftSessionReplyPreviewByKey = {};
    chatStore.yeaftUnreadSessionKeys = {};
    chatStore.yeaftProcessingSessions = {};
    chatStore.yeaftSessionTurnsBySession = {};
    chatStore.activeVpTurns = {};
    chatStore.vpStatuses = {};
    chatStore.yeaftActiveTasksBySession = {};
    chatStore.yeaftQueryProgressByTurn = {};
    chatStore.yeaftLiveToolExecutions = {};
    chatStore.chatHistoryConnectionGeneration = 1;

    // 3a. Strict execution identity: untagged completed live row MUST NOT be borrowed by a later textless execution,
    //     and punctuation-only user row (`***`) still establishes a user boundary identically in extraction & projection.
    const untaggedTranscript = [
      { type: 'user', sessionId: 's-1', content: 'Old prompt', timestamp: 1000 },
      { type: 'assistant', sessionId: 's-1', content: 'Old untagged reply', timestamp: 1500, status: 'completed' },
    ];
    expect(extractLatestAssistantPreview(untaggedTranscript, 's-1', 'turn-scheduled-1').text).toBe('');
    const punctUserTranscript = [
      { type: 'assistant', sessionId: 's-1', content: 'Older untagged reply', timestamp: 1500 },
      { type: 'user', sessionId: 's-1', content: '***', timestamp: 2000 },
    ];
    expect(extractLatestAssistantPreview(punctUserTranscript, 's-1', null).text).toBe('');

    // 3b. Blocker 1: Late `result` for execution A arriving AFTER execution B completed MUST NOT overwrite B's reply,
    //     and a late `route_forward` result MUST NOT write a reply at all.
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-A', userTurnId: 'ut-A', ts: 10000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-A', userTurnId: 'ut-A',
      data: { type: 'assistant', ts: 10100, message: { id: 'm-aA', content: [{ type: 'text', text: 'Answer from A.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-A', userTurnId: 'ut-A', reason: 'end_turn' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-B', userTurnId: 'ut-B', ts: 11000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-B', userTurnId: 'ut-B',
      data: { type: 'assistant', ts: 11100, message: { id: 'm-aB', content: [{ type: 'text', text: 'Newer answer from B.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-B', userTurnId: 'ut-B', reason: 'end_turn' },
    });
    // Now deliver A's late provider `result` AFTER B completed (with a newer timestamp!)
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-A', userTurnId: 'ut-A',
      data: { type: 'result', ts: 12000, result_text: '' },
    });
    const afterLateA = projectSignals(12500).items.find((x) => x.sessionId === 's-1');
    expect(afterLateA?.kind).toBe('unread');
    expect(afterLateA?.preview).toBe('Newer answer from B.');
    // And a `route_forward` result must NOT overwrite B either
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-RF', userTurnId: 'ut-RF', ts: 12600 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-RF', userTurnId: 'ut-RF',
      data: { type: 'assistant', ts: 12650, message: { id: 'm-rf', content: [{ type: 'text', text: 'Forwarding to specialist...' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-RF', userTurnId: 'ut-RF', reason: 'route_forward' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-RF', userTurnId: 'ut-RF',
      data: { type: 'result', ts: 12700, result_text: '' },
    });
    const afterRouteForward = projectSignals(12800).items.find((x) => x.sessionId === 's-1');
    expect(afterRouteForward?.kind).toBe('unread');
    expect(afterRouteForward?.preview).toBe('Newer answer from B.');

    // 3c. Blocker 2a: Parallel user turns — Turn A streaming while separate user Turn B starts silently:
    //     Signal Stream MUST select Turn B and show Turn B's live status, NEVER bleeding A's streaming text!
    chatStore.messagesMap['yeaft_ag-1'] = [
      { id: 'u-pA', type: 'user', sessionId: 's-1', userTurnId: 'ut-pA', content: 'Parallel A', timestamp: 20000 },
      { id: 'a-pA', type: 'assistant', sessionId: 's-1', turnId: 't-pA', userTurnId: 'ut-pA', content: 'Parallel A streaming output', isStreaming: true, status: 'pending', timestamp: 20100 },
      { id: 'u-pB', type: 'user', sessionId: 's-1', userTurnId: 'ut-pB', content: 'Parallel B', timestamp: 20500 },
    ];
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns',
        sessionId: 's-1',
        turns: [
          { userTurnId: 'ut-pA', userMessageId: 'u-pA', startedAt: 20000, state: 'running', executions: [{ vpId: 'vp-1', turnId: 't-pA', threadId: 'th-A', state: 'running' }] },
          { userTurnId: 'ut-pB', userMessageId: 'u-pB', startedAt: 20500, state: 'running', executions: [{ vpId: 'vp-1', turnId: 't-pB', threadId: 'th-B', state: 'queued' }] },
        ],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-pA', userTurnId: 'ut-pA',
      data: { type: 'assistant', ts: 20200, message: { id: 'a-pA', content: [{ type: 'text', text: 'Parallel A streaming output' }] } },
    });
    const parallelSilentB = projectSignals(20600).items.find((x) => x.sessionId === 's-1');
    expect(parallelSilentB?.kind).toBe('running');
    expect(parallelSilentB?.hasLiveReply).toBe(false);
    expect(parallelSilentB?.preview).toBe('Queued…');
    expect(parallelSilentB?.preview).not.toContain('Parallel A');

    // 3d. Blocker 2b: Same-root VP fan-out — VP-1 finishes with text, then tool-only VP-2 finishes empty:
    //     Root MUST retain VP-1's answer instead of erasing it to "Response ready"!
    chatStore.messagesMap['yeaft_ag-1'] = [
      { id: 'u-fan', type: 'user', sessionId: 's-1', userTurnId: 'ut-fan', content: 'Audit auth', timestamp: 30000 },
    ];
    chatStore.yeaftSessionTurnsBySession = {};
    chatStore.activeVpTurns = {};
    chatStore.vpStatuses = {};
    chatStore.yeaftProcessingSessions = {};
    chatStore.yeaftSessionReplyPreviewByKey = {};
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns',
        sessionId: 's-1',
        turns: [{
          userTurnId: 'ut-fan',
          userMessageId: 'u-fan',
          startedAt: 30000,
          state: 'running',
          executions: [
            { vpId: 'vp-1', turnId: 't-fan-1', threadId: 'main', state: 'running' },
            { vpId: 'vp-2', turnId: 't-fan-2', threadId: 'main', state: 'running' },
          ],
        }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-fan-1', userTurnId: 'ut-fan', ts: 30010 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-2', turnId: 't-fan-2', userTurnId: 'ut-fan', ts: 30020 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-fan-1', userTurnId: 'ut-fan',
      data: { type: 'assistant', ts: 30100, message: { id: 'm-fan-1', content: [{ type: 'text', text: 'VP-1 security audit passed.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-fan-1', userTurnId: 'ut-fan', reason: 'end_turn' },
    });
    // VP-2 finishes with zero text (tool-only)
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-2', turnId: 't-fan-2', userTurnId: 'ut-fan', reason: 'end_turn' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns',
        sessionId: 's-1',
        turns: [{
          userTurnId: 'ut-fan',
          userMessageId: 'u-fan',
          startedAt: 30000,
          endedAt: 30500,
          state: 'completed',
          executions: [
            { vpId: 'vp-1', turnId: 't-fan-1', threadId: 'main', state: 'completed' },
            { vpId: 'vp-2', turnId: 't-fan-2', threadId: 'main', state: 'completed' },
          ],
        }],
      },
    });
    const afterFanOut = projectSignals(30600).items.find((x) => x.sessionId === 's-1');
    expect(afterFanOut?.kind).toBe('unread');
    expect(afterFanOut?.preview).toBe('VP-1 security audit passed.');

    // 3e. Major 2: Reconnect with incremented connectionGeneration & empty idle `vp_status_snapshot`
    //     reconciles stale background `yeaftSessionTurnsBySession` + `inFlight` previews AND overrides stale `detail.running=true`!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: {
        type: 'session_turns',
        sessionId: 's-bg',
        turns: [{ userTurnId: 'ut-old-bg', userMessageId: 'u-old-bg', startedAt: 40000, state: 'running', executions: [{ vpId: 'vp-1', turnId: 't-old-bg', threadId: 'main', state: 'running' }] }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-old-bg', userTurnId: 'ut-old-bg',
      data: { type: 'assistant', ts: 40100, message: { id: 'm-old-bg', content: [{ type: 'text', text: 'Pre-disconnect stream...' }] } },
    });
    // Simulate browser reconnect: generation increments, Agent sends unscoped empty idle `vp_status_snapshot`
    chatStore.chatHistoryConnectionGeneration = 2;
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1',
      event: { type: 'vp_status_snapshot', statuses: [] },
    });
    expect(chatStore.isYeaftSessionProcessing('s-bg', 'ag-1')).toBe(false);
    expect(chatStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s-bg']?.inFlight).toBe(false);
    const afterReconnectIdle = projectSignals(41000, [{ id: 's-bg', agentId: 'ag-1', running: true, runningVpCount: 1 }])
      .items.find((x) => x.sessionId === 's-bg');
    expect(afterReconnectIdle).toBeUndefined();

    // 3f. Major 3 & Major 4: Expired / unmatched auto-route receipt MUST be side-effect-free (no unread clearing, no inFlight)
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-1:s-1': true };
    const { handleYeaftSessionRouted: handleRouted } = await import('../../web/stores/helpers/yeaft-auto-route.js');
    expect(handleRouted(chatStore, {
      ok: true,
      agentId: 'ag-1',
      requestId: 'expired-req-999',
      sessionId: 's-1',
      decision: 'matched',
      delivery: 'queued',
    })).toBe(false);
    expect(chatStore.isYeaftSessionUnread('s-1', 'ag-1')).toBe(true);
    expect(chatStore.isYeaftSessionProcessing('s-1', 'ag-1')).toBe(false);
    expect(chatStore.yeaftSessionReplyPreviewByKey['yeaft:ag-1:s-1']?.inFlight).toBe(false);

    // 3g. Major 5: Silent `model_reentry` handoff WITH pre-existing unread flag MUST still show running sub-agent,
    //     while explicit `resultDelivery: 'status_only'` on `kind: 'sub_agent'` MUST NOT mark running!
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-1:s-bg': true };
    chatStore.yeaftSessionReplyPreviewByKey = {};
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: { type: 'vp_turn_start', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-silent-sub', userTurnId: 'ut-silent-sub', ts: 50000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: {
        type: 'yeaft_task_event',
        task: {
          id: 'sub-reentry-1',
          sessionId: 's-bg',
          kind: 'sub_agent',
          resultDelivery: 'model_reentry',
          status: 'running',
          title: 'deep-reviewer',
          source: { userTurnId: 'ut-silent-sub' },
        },
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: { type: 'vp_turn_end', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-silent-sub', userTurnId: 'ut-silent-sub', reason: 'end_turn' },
    });
    const silentWithPreExistingUnread = projectSignals(50500).items.find((x) => x.sessionId === 's-bg');
    expect(silentWithPreExistingUnread?.kind).toBe('running');
    expect(silentWithPreExistingUnread?.preview).toBe('Sub-agent "deep-reviewer" running…');

    // Explicit `status_only` on a `sub_agent` MUST NOT keep session running
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: {
        type: 'yeaft_task_event',
        task: {
          id: 'sub-reentry-1',
          sessionId: 's-bg',
          kind: 'sub_agent',
          resultDelivery: 'status_only',
          status: 'running',
          title: 'status-only-sub',
          source: { userTurnId: 'ut-silent-sub' },
        },
      },
    });
    const statusOnlySub = projectSignals(50600).items.find((x) => x.sessionId === 's-bg');
    expect(statusOnlySub?.kind).toBe('unread');

    // 3h. Minor 1: After `tool_end`, `queryProgress.waitingStage === 'provider'` beats stale broker `state: 'tool'`
    chatStore.yeaftActiveTasksBySession = {};
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-phase', userTurnId: 'ut-phase', ts: 60000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_status_changed', sessionId: 's-1', vpId: 'vp-1', turnId: 't-phase', state: 'tool', since: 60010 },
    });
    chatStore.yeaftQueryProgressByTurn = {
      'qp-1': {
        agentId: 'ag-1',
        conversationId: 'yeaft_ag-1',
        connectionGeneration: 2,
        progress: { sessionId: 's-1', vpId: 'vp-1', turnId: 't-phase', waitingStage: 'provider', revision: 2 },
      },
    };
    const afterToolEndProvider = projectSignals(60100).items.find((x) => x.sessionId === 's-1');
    expect(afterToolEndProvider?.kind).toBe('running');
    expect(afterToolEndProvider?.preview).toBe('Thinking…');

    // 3i. Minor 2: Running card with failed scheduled task renders BOTH Running AND Failed chips in text
    const runningFailedWrapper = mount(CosmosSignalStream, {
      props: {
        items: [{
          ...afterToolEndProvider,
          isError: true,
          scheduledTask: { id: 'sched-err-1', taskName: 'Nightly', status: 'failed', error: 'Boom' },
        }],
        runningCount: 1,
        unreadCount: 0,
        waitingCount: 0,
        badgeCount: 0,
        drawerOpen: false,
        isCompact: false,
        previewMode: '2',
      },
      global: { config: { globalProperties: { $t: (k) => k } } },
    });
    expect(runningFailedWrapper.find('.cosmos-signal-chip.is-running').text()).toBe('cosmos.signals.runningBadge');
    expect(runningFailedWrapper.find('.cosmos-signal-chip.is-error').text()).toContain('cosmos.signals.failedBadge');
    runningFailedWrapper.unmount();

    // 4. Round 2 deep wire-order & lifecycle edge regressions (B1, B2, M1, M2, M3, M4, m1)
    const resetRuntime = () => {
      chatStore.connectionState = 'connected';
      chatStore.messagesMap['yeaft_ag-1'] = [];
      chatStore.yeaftSessionReplyPreviewByKey = {};
      chatStore.yeaftUnreadSessionKeys = {};
      chatStore.yeaftProcessingSessions = {};
      chatStore.yeaftSessionTurnsBySession = {};
      chatStore.activeVpTurns = {};
      chatStore.vpStatuses = {};
      chatStore.yeaftActiveTasksBySession = {};
      chatStore.yeaftQueryProgressByTurn = {};
      chatStore.yeaftLiveToolExecutions = {};
      chatStore.scheduledTaskNotifications = [];
      chatStore.yeaftVpStatusSnapshotByAgent = {};
      chatStore.yeaftVpStatusSnapshotBySession = {};
      chatStore.chatHistoryConnectionGeneration = 3;
    };

    // 4a (B1): Production `session_turns(completed) -> vp_turn_end(route_forward)` order followed by
    //          textless receiving VP MUST NOT publish the sender's handoff prose as the unread answer!
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [{ userTurnId: 'ut-ho', userMessageId: 'u-ho', startedAt: 70000, state: 'running', executions: [{ vpId: 'vp-1', turnId: 't-ho-src', threadId: 'main', state: 'running' }] }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-ho-src', userTurnId: 'ut-ho', ts: 70010 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-ho-src', userTurnId: 'ut-ho',
      data: { type: 'assistant', ts: 70050, message: { id: 'm-ho-src', content: [{ type: 'text', text: 'Handing off to specialist VP...' }] } },
    });
    // Agent emits `session_turns` with `t-ho-src` marked `completed` BEFORE `vp_turn_end(route_forward)`!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [{
          userTurnId: 'ut-ho', userMessageId: 'u-ho', startedAt: 70000, state: 'running',
          executions: [
            { vpId: 'vp-1', turnId: 't-ho-src', threadId: 'main', state: 'completed' },
            { vpId: 'vp-2', turnId: 't-ho-dst', threadId: 'main', state: 'running' },
          ],
        }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-ho-src', userTurnId: 'ut-ho', reason: 'route_forward' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-2', turnId: 't-ho-dst', userTurnId: 'ut-ho', ts: 70100 },
    });
    // Receiving VP finishes textless
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [{
          userTurnId: 'ut-ho', userMessageId: 'u-ho', startedAt: 70000, endedAt: 70200, state: 'completed',
          executions: [
            { vpId: 'vp-1', turnId: 't-ho-src', threadId: 'main', state: 'completed' },
            { vpId: 'vp-2', turnId: 't-ho-dst', threadId: 'main', state: 'completed' },
          ],
        }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-2', turnId: 't-ho-dst', userTurnId: 'ut-ho', reason: 'end_turn' },
    });
    const afterHandoff = projectSignals(70300).items.find((x) => x.sessionId === 's-1');
    expect(afterHandoff?.kind).toBe('unread');
    expect(afterHandoff?.preview).toBe('Response ready');
    expect(afterHandoff?.preview).not.toContain('Handing off');

    // 4b (B2): Optimistic send B while parallel Turn A is streaming suppresses A's stream & shows Queued
    //          until routed (`supplement` merges back into A; `new` keeps B queued until execution IDs arrive).
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [{ userTurnId: 'ut-stream-A', userMessageId: 'u-A', startedAt: 71000, state: 'running', executions: [{ vpId: 'vp-1', turnId: 't-stream-A', threadId: 'th-A', state: 'running' }] }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stream-A', userTurnId: 'ut-stream-A',
      data: { type: 'assistant', ts: 71050, message: { id: 'm-sA', content: [{ type: 'text', text: 'Turn A live stream prose' }] } },
    });
    expect(projectSignals(71060).items.find((x) => x.sessionId === 's-1')?.preview).toBe('Turn A live stream prose');
    // User sends Turn B while Turn A is still streaming -> card MUST switch to Queued and suppress Turn A's text!
    expect(chatStore.sendYeaftSessionMessage({ groupId: 's-1', text: 'Separate question B' })).toBe(true);
    const optimisticB = projectSignals(71100).items.find((x) => x.sessionId === 's-1');
    expect(optimisticB?.kind).toBe('running');
    expect(optimisticB?.preview).toBe('Queued…');
    expect(optimisticB?.preview).not.toContain('Turn A');
    // If routed as `new`, stays Queued until B receives execution IDs
    const sentBId = chatStore.sendWsMessage.mock.lastCall[0].id;
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'user_message_routed', sessionId: 's-1', messageId: sentBId, userTurnId: 'ut-new-B', relation: 'new' },
    });
    const routedNewB = projectSignals(71120).items.find((x) => x.sessionId === 's-1');
    expect(routedNewB?.preview).toBe('Queued…');
    expect(routedNewB?.preview).not.toContain('Turn A');
    // Sending another prompt that routes as `supplement` to A merges cleanly back into A
    expect(chatStore.sendYeaftSessionMessage({ groupId: 's-1', text: 'Add detail to A' })).toBe(true);
    const sentSupId = chatStore.sendWsMessage.mock.lastCall[0].id;
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'user_message_routed', sessionId: 's-1', messageId: sentSupId, userTurnId: 'ut-stream-A', relation: 'supplement' },
    });
    // Still sees ut-new-B as newer pending root; once ut-new-B finishes/cancels, A resumes cleanly
    chatStore.recordYeaftSessionPreview('s-1', 'ag-1', { cancelTurn: true, rootId: 'ut-new-B', reason: 'aborted' });
    expect(projectSignals(71150).items.find((x) => x.sessionId === 's-1')?.preview).toBe('Turn A live stream prose');

    // 4c (M1): Reconnect empty idle `vp_status_snapshot` with unread flag & NO transcript MUST NOT expose
    //          discarded streaming text as a finished unread reply!
    resetRuntime();
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-1:s-bg': true };
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: { type: 'vp_turn_start', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-disc', userTurnId: 'ut-disc', ts: 72000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-disc', userTurnId: 'ut-disc',
      data: { type: 'assistant', ts: 72050, message: { id: 'm-disc', content: [{ type: 'text', text: 'Interrupted half-written stream' }] } },
    });
    chatStore.messagesMap['yeaft_ag-1'] = []; // no loaded transcript
    chatStore.chatHistoryConnectionGeneration = 4;
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1',
      event: { type: 'vp_status_snapshot', statuses: [] },
    });
    const afterEmptyReconUnread = projectSignals(72200).items.find((x) => x.sessionId === 's-bg');
    expect(afterEmptyReconUnread?.kind).toBe('unread');
    expect(afterEmptyReconUnread?.preview).toBe('Response ready');
    expect(afterEmptyReconUnread?.preview).not.toContain('Interrupted half-written stream');

    // 4d (M2): Unmatched auto-route receipt does NOT mutate yeaftLastAutoRouteResult, AND a matched legacy
    //          receipt arriving AFTER turn completion does NOT resurrect yeaftProcessingSessions!
    resetRuntime();
    chatStore.yeaftLastAutoRouteResult = { ok: true, sessionId: 'prev-marker' };
    expect(handleRouted(chatStore, {
      ok: true, agentId: 'ag-1', requestId: 'ghost-req', sessionId: 's-1', decision: 'matched',
    })).toBe(false);
    expect(chatStore.yeaftLastAutoRouteResult?.sessionId).toBe('prev-marker');
    chatStore.agents = [{ id: 'ag-1', name: 'Earth-Mac', online: true, capabilities: ['session_auto_route'] }];
    const legacyRoutePromise = chatStore.sendYeaftAutoRouteMessage({ agentId: 'ag-1', text: 'Fast legacy turn' });
    const legacyReqId = chatStore.sendWsMessage.mock.lastCall[0].requestId;
    // Turn completes BEFORE legacy receipt arrives!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-fast', userTurnId: 'ut-fast', ts: Date.now() },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-fast', userTurnId: 'ut-fast',
      data: { type: 'assistant', ts: Date.now() + 1, message: { id: 'm-fast', content: [{ type: 'text', text: 'Fast reply done.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-fast', userTurnId: 'ut-fast', reason: 'end_turn' },
    });
    // Now matched legacy receipt (no `delivery`) arrives late
    expect(chatStore.handleYeaftSessionRouted({
      ok: true, agentId: 'ag-1', requestId: legacyReqId, sessionId: 's-1', decision: 'matched',
    })).toBe(true);
    await legacyRoutePromise;
    expect(chatStore.isYeaftSessionProcessing('s-1', 'ag-1')).toBe(false);

    // 4e (M3): Read interim reply + running model_reentry task + unrelated scheduled failure notice:
    //          MUST stay Running showing sub-agent status (with Failed chip data), NOT drop running task!
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: { type: 'vp_turn_start', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-m3', userTurnId: 'ut-m3', ts: 73000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-m3', userTurnId: 'ut-m3',
      data: { type: 'assistant', ts: 73050, message: { id: 'm-m3', content: [{ type: 'text', text: 'Interim reply already read by user.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: {
        type: 'yeaft_task_event',
        task: { id: 'sub-m3', sessionId: 's-bg', kind: 'sub_agent', resultDelivery: 'model_reentry', status: 'running', title: 'audit-agent', source: { userTurnId: 'ut-m3' } },
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: { type: 'vp_turn_end', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-m3', userTurnId: 'ut-m3', reason: 'end_turn' },
    });
    // User reads the interim reply, then an unrelated scheduled failure arrives through the REAL
    // `scheduled_task_notification` handler (which also sets Classic `markYeaftSessionUnread`)!
    chatStore.markYeaftSessionRead('s-bg', 'ag-1');
    chatStore.handleYeaftOutput({
      agentId: 'ag-1',
      conversationId: 'yeaft_ag-1',
      sessionId: 's-bg',
      event: {
        type: 'scheduled_task_notification',
        sessionId: 's-bg',
        runId: 'run-m3',
        taskName: 'Cron',
        status: 'failed',
        error: 'Exit 1',
        finishedAt: 73200,
      },
    });
    expect(chatStore.isYeaftSessionUnread('s-bg', 'ag-1')).toBe(true);
    const m3Item = projectSignals(73300).items.find((x) => x.sessionId === 's-bg');
    expect(m3Item?.kind).toBe('running');
    expect(m3Item?.preview).toBe('Sub-agent "audit-agent" running…');
    expect(m3Item?.isError).toBe(true);

    // 4f (M4): Complete A, complete B, then reopen A via model_reentry -> after reopened A completes,
    //          settled projection MUST keep A's new answer (NOT fall back to B)!
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rA1', userTurnId: 'ut-rA', ts: 80000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rA1', userTurnId: 'ut-rA',
      data: { type: 'assistant', ts: 80100, message: { id: 'm-rA1', content: [{ type: 'text', text: 'Initial A reply.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rA1', userTurnId: 'ut-rA', reason: 'end_turn' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rB1', userTurnId: 'ut-rB', ts: 81000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rB1', userTurnId: 'ut-rB',
      data: { type: 'assistant', ts: 81100, message: { id: 'm-rB1', content: [{ type: 'text', text: 'Middle B reply.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rB1', userTurnId: 'ut-rB', reason: 'end_turn' },
    });
    // Now reopen A (startedAt stays 80000 < B's 81000; activeSince=82000 while live, then endedAt=83000 on settle)
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [
          { userTurnId: 'ut-rA', userMessageId: 'u-rA', startedAt: 80000, activeSince: 82000, state: 'running', executions: [{ vpId: 'vp-1', turnId: 't-rA1', threadId: 'main', state: 'completed' }, { vpId: 'vp-1', turnId: 't-rA2', threadId: 'main', state: 'running' }] },
          { userTurnId: 'ut-rB', userMessageId: 'u-rB', startedAt: 81000, endedAt: 81500, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-rB1', threadId: 'main', state: 'completed' }] },
        ],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rA2', userTurnId: 'ut-rA', ts: 82010 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rA2', userTurnId: 'ut-rA',
      data: { type: 'assistant', ts: 82500, message: { id: 'm-rA2', content: [{ type: 'text', text: 'Reopened A final answer.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-rA2', userTurnId: 'ut-rA', reason: 'end_turn' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [
          { userTurnId: 'ut-rA', userMessageId: 'u-rA', startedAt: 80000, endedAt: 83000, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-rA1', threadId: 'main', state: 'completed' }, { vpId: 'vp-1', turnId: 't-rA2', threadId: 'main', state: 'completed' }] },
          { userTurnId: 'ut-rB', userMessageId: 'u-rB', startedAt: 81000, endedAt: 81500, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-rB1', threadId: 'main', state: 'completed' }] },
        ],
      },
    });
    const afterReopenA = projectSignals(83100).items.find((x) => x.sessionId === 's-1');
    expect(afterReopenA?.kind).toBe('unread');
    expect(afterReopenA?.preview).toBe('Reopened A final answer.');

    // 4g (m1 + R3-5): Explicit `cancelling` on the selected root takes precedence over stale `provider` progress
    //                 AND over already-streamed live prose on the signal card & summary (without wiping transcript!)
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop', userTurnId: 'ut-stop', ts: 90000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop', userTurnId: 'ut-stop',
      data: { type: 'assistant', ts: 90020, message: { id: 'm-stop-1', content: [{ type: 'text', text: 'Already streamed prose before Stop' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [{ userTurnId: 'ut-stop', userMessageId: 'u-stop', startedAt: 90000, state: 'cancelling', executions: [{ vpId: 'vp-1', turnId: 't-stop', threadId: 'main', state: 'cancelling' }] }],
      },
    });
    chatStore.yeaftQueryProgressByTurn = {
      'qp-stop': {
        agentId: 'ag-1', conversationId: 'yeaft_ag-1', connectionGeneration: 3,
        progress: { sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop', waitingStage: 'provider', revision: 3 },
      },
    };
    const stoppingItem = projectSignals(90100).items.find((x) => x.sessionId === 's-1');
    expect(stoppingItem?.kind).toBe('running');
    expect(stoppingItem?.hasLiveReply).toBe(false);
    expect(stoppingItem?.preview).toBe('Stopping…');
    expect(stoppingItem?.session?.summary).toBe('Stopping…');
    // Streamed prose remains intact in the conversation transcript
    expect((chatStore.messagesMap['yeaft_ag-1'] || []).some((m) => String(m.content || '').includes('Already streamed prose before Stop'))).toBe(true);

    // 4h (R3-2): Turn A completes while optimistic send B is still routing -> B stays Running (Queued…)
    //            until B is rejected/cancelled, after which session settles cleanly.
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-finA', userTurnId: 'ut-finA', ts: 91000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-finA', userTurnId: 'ut-finA',
      data: { type: 'assistant', ts: 91050, message: { id: 'm-finA', content: [{ type: 'text', text: 'Turn A finished text.' }] } },
    });
    expect(chatStore.sendYeaftSessionMessage({ groupId: 's-1', text: 'Optimistic B while A finishes' })).toBe(true);
    const pendingBId = chatStore.sendWsMessage.mock.lastCall[0].id;
    // Turn A finishes BEFORE B receives user_message_routed or execution IDs!
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-finA', userTurnId: 'ut-finA', reason: 'end_turn' },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1',
      event: { type: 'vp_status_changed', sessionId: 's-1', vpId: 'vp-1', state: 'idle' },
    });
    expect(chatStore.isYeaftSessionProcessing('s-1', 'ag-1')).toBe(true);
    const whileBRouting = projectSignals(91200).items.find((x) => x.sessionId === 's-1');
    expect(whileBRouting?.kind).toBe('running');
    expect(whileBRouting?.preview).toBe('Queued…');
    // Server rejects B -> pending root is cancelled and session cleanly drops back to settled A
    const { handleMessage } = await import('../../web/stores/helpers/messageHandler.js');
    handleMessage(chatStore, {
      type: 'error',
      agentId: 'ag-1',
      sessionId: 's-1',
      clientMessageId: pendingBId,
      message: 'Session dispatch failed',
    });
    expect(chatStore.isYeaftSessionProcessing('s-1', 'ag-1')).toBe(false);
    const afterBRejected = projectSignals(91300).items.find((x) => x.sessionId === 's-1');
    expect(afterBRejected?.kind).toBe('unread');
    expect(afterBRejected?.preview).toBe('Turn A finished text.');

    // 4i (R3-3): Reconnect where `session_turns(completed)` arrives BEFORE idle `vp_status_snapshot`
    //            with missed `vp_turn_end` MUST NOT promote pre-disconnect stream or missed handoff prose!
    resetRuntime();
    chatStore.yeaftUnreadSessionKeys = { 'yeaft:ag-1:s-bg': true };
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: { type: 'vp_turn_start', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-miss', userTurnId: 'ut-miss', ts: 92000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg', vpId: 'vp-1', turnId: 't-miss', userTurnId: 'ut-miss',
      data: { type: 'assistant', ts: 92050, message: { id: 'm-miss', content: [{ type: 'text', text: 'Pre-disconnect stream or handoff prose' }] } },
    });
    // Disconnect & reconnect: Agent sends `session_turns(completed)` BEFORE idle `vp_status_snapshot` (no vp_turn_end!)
    chatStore.chatHistoryConnectionGeneration = 5;
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-bg',
      event: {
        type: 'session_turns', sessionId: 's-bg',
        turns: [{ userTurnId: 'ut-miss', userMessageId: 'u-miss', startedAt: 92000, endedAt: 92100, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-miss', threadId: 'main', state: 'completed' }] }],
      },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1',
      event: { type: 'vp_status_snapshot', statuses: [] },
    });
    const afterMissedTerminal = projectSignals(92200).items.find((x) => x.sessionId === 's-bg');
    expect(afterMissedTerminal?.kind).toBe('unread');
    expect(afterMissedTerminal?.preview).toBe('Response ready');
    expect(afterMissedTerminal?.preview).not.toContain('Pre-disconnect stream');

    // 4j (R3-4): Newer uncached settled root in `session_turns` with no loaded transcript MUST NOT fall
    //            through to an older cached root's `cachedPreview.text`!
    resetRuntime();
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-old-c', userTurnId: 'ut-old-c', ts: 93000 },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', vpId: 'vp-1', turnId: 't-old-c', userTurnId: 'ut-old-c',
      data: { type: 'assistant', ts: 93050, message: { id: 'm-old-c', content: [{ type: 'text', text: 'Older cached A answer.' }] } },
    });
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-old-c', userTurnId: 'ut-old-c', reason: 'end_turn' },
    });
    chatStore.messagesMap['yeaft_ag-1'] = []; // no loaded transcript
    // Newer uncached root B settled offline and appears in `session_turns`
    chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1',
      event: {
        type: 'session_turns', sessionId: 's-1',
        turns: [
          { userTurnId: 'ut-old-c', userMessageId: 'u-old-c', startedAt: 93000, endedAt: 93100, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-old-c', threadId: 'main', state: 'completed' }] },
          { userTurnId: 'ut-offline-B', userMessageId: 'u-offline-B', startedAt: 94000, endedAt: 94500, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-offline-B', threadId: 'main', state: 'completed' }] },
        ],
      },
    });
    const uncachedNewerNoTranscript = projectSignals(94600).items.find((x) => x.sessionId === 's-1');
    expect(uncachedNewerNoTranscript?.kind).toBe('unread');
    expect(uncachedNewerNoTranscript?.preview).toBe('Response ready');
    expect(uncachedNewerNoTranscript?.preview).not.toContain('Older cached A answer');
    // When transcript row for B IS loaded with matching turnId, shows B's real answer
    chatStore.messagesMap['yeaft_ag-1'] = [
      { id: 'm-off-B', type: 'assistant', sessionId: 's-1', turnId: 't-offline-B', isHistory: true, content: 'Offline B actual answer.', timestamp: 94400 },
    ];
    const uncachedNewerWithTranscript = projectSignals(94700).items.find((x) => x.sessionId === 's-1');
    expect(uncachedNewerWithTranscript?.preview).toBe('Offline B actual answer.');

    // Agent publishes the aborted session_turns snapshot before vp_turn_end.
    // A stopped attempt is not a new reply; it must not replace an older unread reply.
    resetRuntime();
    const emit = (frame) => chatStore.handleYeaftOutput({
      agentId: 'ag-1', conversationId: 'yeaft_ag-1', sessionId: 's-1', ...frame,
    });
    const turnA = { userTurnId: 'ut-stop-A', userMessageId: 'u-stop-A', startedAt: 95000,
      endedAt: 95100, state: 'completed', executions: [{ vpId: 'vp-1', turnId: 't-stop-A', state: 'completed' }] };
    const turnB = { userTurnId: 'ut-stop-B', userMessageId: 'u-stop-B', startedAt: 96000,
      executions: [{ vpId: 'vp-1', turnId: 't-stop-B', state: 'running' }], state: 'running' };
    emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-A', userTurnId: 'ut-stop-A' } });
    emit({ vpId: 'vp-1', turnId: 't-stop-A', userTurnId: 'ut-stop-A', data: {
      type: 'assistant', ts: 95050, message: { id: 'm-stop-A', content: [{ type: 'text', text: 'Unread A survives Stop.' }] },
    } });
    emit({ event: { type: 'session_turns', sessionId: 's-1', turns: [turnA] } });
    emit({ event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-A', userTurnId: 'ut-stop-A', reason: 'end_turn' } });
    expect(projectSignals(95110).items.find((x) => x.sessionId === 's-1')?.preview).toBe('Unread A survives Stop.');

    emit({ userTurnId: 'ut-stop-B', data: { type: 'user', ts: 96000, message: { id: 'u-stop-B', content: 'New attempt' } } });
    emit({ event: { type: 'session_turns', sessionId: 's-1', turns: [turnA, turnB] } });
    emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B' } });
    expect(projectSignals(96100).items.find((x) => x.sessionId === 's-1')?.kind).toBe('running');
    expect(projectSignals(96100).items.find((x) => x.sessionId === 's-1')?.preview).not.toContain('Unread A');

    const abortedB = { ...turnB, state: 'aborted', endedAt: 96200,
      executions: turnB.executions.map(ex => ({ ...ex, state: 'aborted' })) };
    emit({ event: { type: 'session_turns', sessionId: 's-1', turns: [turnA, abortedB] } });
    emit({ event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B', reason: 'aborted' } });
    emit({ event: { type: 'vp_status_changed', sessionId: 's-1', vpId: 'vp-1', state: 'idle' } });
    const afterStop = projectSignals(96210).items.find((x) => x.sessionId === 's-1');
    expect(afterStop?.kind).toBe('unread');
    expect(afterStop?.preview).toBe('Unread A survives Stop.');

    chatStore.markYeaftSessionRead('s-1', 'ag-1');
    chatStore.markYeaftSessionUnread('s-1', 'ag-1'); // e.g. a later scheduled-task notification
    expect(projectSignals(96220).items.find((x) => x.sessionId === 's-1')?.preview).toBe('Response ready');

    const signal = () => projectSignals(98000).items.find((x) => x.sessionId === 's-1')?.preview;
    function completeUnreadA() {
      resetRuntime();
      emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-A', userTurnId: 'ut-stop-A' } });
      emit({ vpId: 'vp-1', turnId: 't-stop-A', userTurnId: 'ut-stop-A', data: {
        type: 'assistant', ts: 95050, message: { id: 'm-stop-A', content: [{ type: 'text', text: 'Unread A survives Stop.' }] },
      } });
      emit({ event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-A', userTurnId: 'ut-stop-A', reason: 'end_turn' } });
    }

    // An idle broker snapshot alone cannot distinguish a lost end_turn from a Stop.
    completeUnreadA();
    emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B' } });
    chatStore.chatHistoryConnectionGeneration++;
    emit({ event: { type: 'vp_status_snapshot', statuses: [] } });
    expect.soft(signal()).toBe('Response ready');

    // An uncached successful B is still newer than A after Stop/ack clears queued C.
    completeUnreadA();
    const completedB = { ...abortedB, state: 'completed', executions: [{ ...abortedB.executions[0], state: 'completed' }] };
    emit({ event: { type: 'session_turns', turns: [turnA, completedB] } });
    expect(signal()).toBe('Response ready');
    expect(chatStore.sendYeaftSessionMessage({ groupId: 's-1', text: 'Stop before admission' })).toBe(true);
    expect(chatStore.cancelYeaftSession('s-1', { agentId: 'ag-1' })).toBe(true);
    expect.soft(signal()).toBe('Response ready');
    emit({ event: { type: 'yeaft_aborted', sessionId: 's-1', aborted: [] } });
    expect.soft(signal()).toBe('Response ready');

    // The broker calls the sender completed, but its explicit terminal reason is a handoff, not a reply.
    completeUnreadA();
    emit({ userTurnId: 'ut-stop-B', data: { type: 'user', ts: 96000, message: { id: 'u-stop-B', content: 'Delegate first' } } });
    emit({ event: { type: 'session_turns', turns: [turnA, turnB] } });
    emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B' } });
    emit({ event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B', reason: 'route_forward' } });
    const dest = { vpId: 'vp-dest', turnId: 't-stop-destination', state: 'running' };
    const handoffB = { ...turnB, executions: [...completedB.executions, dest] };
    emit({ event: { type: 'session_turns', turns: [turnA, handoffB] } });
    emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: dest.vpId, turnId: dest.turnId, userTurnId: 'ut-stop-B' } });
    emit({ event: { type: 'session_turns', turns: [turnA, {
      ...abortedB, executions: [...completedB.executions, { ...dest, state: 'aborted' }],
    }] } });
    emit({ event: { type: 'vp_turn_end', sessionId: 's-1', vpId: dest.vpId, turnId: dest.turnId, userTurnId: 'ut-stop-B', reason: 'aborted' } });
    expect.soft(signal()).toBe('Unread A survives Stop.');

    // Fan-out: B already has a confirmed reply while another VP is working.
    // The optimistic Stop and an ack arriving before the final VP's end frame
    // both retain B, while the separate uncached B case above stays fenced.
    for (const waitForAck of [false, true]) {
      completeUnreadA();
      emit({ event: { type: 'session_turns', sessionId: 's-1', turns: [turnA, turnB] } });
      emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B' } });
      emit({ event: { type: 'vp_turn_start', sessionId: 's-1', vpId: dest.vpId, turnId: dest.turnId, userTurnId: 'ut-stop-B' } });
      emit({ vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B', data: {
        type: 'assistant', ts: 96050, message: { id: 'm-completed-B', content: [{ type: 'text', text: 'Confirmed fan-out reply B.' }] },
      } });
      emit({ event: { type: 'session_turns', sessionId: 's-1', turns: [turnA, handoffB] } });
      emit({ event: { type: 'vp_turn_end', sessionId: 's-1', vpId: 'vp-1', turnId: 't-stop-B', userTurnId: 'ut-stop-B', reason: 'end_turn' } });
      expect(chatStore.cancelYeaftSession('s-1', { agentId: 'ag-1', waitForAck })).toBe(true);
      if (!waitForAck) expect.soft(signal()).toBe('Confirmed fan-out reply B.');
      emit({ event: { type: 'yeaft_aborted', sessionId: 's-1', aborted: [dest.turnId] } });
      expect.soft(signal()).toBe('Confirmed fan-out reply B.');
    }
  });

  it('computes and renders sculpted 3D-occluded artificial satellites for running and waiting sessions', () => {
    const live = [
      { id: 'sess-alpha', status: 'running' },
      { id: 'sess-beta', status: 'waiting' },
      { id: 'sess-gamma', status: 'running' },
      { id: 'sess-delta', status: 'running' },
      { id: 'sess-overflow', status: 'running' },
    ];

    // Caps at 4 satellites, assigns iconic Twin-Wing Comm-Relay (variant 0) to primary slot,
    // gives Saturn extra ring clearance, and computes nadir + Sun vectors without NaNs
    const earthSats = computeSessionSatellites({ x: 500, y: 400, r: 28 }, 'earth', live, 2.5, {
      sunPt: { x: 200, y: 300 },
      isCompact: false,
    });
    expect(earthSats).toHaveLength(4);
    expect(earthSats[0].variant).toBe(0);
    expect(earthSats[1].variant).toBe(1);
    expect(earthSats[2].variant).toBe(2);
    expect(earthSats[1].isWaiting).toBe(true);
    expect(earthSats[0].isWaiting).toBe(false);
    for (const sat of earthSats) {
      expect(Number.isFinite(sat.x)).toBe(true);
      expect(Number.isFinite(sat.y)).toBe(true);
      expect(Number.isFinite(sat.heading)).toBe(true);
      expect(sat.scale).toBeGreaterThanOrEqual(4.5);
      expect(sat.scale).toBeLessThanOrEqual(16);
      expect(Math.hypot(sat.sunLocalX, sat.sunLocalY)).toBeCloseTo(1, 3);
      expect([1, -1]).toContain(sat.nadirSign);
    }

    // Coincident sunPt must still produce a valid unit Sun vector (no zero-length bus gradient)
    const coincident = computeSessionSatellites({ x: 500, y: 400, r: 28 }, 'earth', [live[0]], 2.5, {
      sunPt: { x: earthSats[0].x, y: earthSats[0].y },
    });
    expect(Math.hypot(coincident[0].sunLocalX, coincident[0].sunLocalY)).toBeCloseTo(1, 3);

    const saturnSats = computeSessionSatellites({ x: 600, y: 400, r: 30 }, 'saturn', [live[0]], 1.0);
    expect(saturnSats[0].orbitR).toBeGreaterThanOrEqual(30 * 1.85);
    expect(computeSessionSatellites(null, 'earth', live, 0)).toEqual([]);

    // Verify 2-pass planet-globe occlusion clip ('evenodd'), balanced save/restore, preserved lineCap,
    // non-finite realTime resilience, outer+inner solar wing strokes, and offscreen viewport culling.
    const makeTrackingCtx = () => {
      const stateStack = [];
      const clipCalls = [];
      const drawCalls = [];
      const radialArgs = [];
      const ctx = {
        globalAlpha: 1,
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineCap: 'butt',
        save() {
          stateStack.push({ globalAlpha: ctx.globalAlpha, lineCap: ctx.lineCap });
          drawCalls.push('save');
        },
        restore() {
          const prev = stateStack.pop();
          if (prev) {
            ctx.globalAlpha = prev.globalAlpha;
            ctx.lineCap = prev.lineCap;
          }
          drawCalls.push('restore');
        },
        translate: () => {},
        rotate: () => {},
        beginPath: () => drawCalls.push('beginPath'),
        closePath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        quadraticCurveTo: () => {},
        arc: () => {},
        ellipse: () => {},
        rect: () => {},
        roundRect: () => {},
        fillRect: () => drawCalls.push('fillRect'),
        strokeRect: () => drawCalls.push('strokeRect'),
        fill: () => drawCalls.push('fill'),
        stroke: () => drawCalls.push('stroke'),
        clip: (rule) => clipCalls.push(rule),
        createLinearGradient: (x0, y0, x1, y1) => {
          expect([x0, y0, x1, y1].every(Number.isFinite)).toBe(true);
          return { addColorStop: () => {} };
        },
        createRadialGradient: (x0, y0, r0, x1, y1, r1) => {
          expect([x0, y0, r0, x1, y1, r1].every(Number.isFinite)).toBe(true);
          radialArgs.push([x0, y0, r0, x1, y1, r1]);
          return { addColorStop: () => {} };
        },
      };
      return { ctx, clipCalls, drawCalls, radialArgs };
    };

    const t1 = makeTrackingCtx();
    const rendered = drawSessionSatellites(t1.ctx, 1280, 720, { x: 500, y: 400, r: 28 }, 'earth', live, 2.5, {
      sunPt: { x: 200, y: 300 },
      orbitOpacity: 0.6,
      fadeMul: 1.0,
    });
    expect(rendered).toHaveLength(4);
    expect(t1.clipCalls).toContain('evenodd');
    expect(t1.drawCalls.filter((c) => c === 'save').length).toBe(t1.drawCalls.filter((c) => c === 'restore').length);
    expect(t1.ctx.lineCap).toBe('butt');
    expect(t1.ctx.globalAlpha).toBe(1);
    expect(t1.drawCalls.filter((c) => c === 'fill').length).toBeGreaterThan(10);
    expect(t1.drawCalls.filter((c) => c === 'stroke').length).toBeGreaterThan(15);

    // Non-finite realTime must NOT produce NaN radial gradients or unbalance save/restore
    const tNan = makeTrackingCtx();
    drawSessionSatellites(tNan.ctx, 1280, 720, { x: 500, y: 400, r: 28 }, 'earth', live, Number.NaN, { fadeMul: 2.5 });
    expect(tNan.drawCalls.filter((c) => c === 'save').length).toBe(tNan.drawCalls.filter((c) => c === 'restore').length);
    expect(tNan.radialArgs.length).toBeGreaterThan(0);

    // Offscreen planet is viewport-culled with zero canvas clip/draw calls
    const tOff = makeTrackingCtx();
    drawSessionSatellites(tOff.ctx, 1280, 720, { x: -500, y: 400, r: 28 }, 'earth', live, 1.0);
    expect(tOff.drawCalls).toHaveLength(0);
    expect(tOff.clipCalls).toHaveLength(0);
  });

  it('supports interstellar soaring, distance-correlated warp transitions, and 5 sightseeing star systems', async () => {
    expect(STAR_SYSTEMS.map((s) => s.id)).toEqual([
      'sol', 'alpha-centauri', 'trappist-1', 'orion-nursery', 'sgr-a',
    ]);
    // Alpha Centauri has 2 orbiting binary stars; TRAPPIST-1 has 7 planets; Sgr A* has a central SMBH & 5 S-stars
    expect(STAR_SYSTEMS.find((s) => s.id === 'alpha-centauri').stars.length).toBe(2);
    expect(STAR_SYSTEMS.find((s) => s.id === 'trappist-1').bodies.length).toBe(7);
    const sgrA = STAR_SYSTEMS.find((s) => s.id === 'sgr-a');
    expect(sgrA.centralBlackHole?.strength).toBe(1.0);
    expect(sgrA.bodies.length).toBe(5);

    // Distance-correlated warp duration: Sgr A* (26,670 ly) takes longer than Alpha Centauri (4.37 ly)
    const dAlpha = computeSystemWarpDuration('sol', 'alpha-centauri');
    const dSgr = computeSystemWarpDuration('sol', 'sgr-a');
    expect(dSgr).toBeGreaterThan(dAlpha);
    expect(formatSystemDistance(0, false)).toContain('母星');
    expect(formatSystemDistance(4.37, true)).toBe('4.37 ly');

    // Pure voyage state machine: soaring, speed clamping, autopilot, projected sky beacons
    const voyage = createVoyageState();
    expect(getActiveStarSystem(voyage).id).toBe('sol');
    expect(toggleSoarMode(voyage, true)).toBe(true);
    expect(setSoarSpeed(voyage, 99)).toBe(SOAR_MAX_SPEED);
    expect(setSoarSpeed(voyage, 0.01)).toBe(SOAR_MIN_SPEED);
    expect(setSoarSpeed(voyage, 2.0)).toBe(2.0);
    expect(toggleSoarAutoPilot(voyage)).toBe(false);

    // Step frames so soarBlend rises and flightPhase advances
    for (let i = 0; i < 40; i++) tickVoyageState(voyage, 0.05);
    expect(voyage.soarBlend).toBeGreaterThan(0.8);
    expect(voyage.flightPhase).toBeGreaterThan(1.0);
    const sky = getVoyageSkyUniforms(voyage);
    expect(sky.soarVec[2]).toBeGreaterThan(1.0);

    const beacons = projectSoarBeacons(voyage, 1280, 720, { x: 0, y: 0 });
    expect(beacons.length).toBeGreaterThan(0);
    expect(beacons.every((b) => b.id !== 'sol')).toBe(true);

    // Warp to Alpha Centauri from deep soaring: skips departed-system ghosting (jumps straight to arrival half)
    expect(startSystemWarp(voyage, 'alpha-centauri')).toBe(true);
    expect(voyage.soaring).toBe(false);
    expect(voyage.systemId).toBe('alpha-centauri');
    // Duplicate warp to same destination does NOT restart warp
    expect(startSystemWarp(voyage, 'alpha-centauri')).toBe(false);
    let swapped = false;
    let finished = false;
    for (let i = 0; i < 120 && !finished; i++) {
      const res = tickVoyageState(voyage, 0.04);
      if (res.systemChanged) swapped = true;
      if (res.warpFinished) finished = true;
    }
    expect(swapped).toBe(true);
    expect(finished).toBe(true);
    expect(voyage.systemId).toBe('alpha-centauri');
    expect(getNextStarSystemId('sgr-a')).toBe('sol');

    // Outbound warp from Alpha Centauri -> Sgr A*: canceling back to origin before midpoint cancels cleanly
    expect(startSystemWarp(voyage, 'sgr-a')).toBe(true);
    tickVoyageState(voyage, 0.1);
    expect(startSystemWarp(voyage, 'alpha-centauri')).toBe(false);
    expect(voyage.warp).toBeNull();
    // Entering soar mode cancels any active warp
    expect(startSystemWarp(voyage, 'sgr-a')).toBe(true);
    expect(toggleSoarMode(voyage, true)).toBe(true);
    expect(voyage.warp).toBeNull();

    // Verify all sightseeing system & body i18n keys exist in both zh-CN and en
    const { zhCN: cosmosZhCN, en: cosmosEn } = await import('../../web/i18n/cosmos.js');
    for (const sys of STAR_SYSTEMS) {
      expect(cosmosZhCN[`cosmos.voyage.systems.${sys.id}.name`]).toBeTruthy();
      expect(cosmosEn[`cosmos.voyage.systems.${sys.id}.name`]).toBeTruthy();
      expect(cosmosZhCN[`cosmos.voyage.systems.${sys.id}.desc`]).toBeTruthy();
      expect(cosmosEn[`cosmos.voyage.systems.${sys.id}.desc`]).toBeTruthy();
      if (!sys.isHome) {
        for (const b of sys.bodies) {
          expect(cosmosZhCN[`cosmos.voyage.bodies.${b.id}`]).toBeTruthy();
          expect(cosmosEn[`cosmos.voyage.bodies.${b.id}`]).toBeTruthy();
        }
      }
    }

    // Mount CosmosVoyageOverlay and verify Star Atlas + Soar + Return to Sol interactions
    const CosmosVoyageOverlay = (await import('../../web/components/cosmos/CosmosVoyageOverlay.js')).default;
    const prevVue = globalThis.Vue;
    globalThis.Vue = Vue;
    let ov = null;
    try {
      ov = mount(CosmosVoyageOverlay, {
        props: {
          visible: true,
          systemId: 'alpha-centauri',
          soaring: false,
          soarSpeed: 1.5,
          autoPilot: true,
          warpingToId: '',
          planetFocused: false,
          drawerOpen: false,
        },
        global: {
          mocks: { $t: (k) => cosmosZhCN[k] || k },
        },
      });
      // Open Star Atlas and click TRAPPIST-1
      await ov.find('.cosmos-voyage-sys-btn').trigger('click');
      const items = ov.findAll('.cosmos-voyage-atlas-item');
      expect(items.length).toBe(5);
      await items[2].trigger('click');
      expect(ov.emitted('select-system')?.[0]).toEqual(['trappist-1']);

      // Click Soar button
      await ov.find('.cosmos-voyage-soar-btn').trigger('click');
      expect(ov.emitted('toggle-soar')?.length).toBe(1);

      // Click Return to Sol in sightseeing dock
      await ov.find('.cosmos-voyage-home-btn').trigger('click');
      expect(ov.emitted('return-sol')?.length).toBe(1);
    } finally {
      ov?.unmount();
      globalThis.Vue = prevVue;
    }
  });

  it('returns camera focus to the Sun when closing either Quick Auto-Route Composer or Session Drawer', async () => {
    const pageStore = Vue.reactive({
      agents: [{ id: 'ag-1', name: 'Earth-Mac', online: true, workDir: '/srv', capabilities: ['session_auto_route'] }],
      currentAgent: 'ag-1',
      currentView: 'yeaft',
      yeaftActiveSessionFilter: 'sess-1',
      yeaftConversationCovered: false,
      workbenchExpanded: false,
      workbenchMaximized: false,
      sessionCatalog: [{
        catalogKey: 'yeaft:ag-1:sess-1',
        runtimeProvider: 'yeaft',
        routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-1', sessionId: 'sess-1' },
        title: 'Live Orbit Session',
        metadataUpdatedAt: new Date().toISOString(),
      }],
      sessionProjects: [],
      yeaftProcessingSessions: {},
      yeaftUnreadSessionKeys: {},
      yeaftSessionReplyPreviewByKey: {},
      scheduledTaskNotifications: [],
      yeaftActiveTasksBySession: {},
      messagesMap: {},
      isYeaftSessionProcessing: () => false,
      isYeaftSessionUnread: () => false,
      acknowledgeYeaftSessionSignals: vi.fn(),
    });
    globalThis.Pinia = {
      defineStore: () => () => ({}),
      useChatStore: () => pageStore,
      useSessionsStore: () => ({ sessionList: [], activeSessionId: 'sess-1', sessionById: () => null }),
    };

    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    wrapper = mount(CosmosPage, {
      global: {
        config: { globalProperties: { $t: (k) => k } },
        stubs: {
          CosmosQuickComposer: {
            props: ['agent', 'planetId'],
            emits: ['close'],
            template: '<div class="quick-stub"><button class="quick-stub-close" @click="$emit(\'close\')">x</button></div>',
          },
          CosmosConversationDrawer: {
            props: ['agent', 'planetId'],
            emits: ['close'],
            template: '<div class="drawer-stub"><button class="drawer-stub-close" @click="$emit(\'close\')">x</button></div>',
          },
          CosmosConstantsPopover: true,
          CosmosEventsOverlay: true,
          SettingsPanel: true,
          AgentSettingsPanel: true,
          SessionSettingsModal: true,
        },
      },
    });
    await flushPromises();

    // 1. Quick Auto-Route Composer: clicking close returns camera focus to the Sun
    wrapper.vm.focusPlanet('earth');
    wrapper.vm.quickAgentId = 'ag-1';
    await flushPromises();
    expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
    expect(wrapper.find('.cosmos-planet-focus-dock').exists()).toBe(true);
    await wrapper.find('.quick-stub-close').trigger('click');
    await flushPromises();
    expect(wrapper.vm.quickAgentId).toBeNull();
    expect(wrapper.vm.focusedCameraPlanetId).toBeNull();
    expect(wrapper.find('.cosmos-planet-focus-dock').exists()).toBe(false);

    // 2. Session Conversation Drawer: clicking close returns camera focus to the Sun
    wrapper.vm.openSessionInDrawer('ag-1', { id: 'sess-1', runtimeProvider: 'yeaft' });
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(true);
    expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
    await wrapper.find('.drawer-stub-close').trigger('click');
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(wrapper.vm.focusedCameraPlanetId).toBeNull();
    expect(wrapper.find('.cosmos-planet-focus-dock').exists()).toBe(false);

    // 3. Switching from Drawer -> Quick Composer preserves planet focus; closing Quick Composer returns to the Sun
    wrapper.vm.openSessionInDrawer('ag-1', { id: 'sess-1', runtimeProvider: 'yeaft' });
    await flushPromises();
    wrapper.vm.openQuickComposerFromDrawer('ag-1');
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(wrapper.vm.quickAgentId).toBe('ag-1');
    expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await flushPromises();
    expect(wrapper.vm.quickAgentId).toBeNull();
    expect(wrapper.vm.focusedCameraPlanetId).toBeNull();

    // 4. Pressing Escape while Session Drawer is open closes drawer AND returns to the Sun
    wrapper.vm.openSessionInDrawer('ag-1', { id: 'sess-1', runtimeProvider: 'yeaft' });
    await flushPromises();
    expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(wrapper.vm.focusedCameraPlanetId).toBeNull();

    wrapper.unmount();
    wrapper = null;
  });

  it('keeps all celestial bodies orbiting at full speed while tracking a focused planet at stage center', async () => {
    const { stepCosmosFrame } = await import('../../web/cosmos/stage-loop.js');
    const { createParticlePools } = await import('../../web/cosmos/particle-hud.js');
    const { createCosmicEventState } = await import('../../web/cosmos/events-controller.js');
    const { DEFAULT_COSMOS_CONSTANTS } = await import('../../web/cosmos/constants.js');

    let lastFrame = null;
    const engine = {
      isWebGL: false,
      isMobile: false,
      getSize: () => ({ width: 1280, height: 720, dpr: 1 }),
      renderFrame: (frame) => { lastFrame = frame; },
    };
    const anim = {
      lastTs: 0,
      time: 10.0,
      realTime: 10.0,
      orbitBrake: 1.0,
      scaleLog: 13.0,
      targetScaleLog: 13.0,
      warpEnergy: 0,
      parallax: { x: 0, y: 0, tx: 0, ty: 0 },
      camRot: { x: 0, y: 0, tx: 0, ty: 0 },
      centerShiftX: 0,
      targetCenterShiftX: 0,
      hoverPlanetId: null,
      focusedPlanetId: 'earth',
      solarSunScreen: { x: 0, y: 0, r: 50 },
      planetScreen: {},
      planetFocus: {
        planetId: 'earth',
        lastPlanetId: 'earth',
        blend: 1.0,
        zoom: 2.2,
        targetZoom: 2.2,
        inspectYaw: 0,
        inspectPitch: 0,
        targetInspectYaw: 0,
        targetInspectPitch: 0,
      },
      lastEventUiSync: 0,
      lastEventFrames: [],
      meteors: [],
      nextMeteorAt: 999,
      orbitRipples: [],
      telemetryBeams: [],
      constants: { ...DEFAULT_COSMOS_CONSTANTS, orbitSpeed: 1.0, eventsAutoEnabled: false },
    };
    const eventSim = createCosmicEventState();
    const pools = createParticlePools();
    const uiState = {
      currentBand: 'solar',
      focusedPlanetId: 'earth',
      hoverPlanetId: 'earth',
      dragActive: false,
      dragOverPlanetId: null,
      drawerOpen: true,
      drawerWidth: 0,
      workbenchWidened: false,
      quickOpen: false,
    };
    const ctx = {
      engine,
      anim,
      eventSim,
      pools,
      webGraph: null,
      getWebGraph: () => null,
      gpuParticles: new Float32Array(3100 * 7),
      eventGpuParticles: new Float32Array(520 * 7),
      constants: anim.constants,
      domRefs: { planets: {}, hits: {}, tags: {}, portals: {}, books: {}, homeBeacon: { value: null }, eventBeacon: { value: null } },
      getAgentsByPlanet: () => ({}),
      getGalaxyBooks: () => [],
      getUiState: () => uiState,
      onBandChange: () => {},
      onSyncEvents: () => {},
      onUpdateHoverPos: () => {},
      formatEventLabel: () => '',
    };

    stepCosmosFrame(50, ctx);
    const startTime = anim.time;
    const startSun = { ...anim.solarSunScreen };
    const startMercury = { ...anim.planetScreen.mercury };
    const startEarth = { ...anim.planetScreen.earth };

    // Advance 20 frames (1.0s simulated) with focused planet + drawer open + pointer still over Earth
    for (let i = 2; i <= 21; i += 1) {
      stepCosmosFrame(i * 50, ctx);
    }

    expect(anim.orbitBrake).toBeCloseTo(1.0, 5);
    expect(anim.time - startTime).toBeCloseTo(1.0, 2);
    // Earth stays locked at the live stage center (shifted left for the open drawer)
    // while the Sun and other planets keep orbiting around it at full speed.
    const expectedStageCx = 1280 * 0.50 + anim.centerShiftX;
    const expectedStageCy = 720 * 0.51;
    expect(Math.hypot(anim.planetScreen.earth.x - expectedStageCx, anim.planetScreen.earth.y - expectedStageCy)).toBeLessThan(0.5);
    const sunDeltaRelativeToEarth = Math.hypot(
      (anim.solarSunScreen.x - anim.planetScreen.earth.x) - (startSun.x - startEarth.x),
      (anim.solarSunScreen.y - anim.planetScreen.earth.y) - (startSun.y - startEarth.y),
    );
    const mercuryDeltaRelativeToEarth = Math.hypot(
      (anim.planetScreen.mercury.x - anim.planetScreen.earth.x) - (startMercury.x - startEarth.x),
      (anim.planetScreen.mercury.y - anim.planetScreen.earth.y) - (startMercury.y - startEarth.y),
    );
    expect(sunDeltaRelativeToEarth).toBeGreaterThan(20);
    expect(mercuryDeltaRelativeToEarth).toBeGreaterThan(40);
    expect(lastFrame?.solarBodies?.length).toBeGreaterThan(8);

    // Unfocused hover still smoothly brakes orbit to aid clicking a moving planet
    anim.planetFocus.planetId = null;
    uiState.drawerOpen = false;
    uiState.hoverPlanetId = 'mercury';
    for (let i = 22; i <= 40; i += 1) {
      stepCosmosFrame(i * 50, ctx);
    }
    expect(anim.orbitBrake).toBeLessThan(0.2);
  });

  it('clamps normalized canvas pan radially, shifts solar projection layout proportionally to span, and pulls pan back to center near Black Hole Horizon', async () => {
    // 1. Radial soft-boundary clamp
    const inside = clampCamPan(0.3, -0.4);
    expect(inside.x).toBeCloseTo(0.3, 6);
    expect(inside.y).toBeCloseTo(-0.4, 6);

    const outside = clampCamPan(3.0, 4.0);
    expect(Math.hypot(outside.x, outside.y)).toBeCloseTo(CAM_PAN_MAX, 5);
    expect(outside.x / outside.y).toBeCloseTo(0.75, 5);

    const invalid = clampCamPan(Number.NaN, Number.POSITIVE_INFINITY);
    expect(invalid).toEqual({ x: 0, y: 0 });

    // 2. Projection layout applies normalized pan scaled by orbital span (desktop & portrait)
    const baseDesktop = computeSolarProjectionLayout(1280, 720, { solarZoom: 1 });
    const pannedDesktop = computeSolarProjectionLayout(1280, 720, { solarZoom: 1, camPanX: 0.25, camPanY: -0.2 });
    expect(pannedDesktop.cx - baseDesktop.cx).toBeCloseTo(0.25 * baseDesktop.span, 4);
    expect(pannedDesktop.cy - baseDesktop.cy).toBeCloseTo(-0.2 * baseDesktop.span, 4);

    const basePortrait = computeSolarProjectionLayout(390, 844, { solarZoom: 1 });
    const pannedPortrait = computeSolarProjectionLayout(390, 844, { solarZoom: 1, camPanX: -0.3, camPanY: 0.15 });
    expect(pannedPortrait.cx - basePortrait.cx).toBeCloseTo(-0.3 * basePortrait.span, 4);
    expect(pannedPortrait.cy - basePortrait.cy).toBeCloseTo(0.15 * basePortrait.span, 4);

    // 3. stepCosmosFrame shifts Sun off-center with parallax linkage & auto-resets pan when diving toward Black Hole
    let lastFrame = null;
    let panAutoResetCount = 0;
    const engine = {
      isWebGL: false,
      isMobile: false,
      getSize: () => ({ width: 1280, height: 720, dpr: 1 }),
      renderFrame: (f) => { lastFrame = f; },
    };
    const { createParticlePools } = await import('../../web/cosmos/particle-hud.js');
    const { DEFAULT_COSMOS_CONSTANTS } = await import('../../web/cosmos/constants.js');
    const anim = {
      time: 0,
      realTime: 0,
      lastTs: 0,
      scaleLog: 13.0,
      targetScaleLog: 13.0,
      warpEnergy: 0,
      parallax: { x: 0, y: 0, tx: 0, ty: 0 },
      camRot: { x: 0, y: 0, tx: 0, ty: 0 },
      camPan: { x: 0.35, y: -0.22, tx: 0.35, ty: -0.22 },
      lastSpan: 520,
      centerShiftX: 0,
      targetCenterShiftX: 0,
      hoverPlanetId: null,
      focusedPlanetId: null,
      solarSunScreen: { x: 0, y: 0, r: 50 },
      planetScreen: {},
      planetFocus: {
        planetId: null, lastPlanetId: null, blend: 0, zoom: 1.0, targetZoom: 1.0,
        inspectYaw: 0, inspectPitch: 0, targetInspectYaw: 0, targetInspectPitch: 0,
      },
      lastEventUiSync: 0,
      lastEventFrames: [],
      meteors: [],
      nextMeteorAt: 999,
      orbitRipples: [],
      telemetryBeams: [],
      constants: { ...DEFAULT_COSMOS_CONSTANTS, orbitSpeed: 0, eventsAutoEnabled: false },
    };
    const ctx = {
      engine,
      anim,
      eventSim: createCosmicEventState(),
      voyage: createVoyageState(),
      pools: createParticlePools(),
      webGraph: null,
      getWebGraph: () => null,
      gpuParticles: new Float32Array(3100 * 7),
      eventGpuParticles: new Float32Array(520 * 7),
      constants: anim.constants,
      domRefs: { planets: {}, hits: {}, tags: {}, portals: {}, books: {}, homeBeacon: { value: null }, eventBeacon: { value: null } },
      getAgentsByPlanet: () => ({}),
      getGalaxyBooks: () => [],
      getUiState: () => ({
        currentBand: 'solar',
        focusedPlanetId: null,
        hoverPlanetId: null,
        dragActive: false,
        dragOverPlanetId: null,
        drawerOpen: false,
        drawerWidth: 0,
        workbenchWidened: false,
        quickOpen: false,
      }),
      onBandChange: () => {},
      onSyncEvents: () => {},
      onSyncVoyage: () => {},
      onPanAutoReset: () => { panAutoResetCount += 1; },
      onUpdateHoverPos: () => {},
      formatEventLabel: () => '',
    };

    stepCosmosFrame(50, ctx);
    expect(anim.solarSunScreen.x).toBeGreaterThan(1280 * 0.5 + 150);
    expect(anim.solarSunScreen.y).toBeLessThan(720 * 0.5 - 100);
    // Background parallax receives subtle linked offset from canvas pan
    expect(lastFrame.parallax.x).toBeGreaterThan(0.1);
    expect(lastFrame.parallax.y).toBeLessThan(-0.05);

    // Diving toward Black Hole Horizon (< 11.2) auto-resets pan back to center
    anim.scaleLog = 10.9;
    anim.targetScaleLog = 10.4;
    stepCosmosFrame(100, ctx);
    expect(anim.camPan.tx).toBe(0);
    expect(anim.camPan.ty).toBe(0);
    expect(panAutoResetCount).toBe(1);
  });

  it('syncs Cosmos constants, planet bindings, drawer width, and uiMode with cloud user_preferences while isolating accounts', async () => {
    const {
      COSMOS_CONSTANTS_KEY,
      COSMOS_BINDINGS_KEY,
      COSMOS_DRAWER_WIDTH_KEY,
      normalizeCosmosConstantsPatch,
      normalizeCosmosConfigPatch,
      saveCosmosConstants,
      savePlanetBindings,
      saveCosmosDrawerWidth,
      writeLocalCosmosPreferencesOwner,
      clearLocalCosmosPreferences,
      readLegacyLocalCosmosConfig,
    } = await import('../../web/cosmos/constants.js');
    const { createUserPreferencesState } = await import('../../web/utils/user-preferences.js');

    // 0. Numeric normalizers reject null, empty strings, and booleans (no silent coercion to 0/1/340)
    expect(normalizeCosmosConstantsPatch({ orbitSpeed: null, starDensity: '', skyBright: false, orbitLines: true })).toEqual({});
    expect(normalizeCosmosConfigPatch({ drawerWidth: '' })).toEqual({});
    expect(normalizeCosmosConfigPatch({ drawerWidth: false })).toEqual({});
    expect(normalizeCosmosConfigPatch({ drawerWidth: null })).toEqual({ drawerWidth: null });

    // 1. Legacy localStorage migration reads pre-cloud un-owned settings only; stamped records are cache-only;
    //    clearLocalCosmosPreferences({ includeUiMode: true }) clears yeaft-ui-mode too.
    const mem = createMemoryStorage();
    saveCosmosConstants({ orbitSpeed: 0.4, skyBright: 1.4 }, mem);
    savePlanetBindings({ 'ag-1': 'mars' }, mem);
    saveCosmosDrawerWidth(680, mem);
    mem.setItem('yeaft-ui-mode', 'classic');
    expect(readLegacyLocalCosmosConfig(mem, 'user-a')).toEqual({
      constants: expect.objectContaining({ orbitSpeed: 0.4, skyBright: 1.4 }),
      planetBindings: { 'ag-1': 'mars' },
      drawerWidth: 680,
    });
    writeLocalCosmosPreferencesOwner('user-a', mem);
    expect(readLegacyLocalCosmosConfig(mem, 'user-a')).toBeNull();
    expect(readLegacyLocalCosmosConfig(mem, 'user-b')).toBeNull();
    clearLocalCosmosPreferences(mem, { includeUiMode: true });
    expect(mem.getItem(COSMOS_CONSTANTS_KEY)).toBeNull();
    expect(mem.getItem(COSMOS_BINDINGS_KEY)).toBeNull();
    expect(mem.getItem(COSMOS_DRAWER_WIDTH_KEY)).toBeNull();
    expect(mem.getItem('yeaft-ui-mode')).toBeNull();

    // 2. createUserPreferencesState queues early saveCosmosConfig while initial GET is in flight,
    //    handles failed initial GET followed by TWO rapid saveCosmosConfig() calls without hanging
    //    or permanently shadowing showConfirmed(), supports keepalive:true, and resets cleanly on auth switch.
    let resolveInitialGet;
    const calls = [];
    let serverCosmos = { constants: { orbitSpeed: 0.5 }, planetBindings: { 'ag-1': 'saturn' } };
    const mockRequest = vi.fn((url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', keepalive: Boolean(init.keepalive), body: init.body ? JSON.parse(init.body) : null });
      if ((init.method || 'GET') === 'GET') {
        return new Promise((resolve) => {
          resolveInitialGet = () => resolve({
            ok: true,
            json: async () => ({ sidebarActionsCompact: false, sidebarCollapsedProjects: {}, cosmosConfig: serverCosmos }),
          });
        });
      }
      const patch = JSON.parse(init.body).cosmosConfig || {};
      serverCosmos = {
        ...serverCosmos,
        ...(patch.constants ? { constants: { ...(serverCosmos.constants || {}), ...patch.constants } } : {}),
        ...(Object.hasOwn(patch, 'planetBindings') ? { planetBindings: { ...patch.planetBindings } } : {}),
        ...(Object.hasOwn(patch, 'drawerWidth') ? { drawerWidth: patch.drawerWidth } : {}),
        ...(Object.hasOwn(patch, 'uiMode') ? { uiMode: patch.uiMode } : {}),
      };
      return Promise.resolve({
        ok: true,
        json: async () => ({ sidebarActionsCompact: false, sidebarCollapsedProjects: {}, cosmosConfig: serverCosmos }),
      });
    });

    const auth = Vue.reactive({ isAuthenticated: true, userId: 'user-a', token: 'tok-a', authGeneration: 1 });
    const prefs = createUserPreferencesState(auth, { request: mockRequest });
    expect(prefs.ready.value).toBe(false);

    // Early edit before GET settles stays queued & optimistically visible
    const queuedPromise = prefs.saveCosmosConfig({ planetBindings: { 'ag-1': 'jupiter' } });
    expect(prefs.preferences.value.cosmosConfig.planetBindings).toEqual({ 'ag-1': 'jupiter' });
    resolveInitialGet();
    expect(await queuedPromise).toBe(true);
    expect(prefs.ready.value).toBe(true);
    expect(prefs.preferences.value.cosmosConfig.constants.orbitSpeed).toBe(0.5);
    expect(prefs.preferences.value.cosmosConfig.planetBindings).toEqual({ 'ag-1': 'jupiter' });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);

    // Subsequent edit with keepalive:true writes directly and forwards keepalive flag
    expect(await prefs.saveCosmosConfig({ constants: { skyBright: 1.5 }, drawerWidth: 820 }, { keepalive: true })).toBe(true);
    expect(calls.at(-1)?.keepalive).toBe(true);
    expect(prefs.preferences.value.cosmosConfig.constants).toEqual({ orbitSpeed: 0.5, skyBright: 1.5 });
    expect(prefs.preferences.value.cosmosConfig.drawerWidth).toBe(820);

    // Regression: failed initial GET followed by TWO rapid saveCosmosConfig() calls MUST BOTH settle cleanly
    let rejectGet;
    const patchResolvers = [];
    let recoverCosmos = {};
    const flakyReq = vi.fn((_url, init = {}) => {
      if ((init.method || 'GET') === 'GET') {
        return new Promise((_res, rej) => { rejectGet = () => rej(new Error('offline')); });
      }
      const patch = JSON.parse(init.body).cosmosConfig || {};
      return new Promise((resolve) => {
        patchResolvers.push(() => {
          recoverCosmos = {
            ...recoverCosmos,
            ...(patch.constants ? { constants: { ...(recoverCosmos.constants || {}), ...patch.constants } } : {}),
            ...(Object.hasOwn(patch, 'planetBindings') ? { planetBindings: { ...patch.planetBindings } } : {}),
          };
          resolve({ ok: true, json: async () => ({ sidebarActionsCompact: false, sidebarCollapsedProjects: {}, cosmosConfig: recoverCosmos }) });
        });
      });
    });
    const auth2 = Vue.reactive({ isAuthenticated: true, userId: 'user-r', token: 'tok-r', authGeneration: 1 });
    const flakyPrefs = createUserPreferencesState(auth2, { request: flakyReq });
    rejectGet();
    await flushPromises();
    expect(flakyPrefs.error.value).toBe('load');
    const r1 = flakyPrefs.saveCosmosConfig({ constants: { orbitSpeed: 0.2 } });
    const r2 = flakyPrefs.saveCosmosConfig({ constants: { orbitSpeed: 1.8 } });
    await flushPromises();
    expect(patchResolvers).toHaveLength(1);
    patchResolvers[0]();
    await flushPromises();
    expect(patchResolvers).toHaveLength(2);
    patchResolvers[1]();
    expect(await r1).toBe(true);
    expect(await r2).toBe(true);
    expect(flakyPrefs.ready.value).toBe(true);
    expect(flakyPrefs.preferences.value.cosmosConfig.constants.orbitSpeed).toBe(1.8);
    // Subsequent edit must NOT be shadowed by stale queuedCosmosPatch
    const r3 = flakyPrefs.saveCosmosConfig({ constants: { orbitSpeed: 0.9 } });
    await flushPromises();
    patchResolvers[2]();
    expect(await r3).toBe(true);
    expect(flakyPrefs.preferences.value.cosmosConfig.constants.orbitSpeed).toBe(0.9);
    flakyPrefs.dispose();

    // Regression: queued saveCosmosConfig(P1) during in-flight initial GET followed by
    // saveCosmosConfig(P2, { keepalive: true }) MUST merge P1 beneath P2 into one keepalive PATCH
    // and settle BOTH Promises cleanly on both success AND failure paths (never shadowing showConfirmed).
    for (const shouldSucceed of [true, false]) {
      const sentBodies = [];
      let resolveStaleGet;
      const patchResolversKa = [];
      const kaReq = vi.fn((_url, init = {}) => {
        if ((init.method || 'GET') === 'GET') {
          return new Promise((resolve) => {
            resolveStaleGet = () => resolve({
              ok: true,
              json: async () => ({ sidebarActionsCompact: false, sidebarCollapsedProjects: {}, cosmosConfig: { constants: { orbitSpeed: 0.1 } } }),
            });
          });
        }
        const parsed = JSON.parse(init.body).cosmosConfig;
        const callIdx = sentBodies.length;
        sentBodies.push({ keepalive: Boolean(init.keepalive), cosmosConfig: parsed });
        return new Promise((resolve) => {
          patchResolversKa.push(() => resolve((callIdx === 0 ? shouldSucceed : true)
            ? { ok: true, json: async () => ({ sidebarActionsCompact: false, sidebarCollapsedProjects: {}, cosmosConfig: parsed }) }
            : { ok: false, json: async () => ({ error: 'boom' }) }));
        });
      });
      const kaAuth = Vue.reactive({ isAuthenticated: true, userId: `user-ka-${shouldSucceed}`, token: 'tok', authGeneration: 1 });
      const kaPrefs = createUserPreferencesState(kaAuth, { request: kaReq });
      const p1 = kaPrefs.saveCosmosConfig({ constants: { orbitSpeed: 0.3 }, planetBindings: { 'ag-1': 'venus' } });
      const p2 = kaPrefs.saveCosmosConfig({ constants: { orbitSpeed: 1.7, skyBright: 1.2 } }, { keepalive: true });
      // Synchronous keepalive dispatch on idle queue includes BOTH P1 & P2 merged with P2 winning conflicts
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]).toEqual({
        keepalive: true,
        cosmosConfig: { constants: { orbitSpeed: 1.7, skyBright: 1.2 }, planetBindings: { 'ag-1': 'venus' } },
      });
      // While P2 is in flight, optimistic state MUST show P2 (1.7), NOT older P1 (0.3)
      expect(kaPrefs.preferences.value.cosmosConfig.constants.orbitSpeed).toBe(1.7);
      patchResolversKa[0]();
      expect(await p1).toBe(shouldSucceed);
      expect(await p2).toBe(shouldSucceed);
      // After failure (while stale initial GET is STILL in flight), P1 must NOT shadow showConfirmed(),
      // and a follow-up non-keepalive saveCosmosConfig(P3) MUST dispatch directly and resolve cleanly
      // even when the stale initial GET settles afterward.
      if (!shouldSucceed) {
        expect(kaPrefs.preferences.value.cosmosConfig).toEqual({});
        const p3 = kaPrefs.saveCosmosConfig({ constants: { orbitSpeed: 1.1 } });
        await flushPromises();
        expect(sentBodies).toHaveLength(2);
        expect(sentBodies[1]).toEqual({ keepalive: false, cosmosConfig: { constants: { orbitSpeed: 1.1 } } });
        resolveStaleGet();
        await flushPromises();
        patchResolversKa[1]();
        expect(await p3).toBe(true);
        expect(kaPrefs.ready.value).toBe(true);
        expect(kaPrefs.preferences.value.cosmosConfig.constants.orbitSpeed).toBe(1.1);
      } else {
        expect(kaPrefs.preferences.value.cosmosConfig.constants.orbitSpeed).toBe(1.7);
      }
      kaPrefs.dispose();
    }

    // Auth switch resets state cleanly
    auth.userId = 'user-b';
    auth.authGeneration = 2;
    expect(prefs.ready.value).toBe(false);
    expect(prefs.preferences.value.cosmosConfig).toEqual({});
    prefs.dispose();

    // 3. Wide Cosmos Drawer CSS eliminates fixed 780px centering cap, uses drawer-width-relative gutter,
    //    and fixes both Planet Focus Dock & Pan Reset Pill against --c-panel-w at z-index 30
    const convCss = readFileSync(resolve(process.cwd(), 'web/styles/cosmos/conversation.css'), 'utf8');
    const eventsCss = readFileSync(resolve(process.cwd(), 'web/styles/cosmos/events.css'), 'utf8');
    expect(convCss).toContain('--session-content-width: 100%;');
    expect(convCss).toContain('calc(var(--c-panel-w, 460px) * 0.024)');
    expect(eventsCss).not.toContain('--cosmos-drawer-w');
  });

  it('controls planetary spin speed, body scale, distant event scale, and cosmic constants reset cleanly', async () => {
    const { default: CosmosConstantsPopover } = await import('../../web/components/cosmos/CosmosConstantsPopover.js');
    const { DEFAULT_COSMOS_CONSTANTS } = await import('../../web/cosmos/constants.js');
    const { stepCosmosFrame } = await import('../../web/cosmos/stage-loop.js');
    const storage = createMemoryStorage();

    // 1. Normalization, legacy backward-compat & persistence of new constants
    storage.setItem('yeaft-cosmos-constants-v1', JSON.stringify({ orbitSpeed: 1.2 }));
    const legacyLoaded = loadCosmosConstants(storage);
    expect(legacyLoaded.orbitSpeed).toBe(1.2);
    expect(legacyLoaded.spinSpeed).toBe(0.45);
    expect(legacyLoaded.planetScale).toBe(1.0);
    expect(legacyLoaded.eventScale).toBe(1.0);

    const saved = saveCosmosConstants({
      spinSpeed: 9.9,
      planetScale: 0.1,
      eventScale: 5.0,
    }, storage);
    expect(saved.spinSpeed).toBe(2.5);
    expect(saved.planetScale).toBe(0.65);
    expect(saved.eventScale).toBe(1.8);
    expect(DEFAULT_COSMOS_CONSTANTS.spinSpeed).toBe(0.45);
    expect(DEFAULT_COSMOS_CONSTANTS.planetScale).toBe(1.0);
    expect(DEFAULT_COSMOS_CONSTANTS.eventScale).toBe(1.0);
    expect(loadCosmosConstants(storage)).toEqual(saved);

    // 2. Distant cosmic events stay naturally poised (<= 0.20) & stratify AU nearer than Mly
    const auLoc = pickRandomDistantLocation(null, () => 0.5, 'AU');
    const lyLoc = pickRandomDistantLocation(null, () => 0.5, 'ly');
    const mlyLoc = pickRandomDistantLocation(null, () => 0.5, 'Mly');
    expect(auLoc.distantScale).toBeLessThanOrEqual(EVENT_DISTANT_MAX_SCALE);
    expect(auLoc.distantScale).toBeGreaterThan(lyLoc.distantScale);
    expect(lyLoc.distantScale).toBeGreaterThan(mlyLoc.distantScale);
    expect(mlyLoc.distantScale).toBeGreaterThanOrEqual(EVENT_DISTANT_MIN_SCALE);

    // 3. stepCosmosFrame respects spinSpeed (smooth accumulator), planetScale, and eventScale
    let lastFrame = null;
    const engine = {
      isWebGL: true,
      isMobile: false,
      getSize: () => ({ width: 1280, height: 720, dpr: 1 }),
      renderFrame: (frame) => { lastFrame = frame; },
    };
    const anim = {
      lastTs: 0,
      time: 0,
      realTime: 0,
      spinTime: 0,
      lastEventUiSync: 0,
      scaleLog: 13.0,
      targetScaleLog: 13.0,
      warpEnergy: 0,
      orbitBrake: 1.0,
      parallax: { x: 0, y: 0, tx: 0, ty: 0 },
      camRot: { x: 0, y: 0, tx: 0, ty: 0 },
      centerShiftX: 0,
      targetCenterShiftX: 0,
      planetScreen: {},
      solarSunScreen: { x: 640, y: 360, r: 48 },
      planetFocus: { planetId: null, blend: 0, zoom: 1, targetZoom: 1, inspectYaw: 0, inspectPitch: 0, targetInspectYaw: 0, targetInspectPitch: 0 },
    };
    const eventSim = createCosmicEventState({ autoEnabled: false, autoZoom: false, rng: () => 0.4 });
    startCosmicEvent(eventSim, 'solar-flare', { observe: false, rng: () => 0.4 });
    const constants = { ...DEFAULT_COSMOS_CONSTANTS, spinSpeed: 0.0, planetScale: 1.0, eventScale: 1.0, eventsAutoEnabled: false };
    anim.constants = constants;
    const ctx = {
      engine,
      anim,
      eventSim,
      voyage: null,
      pools: { belt: [], dust: [], solarWind: [], gal: [], bh: [] },
      gpuParticles: new Float32Array(256 * 7),
      eventGpuParticles: new Float32Array(256 * 7),
      constants,
      domRefs: { planets: {}, hits: {}, tags: {}, portals: {}, books: {}, homeBeacon: { value: null } },
      getAgentsByPlanet: () => ({}),
      getGalaxyBooks: () => [],
      getUiState: () => ({ currentBand: 'solar', drawerOpen: false, quickOpen: false, dragActive: false }),
      onBandChange: () => {},
      onSyncEvents: () => {},
      onUpdateHoverPos: () => {},
      formatEventLabel: () => '',
    };

    stepCosmosFrame(50, ctx);
    const sunAt0 = lastFrame.solarBodies.find((b) => b.bodyType === 0);
    const earthAt0 = lastFrame.solarBodies.find((b) => b.bodyType === 3);
    const evRadiusAt1 = lastFrame.eventDraws[0].eventRadiusPx;
    const evEffDistAt1 = lastFrame.eventDraws[0].effDist;
    const spin0 = earthAt0.spin;
    const sunSpin0 = sunAt0.spin;
    const radAt1 = earthAt0.radiusPx;
    const sunRadAt1 = sunAt0.radiusPx;

    // With spinSpeed = 0, neither Earth nor Sun spins
    stepCosmosFrame(100, ctx);
    expect(lastFrame.solarBodies.find((b) => b.bodyType === 3).spin).toBeCloseTo(spin0, 6);
    expect(lastFrame.solarBodies.find((b) => b.bodyType === 0).spin).toBeCloseTo(sunSpin0, 6);

    // Increase spinSpeed to 2.0, planetScale to 1.4, eventScale to 1.5
    constants.spinSpeed = 2.0;
    constants.planetScale = 1.4;
    constants.eventScale = 1.5;
    stepCosmosFrame(150, ctx);
    const earthAfter = lastFrame.solarBodies.find((b) => b.bodyType === 3);
    const sunAfter = lastFrame.solarBodies.find((b) => b.bodyType === 0);
    expect(earthAfter.spin).toBeGreaterThan(spin0);
    expect(sunAfter.spin).toBeGreaterThan(sunSpin0);
    expect(earthAfter.radiusPx / radAt1).toBeCloseTo(1.4, 1);
    expect(sunAfter.radiusPx / sunRadAt1).toBeCloseTo(1.4, 2);
    // eventScale scales visual ambient radius without distorting physical effDist
    expect(lastFrame.eventDraws[0].eventRadiusPx / evRadiusAt1).toBeCloseTo(1.5, 2);
    expect(lastFrame.eventDraws[0].effDist).toBeCloseTo(evEffDistAt1, 5);

    // Lowering spinSpeed from 2.0 -> 0.2 continues monotonically without phase jump (smooth accumulator)
    const spinBeforeSlow = earthAfter.spin;
    constants.spinSpeed = 0.2;
    stepCosmosFrame(200, ctx);
    const earthSlow = lastFrame.solarBodies.find((b) => b.bodyType === 3);
    expect(earthSlow.spin).toBeGreaterThan(spinBeforeSlow);
    expect(earthSlow.spin - spinBeforeSlow).toBeLessThan(earthAfter.spin - spin0);

    // NaN spinSpeed is guarded and never poisons anim.spinTime
    constants.spinSpeed = Number.NaN;
    stepCosmosFrame(250, ctx);
    expect(Number.isFinite(anim.spinTime)).toBe(true);

    // Focused event (focusProgress = 1) is unaffected by ambient eventScale
    eventSim.active.observing = true;
    eventSim.flightT = 1;
    eventSim.focusProgress = 1;
    const focusedAt1 = computeEventFrame(eventSim, 1280, 720, 0, null, 1, null, null, 1.0, 1.0);
    const focusedAt18 = computeEventFrame(eventSim, 1280, 720, 0, null, 1, null, null, 1.0, 1.8);
    expect(focusedAt18.eventRadiusPx).toBeCloseTo(focusedAt1.eventRadiusPx, 4);

    // 4. CosmosConstantsPopover renders accessible sliders, visible header bulk upgrade button, reset button & deduplicated bottom settings
    const { default: CosmosAgentUpgradeButton } = await import('../../web/components/cosmos/CosmosAgentUpgradeButton.js');
    const savedGlobalVue = globalThis.Vue;
    const savedWindowVue = window.Vue;
    globalThis.Vue = Vue;
    window.Vue = Vue;
    let popoverWrapper = null;
    let upgradeWrapper = null;
    try {
      popoverWrapper = mount(CosmosConstantsPopover, {
        attachTo: document.body,
        props: {
          constants: { ...DEFAULT_COSMOS_CONSTANTS },
          agents: [],
          agentToPlanet: {},
          rendererMode: 'webgl2',
          upgradeCount: 2,
        },
        global: {
          mocks: { $t: (k, params) => (params?.count != null ? `${k}:${params.count}` : k) },
        },
      });
      expect(popoverWrapper.text()).toContain('cosmos.constants.spinSpeed');
      expect(popoverWrapper.text()).toContain('cosmos.constants.planetScale');
      expect(popoverWrapper.text()).toContain('cosmos.constants.eventScale');
      const spinInput = popoverWrapper.find('input[aria-label="cosmos.constants.spinSpeed"]');
      expect(spinInput.exists()).toBe(true);
      await spinInput.setValue('1.25');
      expect(popoverWrapper.emitted('update-constant')?.[0]?.[0]).toEqual({ key: 'spinSpeed', value: 1.25 });

      const bulkBtn = popoverWrapper.find('.cosmos-const-head .cosmos-upgrade-icon-btn');
      expect(bulkBtn.exists()).toBe(true);
      expect(bulkBtn.attributes('aria-label')).toBe('cosmos.upgrade.bulkTitle:2');
      expect(bulkBtn.find('.cosmos-upgrade-label').text()).toBe('cosmos.upgrade.bulkShort');
      expect(bulkBtn.find('.cosmos-upgrade-count').text()).toBe('2');
      await bulkBtn.trigger('click');
      expect(popoverWrapper.emitted('upgrade-agents')).toHaveLength(1);

      await popoverWrapper.setProps({ upgradeCount: 1 });
      expect(popoverWrapper.find('.cosmos-upgrade-icon-btn').attributes('aria-label')).toBe('cosmos.upgrade.bulkTitleOne');

      // Pending batch keeps the button focusable via aria-disabled (both nonzero and zero remaining counts)
      await popoverWrapper.setProps({ upgradeCount: 2, upgradeProgress: 'batchPending' });
      const pendingBtn = popoverWrapper.find('.cosmos-upgrade-icon-btn');
      expect(pendingBtn.attributes('disabled')).toBeUndefined();
      expect(pendingBtn.attributes('aria-disabled')).toBe('true');
      const notice = popoverWrapper.find('.cosmos-upgrade-notice');
      expect(notice.text()).toBe('cosmos.upgrade.batchPending');
      expect(pendingBtn.attributes('aria-describedby')).toBe(notice.attributes('id'));
      await pendingBtn.trigger('click');
      expect(popoverWrapper.emitted('upgrade-agents')).toHaveLength(1);

      await popoverWrapper.setProps({ upgradeCount: 0, upgradeProgress: 'batchPending' });
      const zeroRemainingBtn = popoverWrapper.find('.cosmos-upgrade-icon-btn');
      expect(zeroRemainingBtn.exists()).toBe(true);
      expect(zeroRemainingBtn.attributes('aria-disabled')).toBe('true');
      expect(zeroRemainingBtn.find('.cosmos-upgrade-count').exists()).toBe(false);
      zeroRemainingBtn.element.focus();
      expect(document.activeElement).toBe(zeroRemainingBtn.element);

      // When batch finishes with no eligible Agents left, button unmounts and focus falls back to Reset
      await popoverWrapper.setProps({ upgradeCount: 0, upgradeProgress: '', upgradeUnavailable: 'serverUnsupported' });
      await Vue.nextTick();
      expect(popoverWrapper.find('.cosmos-upgrade-icon-btn').exists()).toBe(false);
      expect(document.activeElement).toBe(popoverWrapper.find('.cosmos-const-reset-btn').element);
      expect(popoverWrapper.find('.cosmos-upgrade-notice').text()).toBe('cosmos.upgrade.serverUnsupported');

      const cfgButtons = popoverWrapper.findAll('.cosmos-cfg-item');
      expect(cfgButtons).toHaveLength(2);
      expect(cfgButtons[0].text()).toContain('chat.sidebar.settings');
      expect(cfgButtons[1].text()).toContain('agentSettings.title');
      await cfgButtons[0].trigger('click');
      expect(popoverWrapper.emitted('open-settings')?.[0]?.[0]).toEqual({});
      await cfgButtons[1].trigger('click');
      expect(popoverWrapper.emitted('open-agent-settings')?.[0]?.[0]).toEqual({ category: 'operations' });
      await popoverWrapper.find('.cosmos-const-reset-btn').trigger('click');
      expect(popoverWrapper.emitted('reset-constants')).toHaveLength(1);

      // 5. CosmosAgentUpgradeButton renders inline header button without wrapper row and preserves disabled status semantics
      upgradeWrapper = mount(CosmosAgentUpgradeButton, {
        props: { reason: '' },
        global: { mocks: { $t: (k) => k } },
      });
      expect(upgradeWrapper.find('.cosmos-upgrade-row').exists()).toBe(false);
      expect(upgradeWrapper.find('.cosmos-upgrade-inline-btn').exists()).toBe(true);
      await upgradeWrapper.find('.cosmos-upgrade-inline-btn').trigger('click');
      expect(upgradeWrapper.emitted('upgrade')).toHaveLength(1);
      await upgradeWrapper.setProps({ reason: 'active' });
      expect(upgradeWrapper.find('.cosmos-upgrade-inline-btn').attributes('aria-disabled')).toBe('true');
      expect(upgradeWrapper.find('.cosmos-hover-upgrade-status').text()).toBe('cosmos.upgrade.active');
      await upgradeWrapper.find('.cosmos-upgrade-inline-btn').trigger('click');
      expect(upgradeWrapper.emitted('upgrade')).toHaveLength(1);
      await upgradeWrapper.setProps({ reason: 'current' });
      expect(upgradeWrapper.find('button').exists()).toBe(false);
    } finally {
      upgradeWrapper?.unmount();
      popoverWrapper?.unmount();
      globalThis.Vue = savedGlobalVue;
      window.Vue = savedWindowVue;
    }
  });

  it('docks corner notifications/constants beside Cosmic Web drawer without collision and supports seamless zoom-to-Milky-Way transitions', async () => {
    const {
      COSMIC_ZOOM_OVERSCROLL,
      normalizeWheelDeltaY,
      stepBoundaryOverscroll,
    } = await import('../../web/cosmos/constants.js');
    const { WEB_ZOOM_LIMITS } = await import('../../web/cosmos/web-graph.js');

    // 1. Pure wheel normalization (pixel, Firefox line, page, trackpad ctrl+wheel pinch)
    expect(normalizeWheelDeltaY({ deltaY: 100, deltaMode: 0 })).toBe(100);
    expect(normalizeWheelDeltaY({ deltaY: -3, deltaMode: 1 })).toBe(-96);
    expect(normalizeWheelDeltaY({ deltaY: 1, deltaMode: 2 })).toBe(120);
    expect(normalizeWheelDeltaY({ deltaY: -10, deltaMode: 0, ctrlKey: true })).toBeCloseTo(-32, 4);
    expect(normalizeWheelDeltaY({ deltaY: 0 })).toBe(0);

    // 2. Pure boundary overscroll accumulator: single nudge stays inside, sustained impulse triggers, pause resets
    let ov = { accum: 0, lastAt: 0 };
    let r = stepBoundaryOverscroll(ov, 100, 1000);
    expect(r.triggered).toBe(false);
    ov = r.next;
    // Pause > resetGapMs resets cleanly so stray ticks after reading never exit
    r = stepBoundaryOverscroll(ov, 100, 1000 + COSMIC_ZOOM_OVERSCROLL.resetGapMs + 50);
    expect(r.triggered).toBe(false);
    expect(r.next.accum).toBe(100);
    ov = r.next;
    // Second deliberate notch crosses threshold
    r = stepBoundaryOverscroll(ov, 100, 1000 + COSMIC_ZOOM_OVERSCROLL.resetGapMs + 120);
    expect(r.triggered).toBe(true);
    expect(r.next.accum).toBe(0);

    // 3. Mount CosmosPage with real CosmosWebOverlay + CosmosSignalStream to verify layout docking, modals, Escape & zoom
    const savedGlobalPinia = globalThis.Pinia;
    const savedWindowPinia = window.Pinia;
    const savedFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({
        prefs: { onboarded: true, enabledDomains: ['ai'], defaultPerspective: 'balanced' },
        domains: [{ id: 'ai', labelZh: 'AI', labelEn: 'AI', colorToken: 'cyan', enabled: true, defaultEnabled: true }],
        stats: { totalClusters: 1, unreadCount: 1, watchHitCount: 0, bookmarkedCount: 0 },
        items: [{ id: 'c-1', domainId: 'ai', headline: 'Quantum leap', colorToken: 'cyan', heatScore: 95, publishedAt: Date.now() }],
        graph: { hubs: [], nodes: [], edges: [] },
      }),
    }));

    const now = Date.now();
    const unreadKey = 'yeaft:ag-earth:sess-1';
    const chatStore = Vue.reactive({
      agents: [{ id: 'ag-earth', name: 'EarthBot', online: true, capabilities: ['yeaft'] }],
      currentAgent: 'ag-earth',
      currentView: 'yeaft',
      authenticated: true,
      _hasHandledAgentList: true,
      connectionState: 'connected',
      workbenchExpanded: false,
      workbenchMaximized: false,
      sidebarSessionCatalog: [
        {
          catalogKey: unreadKey,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-earth', sessionId: 'sess-1' },
          title: 'Build fix',
          availability: 'online',
          createdAt: new Date(now - 60000).toISOString(),
          metadataUpdatedAt: new Date(now - 5000).toISOString(),
          sortRank: 0,
        },
      ],
      sessionProjects: [],
      yeaftProcessingSessions: {},
      yeaftActiveTasksBySession: {},
      yeaftUnreadSessionKeys: { [unreadKey]: true },
      isYeaftSessionUnread(sessionId, agentId = 'ag-earth') {
        return Boolean(this.yeaftUnreadSessionKeys[`yeaft:${agentId}:${sessionId}`]);
      },
      yeaftSessionReplyPreviewByKey: {
        [unreadKey]: { text: 'Finished running build checks.', at: now - 5000, kind: 'assistant', updatedAt: now - 5000 },
      },
      scheduledTaskNotifications: [],
      messagesMap: {},
      setUiMode: vi.fn(),
    });
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

    let wrapper = null;
    try {
      const storeMap = new Map();
      const fakePinia = {
        defineStore: (id, def) => () => {
          if (storeMap.has(id)) return storeMap.get(id);
          const s = Vue.reactive(typeof def.state === 'function' ? def.state() : {});
          for (const [k, fn] of Object.entries(def.getters || {})) {
            const c = Vue.computed(() => fn.call(s, s));
            Object.defineProperty(s, k, { get: () => c.value, enumerable: true, configurable: true });
          }
          for (const [k, fn] of Object.entries(def.actions || {})) s[k] = fn.bind(s);
          storeMap.set(id, s);
          return s;
        },
        useChatStore: () => chatStore,
        useSessionsStore: () => ({ sessionList: [], activeSessionId: null, sessionById: () => null }),
      };
      globalThis.Pinia = fakePinia;
      window.Pinia = fakePinia;

      const { default: CosmosPageMod } = await import('../../web/components/cosmos/CosmosPage.js');
      wrapper = mount(CosmosPageMod, {
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: {
            CosmosQuickComposer: true,
            CosmosConversationDrawer: true,
            CosmosConstantsPopover: true,
            CosmosEventsOverlay: true,
            CosmosGalaxyOverlay: true,
            SettingsPanel: true,
            AgentSettingsPanel: true,
            SessionSettingsModal: true,
          },
        },
      });
      await flushPromises();

      // Enter Cosmic Web (10^24) immediately with News drawer open on desktop & REAL unread notification active
      wrapper.vm.setScaleLogImmediate(24.0);
      wrapper.vm.cosmicWebStore.drawerCollapsed = false;
      wrapper.vm.cosmicWebStore.setDrawerWidth(520, { persist: false });
      await flushPromises();

      expect(wrapper.vm.currentBand).toBe('web');
      expect(wrapper.vm.webDrawerDocked).toBe(true);
      expect(wrapper.vm.signalStream.badgeCount).toBe(1);
      expect(wrapper.find('.cosmos-signal-trigger-count').text()).toBe('1');
      expect(wrapper.find('.cosmos-signal-trigger').attributes('aria-expanded')).toBe('false');
      expect(wrapper.find('.cosmos-signal-stream').exists()).toBe(false);
      expect(wrapper.find('.cosmos-page').classes()).toContain('is-web-band');
      expect(wrapper.find('.cosmos-page').classes()).toContain('is-web-drawer-open');
      expect(wrapper.find('.cosmos-page').attributes('style')).toContain('--c-web-panel-w: 520px');

      // Clicking Signal Stream trigger with active unread signals MUST open the docked popover with real card rendered
      await wrapper.find('.cosmos-signal-trigger').trigger('click');
      await flushPromises();
      expect(wrapper.vm.signalPopoverOpen).toBe(true);
      expect(wrapper.find('.cosmos-signal-trigger').attributes('aria-expanded')).toBe('true');
      expect(wrapper.find('.cosmos-signal-popover.is-drawer-docked').exists()).toBe(true);
      expect(wrapper.find('.cosmos-signal-popover .cosmos-signal-card').text()).toContain('Finished running build checks.');

      // Escape closes topmost Signal popover first WITHOUT closing an open inline news reader
      wrapper.vm.cosmicWebStore.readerOpen = true;
      wrapper.vm.cosmicWebStore.readerClusterId = 'c-1';
      await flushPromises();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(wrapper.vm.signalPopoverOpen).toBe(false);
      expect(wrapper.vm.cosmicWebStore.readerOpen).toBe(true);

      // Escape & j/k shortcuts are ignored by CosmosWebOverlay when higher-layer Settings modal (z-index 80) is open
      wrapper.vm.settingsModal.open = true;
      wrapper.vm.cosmicWebStore.cursorClusterId = null;
      await flushPromises();
      const jEv = new KeyboardEvent('keydown', { key: 'j', cancelable: true });
      window.dispatchEvent(jEv);
      expect(jEv.defaultPrevented).toBe(false);
      expect(wrapper.vm.cosmicWebStore.cursorClusterId).toBeFalsy();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(wrapper.vm.settingsModal.open).toBe(false);
      expect(wrapper.vm.cosmicWebStore.readerOpen).toBe(true);

      // Escape closes Star Atlas dropdown (z-index 31) before touching background inline news reader
      await wrapper.find('.cosmos-voyage-sys-btn').trigger('click');
      await flushPromises();
      expect(wrapper.vm.voyageOverlayRef?.isAtlasOpen?.()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(wrapper.vm.voyageOverlayRef?.isAtlasOpen?.()).toBe(false);
      expect(wrapper.vm.cosmicWebStore.readerOpen).toBe(true);

      // Opening domain dropdown closes corner popovers & Star Atlas, and Escape closes domain dropdown before touching inline news reader
      await wrapper.find('.cosmos-signal-trigger').trigger('click');
      await wrapper.find('.cosmos-voyage-sys-btn').trigger('click');
      await flushPromises();
      expect(wrapper.vm.signalPopoverOpen).toBe(true);
      expect(wrapper.vm.voyageOverlayRef?.isAtlasOpen?.()).toBe(true);
      await wrapper.find('.cw-domain-trigger').trigger('click');
      await flushPromises();
      expect(wrapper.vm.webOverlayRef?.isDomainMenuOpen?.()).toBe(true);
      expect(wrapper.vm.signalPopoverOpen).toBe(false);
      expect(wrapper.vm.voyageOverlayRef?.isAtlasOpen?.()).toBe(false);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      await flushPromises();
      expect(wrapper.vm.webOverlayRef?.isDomainMenuOpen?.()).toBe(false);
      expect(wrapper.vm.cosmicWebStore.readerOpen).toBe(true);

      // Opening full-screen News modal elevates .cw-overlay (.is-modal-open) & auto-closes corner popovers + Star Atlas + domain menu
      await wrapper.find('.cw-domain-trigger').trigger('click');
      await wrapper.find('.cosmos-signal-trigger').trigger('click');
      await wrapper.find('.cosmos-voyage-sys-btn').trigger('click');
      await flushPromises();
      expect(wrapper.vm.signalPopoverOpen).toBe(true);
      expect(wrapper.vm.voyageOverlayRef?.isAtlasOpen?.()).toBe(true);
      wrapper.vm.cosmicWebStore.prefsModalOpen = true;
      await flushPromises();
      expect(wrapper.vm.signalPopoverOpen).toBe(false);
      expect(wrapper.vm.voyageOverlayRef?.isAtlasOpen?.()).toBe(false);
      expect(wrapper.vm.webOverlayRef?.isDomainMenuOpen?.()).toBe(false);
      expect(wrapper.find('.cw-overlay').classes()).toContain('is-modal-open');
      wrapper.vm.cosmicWebStore.prefsModalOpen = false;
      wrapper.vm.cosmicWebStore.readerOpen = false;
      await flushPromises();

      // Interrupted drag-resize cleans up cleanly if News drawer collapses mid-drag
      const handle = wrapper.find('.cw-drawer-resize-handle');
      await handle.trigger('pointerdown', { button: 0, pointerId: 1, clientX: 920 });
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 880 }));
      await flushPromises();
      expect(wrapper.vm.webDrawerResizing).toBe(true);
      wrapper.vm.cosmicWebStore.drawerCollapsed = true;
      await flushPromises();
      expect(wrapper.vm.webDrawerDocked).toBe(false);
      expect(wrapper.vm.webDrawerResizing).toBe(false);
      expect(document.body.style.cursor).toBe('');
      expect(wrapper.find('.cosmos-page').classes()).not.toContain('is-web-drawer-open');
      wrapper.vm.cosmicWebStore.drawerCollapsed = false;
      await flushPromises();

      // 4. Wheel zoom inside Cosmic Web:
      //    (a) scrolling OUT at 1.0x when targetScaleLog < 24.0 finishes arriving cleanly to 24.0
      const mkWheel = (deltaY, extra = {}) => ({
        deltaY,
        deltaMode: 0,
        clientX: 400,
        clientY: 400,
        preventDefault: vi.fn(),
        target: { closest: () => null },
        ...extra,
      });
      wrapper.vm.setScaleLogImmediate(23.1);
      await flushPromises();
      wrapper.vm.onStageWheel(mkWheel(120));
      expect(wrapper.vm.getTargetScaleLog()).toBe(24.0);
      wrapper.vm.setScaleLogImmediate(24.0);
      await flushPromises();

      //    (b) Wheel zoom IN zooms 1.0x -> 4.5x, then continuing past 4.5x dives cleanly into Milky Way (21.0)!
      for (let i = 0; i < 8; i++) wrapper.vm.onStageWheel(mkWheel(-120));
      expect(wrapper.vm.webCameraZoomRef).toBeCloseTo(WEB_ZOOM_LIMITS.max, 2);
      for (let i = 0; i < 3; i++) wrapper.vm.onStageWheel(mkWheel(-120));
      expect(wrapper.vm.getTargetScaleLog()).toBe(21.0);
      // Cooldown prevents immediate wheel inertia from overshooting past Milky Way into Solar System
      wrapper.vm.onStageWheel(mkWheel(-120));
      expect(wrapper.vm.getTargetScaleLog()).toBe(21.0);

      //    (c) Touch pinch OUT inside Cosmic Web at 4.5x survives neutral ratio===1 frames and dives into Milky Way (21.0)!
      wrapper.vm.jumpToScale(24.0);
      wrapper.vm.setScaleLogImmediate(24.0);
      wrapper.vm.onWebZoomDelta(4.0); // reaches 4.5x
      await flushPromises();
      expect(wrapper.vm.webCameraZoomRef).toBeCloseTo(WEB_ZOOM_LIMITS.max, 2);
      const canvas = wrapper.find('.cosmos-gl-canvas');
      await canvas.trigger('pointerdown', { pointerType: 'touch', pointerId: 10, clientX: 200, clientY: 300 });
      await canvas.trigger('pointerdown', { pointerType: 'touch', pointerId: 11, clientX: 300, clientY: 300 }); // dist = 100
      window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 11, clientX: 310, clientY: 300 })); // dist = 110 (log ~0.095)
      // Neutral frame (same distance) must NOT wipe accumulated overscroll
      window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 11, clientX: 310, clientY: 300 }));
      window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 11, clientX: 325, clientY: 300 })); // dist = 125 (total log ~0.22 >= 0.16)
      expect(wrapper.vm.getTargetScaleLog()).toBe(21.0);
      window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 10 }));
      window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 11 }));

      // 5. Planet Focus in Solar System:
      //    (a) zooming IN stays on planet up to 24x (NEVER enters Black Hole Horizon)
      wrapper.vm.jumpToScale(13.0);
      wrapper.vm.setScaleLogImmediate(13.0);
      wrapper.vm.focusPlanet('earth', { defaultZoom: 1.4 });
      await flushPromises();
      expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
      for (let i = 0; i < 15; i++) wrapper.vm.onStageWheel(mkWheel(-120));
      expect(wrapper.vm.planetFocusZoom).toBeCloseTo(24, 1);
      expect(wrapper.vm.focusedCameraPlanetId).toBe('earth');
      expect(wrapper.vm.getTargetScaleLog()).toBe(13.0);

      //    (b) zooming OUT past 0.8x smoothly exits planet focus so user can zoom out to Milky Way
      wrapper.vm.setPlanetZoom(1.1);
      for (let i = 0; i < 8; i++) wrapper.vm.onStageWheel(mkWheel(120));
      expect(wrapper.vm.focusedCameraPlanetId).toBeNull();
      expect(wrapper.vm.currentBand).toBe('solar');

      //    (c) Touch pinch IN on focused planet at 0.8x survives neutral ratio===1 frames and exits planet focus
      wrapper.vm.jumpToScale(13.0);
      wrapper.vm.setScaleLogImmediate(13.0);
      wrapper.vm.focusPlanet('earth', { defaultZoom: 0.8 });
      await flushPromises();
      await canvas.trigger('pointerdown', { pointerType: 'touch', pointerId: 20, clientX: 200, clientY: 300 });
      await canvas.trigger('pointerdown', { pointerType: 'touch', pointerId: 21, clientX: 400, clientY: 300 }); // dist = 200
      window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 21, clientX: 380, clientY: 300 })); // dist = 180 (log ~0.105)
      window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 21, clientX: 380, clientY: 300 })); // neutral frame
      window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 21, clientX: 360, clientY: 300 })); // dist = 160 (total log ~0.223 >= 0.16)
      expect(wrapper.vm.focusedCameraPlanetId).toBeNull();
      window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 20 }));
      window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 21 }));

      //    (d) Zoom OUT via Firefox DOM_DELTA_LINE wheel events cleanly reaches Milky Way (>= 18.2)
      wrapper.vm.jumpToScale(13.0); // clears transition cooldown immediately
      for (let i = 0; i < 6; i++) wrapper.vm.onStageWheel(mkWheel(3, { deltaMode: 1 }));
      expect(wrapper.vm.getTargetScaleLog()).toBeGreaterThanOrEqual(18.2);
      expect(wrapper.vm.getTargetScaleLog()).toBeLessThan(22.4);
    } finally {
      if (wrapper) wrapper.unmount();
      Object.defineProperty(window, 'innerWidth', { value: prevInnerWidth, configurable: true, writable: true });
      globalThis.Pinia = savedGlobalPinia;
      window.Pinia = savedWindowPinia;
      globalThis.fetch = savedFetch;
    }
  });

  it('unifies Cosmos Workbench & Creation glass styling, passes planetTheme across CreationCreateModal/TerminalTab, accounts for tab gap overflow, and suppresses inline waiting text in MessageList', async () => {
    const convCss = readFileSync(resolve(process.cwd(), 'web/styles/cosmos/conversation.css'), 'utf8');
    const settingsCss = readFileSync(resolve(process.cwd(), 'web/styles/cosmos/settings.css'), 'utf8');
    const termSrc = readFileSync(resolve(process.cwd(), 'web/components/TerminalTab.js'), 'utf8');
    const fileEditorSrc = readFileSync(resolve(process.cwd(), 'web/components/files/fileEditor.js'), 'utf8');

    // 1. Unified planetary glass split drawer + contain: layout + Creations/Canvas/CodeMirror Cosmos styling + z-index preservation
    expect(convCss).toMatch(/\.cosmos-drawer\.is-workbench-split\s*\{/);
    expect(convCss).toMatch(/\.cosmos-drawer-body\.is-workbench-split\s*>\s*\.cosmos-workbench-host\s*\{[\s\S]*?contain:\s*layout;/);
    expect(convCss).toMatch(/\.cosmos-drawer-body\.is-workbench-split\s*>\s*\.cosmos-workbench-host::before\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s*\{[\s\S]*?--bg-main:\s*transparent;/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.creation-wb-topbar\s+\.creation-wb-tabs\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.creation-wb-tree-row\.is-active\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.canvas-segmented\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.canvas-review-trigger\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.markdown-body\s+code:not\(pre code\)\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.cm-s-material-darker\.CodeMirror\s*\{/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.cm-s-material-darker\s+\.cm-comment\s*\{[^}]*color:\s*var\(--syntax-comment\)/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.cm-s-material-darker\s+\.CodeMirror-linenumber\s*\{[^}]*color:\s*#94acc9/i);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.quick-open-dialog/);
    expect(convCss).toMatch(/\.cosmos-workbench-host\s+\.folder-picker-dialog/);
    expect(settingsCss).toMatch(/\.creation-create-modal/);
    expect(settingsCss).toMatch(/\.creation-create-select-menu\.modern-select-menu\.cosmos-settings-surface\s*\{[^}]*z-index:\s*1350/);
    expect(termSrc).toMatch(/closest\?\.\('\.cosmos-workbench-host'\)/);
    expect(fileEditorSrc).toMatch(/closest\?\.\('\.cosmos-workbench-host'\)/);

    // Verify Cosmos terminal ANSI palette keeps explicit SGR 40 black background authentically dark
    // (white/all non-black foregrounds >= 4.5:1 on both all 9 planet backgrounds AND explicit ANSI black bg),
    // while delegating black-on-dark foreground legibility to xterm's per-cell minimumContrastRatio: 4.5.
    const relLum = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (fg, bg) => {
      const [l1, l2] = [relLum(fg), relLum(bg)].sort((a, b) => b - a);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    const cosmosBlockMatch = termSrc.match(/if \(cosmosHost\)[\s\S]*?return \{([\s\S]*?)\};/);
    expect(cosmosBlockMatch).not.toBeNull();
    const cosmosPaletteBlock = cosmosBlockMatch[1];
    const readPaletteColor = (key) => cosmosPaletteBlock.match(new RegExp(`${key}:\\s*'(#[0-9a-f]{6})'`, 'i'))?.[1];
    const ansiBlack = readPaletteColor('black');
    const ansiWhite = readPaletteColor('white');
    const ansiBrightBlack = readPaletteColor('brightBlack');
    expect(ansiBlack).toBeTruthy();
    expect(ansiWhite).toBeTruthy();
    expect(ansiBrightBlack).toBeTruthy();
    // Explicit ANSI black background (SGR 40) stays dark with high contrast for standard white
    expect(relLum(ansiBlack)).toBeLessThan(0.03);
    expect(contrast(ansiWhite, ansiBlack)).toBeGreaterThanOrEqual(10);
    const allPlanetBgs = [
      '#070f1e', '#061122', '#120e08', '#140b09', '#140909',
      '#0c0e14', '#140f07', '#051116', '#050b1e',
    ];
    for (const key of ['foreground', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite']) {
      const color = readPaletteColor(key);
      expect(color, `missing ${key}`).toBeTruthy();
      expect(contrast(color, ansiBlack), `${key} on ANSI black`).toBeGreaterThanOrEqual(4.5);
      for (const bg of allPlanetBgs) {
        expect(contrast(color, bg), `${key} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }

    // 2. Mount real teleported CreationCreateModal inside CosmosConversationDrawer to verify planet reactivity + unmount cleanup
    const { applyQueryProgress } = await import('../../web/stores/helpers/query-progress.js');
    const savedGlobalPinia = globalThis.Pinia;
    const savedWindowPinia = window.Pinia;
    vi.stubGlobal('Vue', Vue);
    const chatStore = Vue.reactive({
      currentView: 'yeaft',
      currentAgent: 'ag-earth',
      currentConversation: 'conv-earth',
      activeConversationId: 'conv-earth',
      yeaftConversationId: 'conv-earth',
      yeaftConversationIdsByAgent: { 'ag-earth': 'conv-earth' },
      isConversationConnecting: () => false,
      yeaftActiveSessionFilter: 'sess-1',
      activeSessionRoute: { runtimeProvider: 'yeaft', agentId: 'ag-earth', sessionId: 'sess-1' },
      agents: [{ id: 'ag-earth', name: 'server', online: true, workDir: '/work', capabilities: ['workbench_session_routes', 'creations', 'creation_workbench_files', 'terminal', 'file_editor'] }],
      messages: [],
      messagesMap: { 'conv-earth': [] },
      sessionProjects: [],
      workbenchExpanded: true,
      workbenchMaximized: false,
      workbenchRouteProtocolSupported: true,
      connectionState: 'connected',
      chatHistoryConnectionGeneration: 1,
      activeVpTurns: {
        'ag-earth\u001fturn-wait-1': {
          agentId: 'ag-earth',
          conversationId: 'conv-earth',
          sessionId: 'sess-1',
          vpId: 'omni',
          turnId: 'turn-wait-1',
          threadId: 'main',
          connectionGeneration: 1,
        },
      },
      vpStatuses: {
        'ag-earth:sess-1:omni': {
          agentId: 'ag-earth',
          sessionId: 'sess-1',
          vpId: 'omni',
          state: 'thinking',
          turnId: 'turn-wait-1',
          threads: [{ turnId: 'turn-wait-1', threadId: 'main', state: 'thinking' }],
        },
      },
      yeaftQueryProgressByTurn: {},
      yeaftSessionTurnsBySession: {},
      yeaftRetryableTurnsBySession: {},
      yeaftAvailableModels: [],
      llmConfig: {},
      waitingAnimation: 'cat',
      isProcessing: true,
      isYeaftSessionProcessing: () => true,
      isYeaftSessionUnread: () => false,
      hasAgentCapability: (aid, cap) => aid === 'ag-earth' && ['workbench_session_routes', 'creations', 'creation_workbench_files', 'terminal', 'file_editor'].includes(cap),
      sendWsMessage: vi.fn(() => true),
      rememberWorkbenchPanelState: vi.fn(),
      restoreWorkbenchPanelState: vi.fn(),
      workbenchPanelWidthForRoute: () => null,
      setWorkbenchPanelWidth: vi.fn(),
      toggleWorkbench: vi.fn(),
      toggleWorkbenchMaximized: vi.fn(),
    });
    const sessionsStore = Vue.reactive({
      activeSessionId: 'sess-1',
      sessionList: [{ id: 'sess-1', agentId: 'ag-earth', name: 'Study', roster: [{ id: 'omni' }] }],
      sessionById: (id, aid) => (id === 'sess-1' && (!aid || aid === 'ag-earth') ? { id: 'sess-1', agentId: 'ag-earth', name: 'Study', roster: [{ id: 'omni' }] } : null),
    });
    const creationsStore = Vue.reactive({
      byAgent: { 'ag-earth': { list: [] } },
      pendingWorkbenchTarget: null,
      creationsForAgent: () => [],
    });
    const piniaShim = {
      defineStore: () => () => creationsStore,
      useChatStore: () => chatStore,
      useSessionsStore: () => sessionsStore,
      useCreationsStore: () => creationsStore,
      useVpStore: () => ({ vpLabel: (id) => id, vpTextColor: () => '' }),
    };
    globalThis.Pinia = piniaShim;
    window.Pinia = piniaShim;

    // Seed a waitingStage ('background_task') distinct from broker state ('thinking') via real applyQueryProgress
    applyQueryProgress(chatStore, {
      agentId: 'ag-earth',
      conversationId: 'conv-earth',
      event: {
        type: 'query_progress',
        sessionId: 'sess-1',
        vpId: 'omni',
        turnId: 'turn-wait-1',
        threadId: 'main',
        revision: 1,
        waitingStage: 'background_task',
      },
    });
    const storedProgress = Object.values(chatStore.yeaftQueryProgressByTurn).find((e) => e.progress?.turnId === 'turn-wait-1');
    expect(storedProgress?.progress?.waitingStage).toBe('background_task');

    // Confirm Cosmos Signal Stream projection reads waitingStage ('background_task') rather than falling back to broker ('thinking')
    const projected = projectAgentsForCosmos({
      chatStore,
      sessionsStore,
      nowMs: Date.now(),
      isEn: false,
      t: (k) => k,
    });
    expect(projected['ag-earth']?.sessions?.[0]?.status).toBe('running');
    expect(projected['ag-earth']?.sessions?.[0]?.runningStatusText).toBe('等待后台任务…');

    let drawerWrapper = null;
    let listWrapper = null;
    let wbWrapper = null;
    let termWrapper = null;
    const savedTerminal = globalThis.Terminal;
    const savedFitAddon = globalThis.FitAddon;
    const savedGetComputedStyle = window.getComputedStyle;
    try {
      const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
      const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');
      const ModalHostWorkbench = {
        name: 'WorkbenchPanel',
        components: { CreationCreateModal },
        template: '<div class="modal-host-wb"><CreationCreateModal :visible="true" initial-agent-id="ag-earth" /></div>',
      };
      drawerWrapper = mount(CosmosConversationDrawer, {
        attachTo: document.body,
        props: {
          agent: { id: 'ag-earth', name: 'server', online: true, sessions: [{ id: 'sess-1', title: 'Study', runtimeProvider: 'yeaft', status: 'running' }] },
          planetId: 'saturn',
        },
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: {
            MessageList: true,
            ChatInput: true,
            CosmosComposerTuning: true,
            VpTimelinePane: true,
            ScheduledTaskBar: true,
            YeaftConversationOutline: true,
            FolderPickerDialog: true,
            ModernSelect: true,
            WorkbenchPanel: ModalHostWorkbench,
          },
        },
      });
      await flushPromises();
      const overlay = document.body.querySelector('.creation-create-overlay');
      expect(overlay).not.toBeNull();
      expect(overlay.classList.contains('cosmos-settings-surface')).toBe(true);
      expect(overlay.getAttribute('data-planet-theme')).toBe('saturn');
      await drawerWrapper.setProps({ planetId: 'mars' });
      await flushPromises();
      expect(overlay.getAttribute('data-planet-theme')).toBe('mars');
      drawerWrapper.unmount();
      drawerWrapper = null;
      await flushPromises();
      expect(document.body.querySelector('.creation-create-overlay')).toBeNull();

      // 3. MessageList suppresses visible transient waitingStage lines while announcing per-turn waiting phases
      //    via a visually hidden role="status" live region, VpTimelinePane displays per-turn waitingStage phases
      //    in Session Activity (for Classic & Cosmos), and MessageList still surfaces real timeout failures.
      const { default: MessageList } = await import('../../web/components/MessageList.js');
      const { default: VpTimelinePane } = await import('../../web/components/VpTimelinePane.js');
      const activeWaitingRow = {
        key: 'user:ut-wait-1',
        agentId: 'ag-earth',
        sessionId: 'sess-1',
        vpId: 'omni',
        userTurnId: 'ut-wait-1',
        label: 'Study plan',
        status: 'thinking',
        startedAt: Date.now() - 1000,
        observations: [{ turnId: 'turn-wait-1', threadId: 'main', waitingStage: 'background_task', revision: 1 }],
        errors: [],
        liveExecutionKeys: [],
      };
      listWrapper = mount(MessageList, {
        props: {
          toolsInStatus: true,
          hideWaitingAnimation: false,
          sessionActivity: [activeWaitingRow],
        },
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: {
            AgentInstaller: true,
            VirtualTranscript: { template: '<div class="vt-stub" />' },
            ConcurrentUserTurns: true,
            SubAgentCard: true,
            SessionLaneWait: true,
          },
        },
      });
      expect(listWrapper.findAll('.session-response-status-line')).toHaveLength(0);
      expect(listWrapper.find('.session-compact-waiting-phase').exists()).toBe(false);
      const srWait = listWrapper.find('.session-waiting-stage-status');
      expect(srWait.exists()).toBe(true);
      expect(srWait.attributes('role')).toBe('status');
      expect(srWait.text()).toContain('yeaft.vpTimeline.status.background_task');
      // When Classic Session Status pane is closed (compactWaitingPhase=true), show compact single-line phase label
      await listWrapper.setProps({ compactWaitingPhase: true });
      expect(listWrapper.find('.session-compact-waiting-phase').text()).toBe('yeaft.vpTimeline.status.background_task');
      await listWrapper.setProps({ compactWaitingPhase: false });
      expect(listWrapper.find('.session-compact-waiting-phase').exists()).toBe(false);

      // 3b. Parallel two-turn regression: Cosmos defaults (compactWaitingPhase=false, laneWaitingPhase=false)
      //     must NOT leak waiting-phase text into visible lane headers while preserving nonvisual announcements;
      //     Classic opt-in (laneWaitingPhase=true) renders per-lane waiting phases and STILL announces any
      //     standalone execution without a matching lane via .session-waiting-stage-status.
      const prevTurnsMap = chatStore.yeaftSessionTurnsBySession;
      const prevSessionTurns = chatStore.yeaftSessionTurns;
      const prevMessages = chatStore.messages;
      const prevMessagesMap = chatStore.messagesMap;
      const twoTurns = [
        { userTurnId: 'ut-p1', userMessageId: 'um-1', state: 'running', startedAt: Date.now() - 2000, executions: [{ vpId: 'omni', turnId: 'et-p1', threadId: 't1', state: 'running' }] },
        { userTurnId: 'ut-p2', userMessageId: 'um-2', state: 'running', startedAt: Date.now() - 1000, executions: [{ vpId: 'omni', turnId: 'et-p2', threadId: 't2', state: 'running' }] },
      ];
      chatStore.messages = [
        { id: 'um-1', type: 'user', userTurnId: 'ut-p1', sessionId: 'sess-1', content: 'First task', timestamp: Date.now() - 2000 },
        { id: 'um-2', type: 'user', userTurnId: 'ut-p2', sessionId: 'sess-1', content: 'Second task', timestamp: Date.now() - 1000 },
      ];
      chatStore.messagesMap = { 'conv-earth': chatStore.messages };
      chatStore.yeaftSessionTurns = twoTurns;
      chatStore.yeaftSessionTurnsBySession = {
        'ag-earth\u001fsess-1': {
          agentId: 'ag-earth',
          conversationId: 'conv-earth',
          sessionId: 'sess-1',
          connectionGeneration: 1,
          turns: twoTurns,
        },
      };
      const parallelActivity = [
        {
          key: 'user:ut-p1', agentId: 'ag-earth', sessionId: 'sess-1', vpId: 'omni', userTurnId: 'ut-p1', label: 'First task',
          status: 'running', startedAt: Date.now() - 2000,
          observations: [{ turnId: 'et-p1', threadId: 't1', waitingStage: 'provider', revision: 1 }],
          errors: [], liveExecutionKeys: [],
        },
        {
          key: 'user:ut-p2', agentId: 'ag-earth', sessionId: 'sess-1', vpId: 'omni', userTurnId: 'ut-p2', label: 'Second task',
          status: 'running', startedAt: Date.now() - 1000,
          observations: [{ turnId: 'et-p2', threadId: 't2', waitingStage: 'retrying', revision: 1 }],
          errors: [], liveExecutionKeys: [],
        },
        {
          key: 'engine:bg-vp::bg-turn::main', agentId: 'ag-earth', sessionId: 'sess-1', vpId: 'bg-vp', turnId: 'bg-turn',
          status: 'running', startedAt: Date.now() - 500,
          observations: [{ turnId: 'bg-turn', threadId: 'main', waitingStage: 'background_task', revision: 1 }],
          errors: [], liveExecutionKeys: [],
        },
      ];
      const parallelList = mount(MessageList, {
        props: {
          toolsInStatus: true,
          hideWaitingAnimation: true,
          sessionActivity: parallelActivity,
        },
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: {
            AgentInstaller: true,
            VirtualTranscript: { template: '<div class="vt-stub" />' },
            SubAgentCard: true,
            SessionLaneWait: true,
          },
        },
      });
      // Cosmos default (laneWaitingPhase=false): visible lane headers stay on generic 'chat.concurrent.running',
      // zero visible waiting-phase text leaks, and nonvisual live region preserves all three phases.
      const cosmosLaneStates = parallelList.findAll('.concurrent-turn-state').map(el => el.text());
      expect(cosmosLaneStates).toEqual(['chat.concurrent.running', 'chat.concurrent.running']);
      expect(parallelList.find('.session-compact-waiting-phase').exists()).toBe(false);
      expect(parallelList.findAll('.session-response-status-line')).toHaveLength(0);
      const cosmosSrText = parallelList.find('.session-waiting-stage-status').text();
      expect(cosmosSrText).toContain('yeaft.vpTimeline.status.provider');
      expect(cosmosSrText).toContain('yeaft.vpTimeline.status.retrying');
      expect(cosmosSrText).toContain('yeaft.vpTimeline.status.background_task');
      // Classic opt-in (laneWaitingPhase=true): lanes visibly show their own waiting phases, while the
      // transcript live region suppresses lane-announced phases and STILL announces the standalone execution.
      await parallelList.setProps({ laneWaitingPhase: true });
      const classicLaneStates = parallelList.findAll('.concurrent-turn-state').map(el => el.text());
      expect(classicLaneStates).toEqual(['yeaft.vpTimeline.status.provider', 'yeaft.vpTimeline.status.retrying']);
      const classicSrText = parallelList.find('.session-waiting-stage-status').text();
      expect(classicSrText).not.toContain('yeaft.vpTimeline.status.provider');
      expect(classicSrText).not.toContain('yeaft.vpTimeline.status.retrying');
      expect(classicSrText).toBe('yeaft.vpTimeline.status.background_task');
      parallelList.unmount();
      chatStore.yeaftSessionTurns = prevSessionTurns;
      chatStore.yeaftSessionTurnsBySession = prevTurnsMap;
      chatStore.messages = prevMessages;
      chatStore.messagesMap = prevMessagesMap;

      const timelineWrapper = mount(VpTimelinePane, {
        props: {
          rows: [activeWaitingRow],
          visible: true,
        },
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: { TerminalOutput: true, SessionToolDetails: true },
        },
      });
      expect(timelineWrapper.find('.yeaft-vp-timeline-row-status').text()).toBe('yeaft.vpTimeline.status.background_task');
      await timelineWrapper.setProps({
        rows: [{ ...activeWaitingRow, observations: [{ turnId: 'turn-wait-1', threadId: 'main', waitingStage: null, revision: 2 }] }],
      });
      expect(timelineWrapper.find('.yeaft-vp-timeline-row-status').text()).toBe('yeaft.vpTimeline.status.thinking');
      timelineWrapper.unmount();

      await listWrapper.setProps({
        sessionActivity: [
          {
            vpId: 'omni',
            userTurnId: 'ut-1',
            errors: [{ turnId: 'turn-timeout-1', code: 'provider_watchdog_timeout', retryAttempts: 1 }],
          },
        ],
      });
      expect(listWrapper.find('.session-waiting-stage-status').text()).toBe('');
      const failureLines = listWrapper.findAll('.session-response-status-line.is-failure');
      expect(failureLines).toHaveLength(1);
      expect(failureLines[0].text()).toContain('yeaft.queryProgress.waiting.failedAfterRetry');

      // 4. WorkbenchPanel tab overflow measures BOTH tabList flex gap (4px) AND header flex gap (5px in Cosmos),
      //    and uses minimum outer tab widths so a long tab expanding during overflow cannot trap hidden tabs
      //    after widening just past minFitWidth.
      const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
      wbWrapper = mount(WorkbenchPanel, {
        attachTo: document.body,
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: { WorkbenchCapabilityHost: true, BrowserPanel: true, NavigationIcon: true },
        },
      });
      await flushPromises();
      await wbWrapper.find('[data-workbench-capability="browser"]').trigger('click');
      await wbWrapper.find('.workbench-add-btn').trigger('click');
      await wbWrapper.find('.workbench-add-menu [data-workbench-capability="files"]').trigger('click');
      await wbWrapper.find('.workbench-add-btn').trigger('click');
      await wbWrapper.find('.workbench-add-menu [data-workbench-capability="terminal"]').trigger('click');
      await flushPromises();
      // Make the long-label 'files' tab active BEFORE shrinking so overflow keeps 'files' visible
      // and hides 'terminal', genuinely letting 'files' expand to 155px during overflow.
      await wbWrapper.find('.workbench-item-tab[data-workbench-item-id="files"] .workbench-item-select').trigger('click');
      await flushPromises();
      expect(wbWrapper.findAll('.workbench-item-tab')).toHaveLength(3);
      // Cosmos 320px mobile geometry: 3 tabs with min-width 76px (where active tab 'files' has a long label
      // that expands to 155px whenever the 3rd tab is hidden!) + 3*4px tabGap + 28px Add = 268px minimum all-fit need.
      // Header padding 20px + close 28px + headerGap 5px leaves unmounted railWidth = 267px (1px short!).
      // Mounting the 28px overflow trigger + 5px headerGap shrinks the rail by 33px to 234px.
      let baseRailWidth = 267;
      const headerEl = wbWrapper.find('.workbench-header').element;
      const railEl = wbWrapper.find('.workbench-tab-rail').element;
      const listEl = wbWrapper.find('.workbench-tabs').element;
      const launcherEl = wbWrapper.find('.workbench-add-wrap').element;
      const currentRailWidth = () => {
        const triggerBtn = wbWrapper.find('.workbench-open-items-btn');
        if (triggerBtn.exists()) {
          triggerBtn.element.getBoundingClientRect = () => ({ width: 28, height: 28, left: 0, top: 0, right: 28, bottom: 28 });
          return baseRailWidth - 33; // 28px Cosmos trigger + 5px Cosmos header gap
        }
        return baseRailWidth;
      };
      Object.defineProperty(railEl, 'clientWidth', { configurable: true, get: currentRailWidth });
      railEl.getBoundingClientRect = () => ({ width: currentRailWidth(), height: 40, left: 0, top: 0, right: currentRailWidth(), bottom: 40 });
      launcherEl.getBoundingClientRect = () => ({ width: 28, height: 28, left: 0, top: 0, right: 28, bottom: 28 });
      const stubTabRects = () => {
        const overflowed = wbWrapper.find('.workbench-open-items-btn').exists();
        for (const tabEl of listEl.querySelectorAll('.workbench-item-tab')) {
          const isLongTab = tabEl.dataset.workbenchItemId === 'files';
          const w = isLongTab && overflowed ? 155 : 76;
          tabEl.getBoundingClientRect = () => ({ width: w, height: 28, left: 0, top: 0, right: w, bottom: 28 });
        }
      };
      stubTabRects();
      window.getComputedStyle = (el) => {
        if (el === listEl) return { columnGap: '4px', gap: '4px' };
        if (el === headerEl) return { columnGap: '5px', gap: '5px' };
        if (el?.classList?.contains?.('workbench-item-tab')) return { minWidth: '76px', boxSizing: 'border-box' };
        return savedGetComputedStyle.call(window, el);
      };
      // At 267px (1px below 268px minFitWidth): pass 1 mounts trigger -> rail shrinks to 234px,
      // active 'files' tab stays visible and expands to 155px -> pass 2 recomputes 234 + 28 + 5 = 267 < 268.
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));
      await flushPromises();
      stubTabRects();
      expect(wbWrapper.find('.workbench-open-items-btn').exists()).toBe(true);
      const expandedFilesTab = wbWrapper.find('.workbench-item-tab[data-workbench-item-id="files"]');
      expect(expandedFilesTab.exists()).toBe(true);
      expect(expandedFilesTab.element.getBoundingClientRect().width).toBe(155);
      // Run a second resize pass while mounted & expanded to 155px so updateTabOverflow actually measures 155px
      // and clamps it via CSS min-width (76px), keeping overflow active at 267px without flapping.
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));
      await flushPromises();
      expect(wbWrapper.find('.workbench-open-items-btn').exists()).toBe(true);
      expect(wbWrapper.find('.workbench-item-tab[data-workbench-item-id="files"]').exists()).toBe(true);
      // Widening to exact minFitWidth 268px (still far below 76 + 155 + 76 + 12 + 28 = 347px!)
      // MUST clear overflow immediately so the 3rd tab is never trapped by the expanded long tab!
      baseRailWidth = 268;
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));
      await flushPromises();
      expect(wbWrapper.find('.workbench-open-items-btn').exists()).toBe(false);
      expect(wbWrapper.findAll('.workbench-item-tab')).toHaveLength(3);
      window.getComputedStyle = savedGetComputedStyle;

      // 5. TerminalTab updates existing open xterm panes live when cosmosSettingsPlanet changes without recreating them
      const createdTerms = [];
      globalThis.Terminal = {
        Terminal: class MockXterm {
          constructor(opts) {
            this.options = { ...opts };
            this.cols = 80;
            this.rows = 24;
            this.element = document.createElement('div');
            createdTerms.push(this);
          }
          loadAddon() {}
          attachCustomKeyEventHandler() {}
          onData() {}
          open(el) { el.appendChild(this.element); }
          focus() {}
          dispose() {}
        },
      };
      globalThis.FitAddon = { FitAddon: class MockFit { fit() {} } };
      const planetRef = Vue.ref('earth');
      const { default: TerminalTab } = await import('../../web/components/TerminalTab.js');
      const TermHost = {
        components: { TerminalTab },
        template: '<div class="cosmos-workbench-host" :data-planet-theme="planet"><TerminalTab route-key="yeaft:ag-earth:sess-1" runtime-provider="yeaft" agent-id="ag-earth" session-id="sess-1" conversation-id="conv-earth" workspace-generation="wg-1" /></div>',
        setup() {
          Vue.provide('cosmosSettingsPlanet', planetRef);
          Vue.provide('t', (k) => k);
          return { planet: planetRef };
        },
      };
      window.getComputedStyle = (el) => {
        if (el?.classList?.contains?.('cosmos-workbench-host')) {
          const p = el.getAttribute('data-planet-theme');
          return {
            getPropertyValue: (prop) => {
              if (prop === '--p-tint-rgb') return p === 'mars' ? '20, 9, 9' : '6, 17, 34';
              if (prop === '--p-accent') return p === 'mars' ? '#f57a56' : '#68c8ff';
              return '';
            },
          };
        }
        return savedGetComputedStyle.call(window, el);
      };
      termWrapper = mount(TermHost, {
        attachTo: document.body,
        global: { config: { globalProperties: { $t: (k) => k } } },
      });
      await flushPromises();
      await termWrapper.find('.terminal-toolbar button').trigger('click');
      await flushPromises();
      expect(createdTerms.length).toBeGreaterThanOrEqual(2);
      const countBeforePlanetSwitch = createdTerms.length;
      for (const term of createdTerms) {
        expect(term.options.minimumContrastRatio).toBe(4.5);
        expect(term.options.theme.background).toBe('rgb(6, 17, 34)');
        expect(term.options.theme.cursor).toBe('#68c8ff');
      }
      planetRef.value = 'mars';
      await flushPromises();
      expect(createdTerms).toHaveLength(countBeforePlanetSwitch); // Updated in place, NOT recreated
      for (const term of createdTerms) {
        expect(term.options.theme.background).toBe('rgb(20, 9, 9)');
        expect(term.options.theme.cursor).toBe('#f57a56');
      }
    } finally {
      window.getComputedStyle = savedGetComputedStyle;
      globalThis.Terminal = savedTerminal;
      globalThis.FitAddon = savedFitAddon;
      if (termWrapper) termWrapper.unmount();
      if (wbWrapper) wbWrapper.unmount();
      if (drawerWrapper) drawerWrapper.unmount();
      if (listWrapper) listWrapper.unmount();
      globalThis.Pinia = savedGlobalPinia;
      window.Pinia = savedWindowPinia;
    }
  });

  it('restores AppDialog focus across queued/chained dialogs and unmounted openers in focusable containers', async () => {
    const savedGlobalVue = globalThis.Vue;
    const savedWindowVue = window.Vue;
    globalThis.Vue = Vue;
    window.Vue = Vue;
    let dialogWrapper = null;
    const hosts = [];
    const { alertDialog, confirmDialog, resolveDialog, useDialogState } = await import('../../web/utils/dialog.js');
    const { default: AppDialog } = await import('../../web/components/AppDialog.js');

    try {
      dialogWrapper = mount(AppDialog, {
        attachTo: document.body,
        global: { mocks: { $t: (k) => k } },
      });

      const makeHost = (html) => {
        const container = document.createElement('div');
        container.innerHTML = html;
        const root = container.firstElementChild;
        document.body.appendChild(root);
        hosts.push(root);
        return root;
      };

      // 1. Queued dialogs retain the original opener until the final dialog closes.
      const popover = makeHost('<section role="dialog"><button id="opener-q" type="button">Upgrade</button><button id="reset-q" type="button">Reset</button></section>');
      const openerQ = popover.querySelector('#opener-q');
      openerQ.focus();
      expect(document.activeElement).toBe(openerQ);
      const p1 = alertDialog('First notice');
      const p2 = alertDialog('Second notice');
      await flushPromises();
      expect(useDialogState().open).toBe(true);
      expect(useDialogState().message).toBe('First notice');
      resolveDialog(true);
      await p1;
      await flushPromises();
      expect(useDialogState().open).toBe(true);
      expect(useDialogState().message).toBe('Second notice');
      resolveDialog(true);
      await p2;
      await flushPromises();
      expect(useDialogState().open).toBe(false);
      expect(document.activeElement).toBe(openerQ);

      // 2. An immediately chained follow-up dialog after confirmDialog preserves the original opener.
      openerQ.focus();
      const chained = (async () => {
        if (await confirmDialog('Confirm batch?')) {
          await alertDialog('No upgrade requests were sent');
        }
      })();
      await flushPromises();
      expect(useDialogState().message).toBe('Confirm batch?');
      resolveDialog(true);
      await flushPromises();
      expect(useDialogState().open).toBe(true);
      expect(useDialogState().message).toBe('No upgrade requests were sent');
      resolveDialog(true);
      await chained;
      await flushPromises();
      expect(useDialogState().open).toBe(false);
      expect(document.activeElement).toBe(openerQ);

      // 3. Container fallback skips unfocusable/hidden descendants until focus moves to a viable one.
      const hiddenFirstDialog = makeHost(
        '<section role="dialog">'
        + '<button id="hidden-btn" type="button" hidden>Hidden</button>'
        + '<button id="opener-rm" type="button">Upgrade</button>'
        + '<button id="visible-fallback" type="button">Reset</button>'
        + '</section>'
      );
      const openerRm = hiddenFirstDialog.querySelector('#opener-rm');
      const visibleFallback = hiddenFirstDialog.querySelector('#visible-fallback');
      openerRm.focus();
      const p3 = alertDialog('Single notice');
      await flushPromises();
      openerRm.remove();
      resolveDialog(true);
      await p3;
      await flushPromises();
      expect(document.activeElement).toBe(visibleFallback);

      // 4. Empty hover preview with tabindex="-1" receives fallback focus after opener unmounts,
      //    both for a single dialog and for an immediately chained follow-up dialog.
      const emptyCard = makeHost('<div class="cosmos-hover-card" role="group" tabindex="-1"><button id="single-up" type="button">Upgrade Agent</button><div class="cosmos-hover-empty">No sessions</div></div>');
      const singleUp = emptyCard.querySelector('#single-up');
      singleUp.focus();
      const chainedEmpty = (async () => {
        if (await confirmDialog('Upgrade Agent?')) {
          await alertDialog('Agent completed the upgrade');
        }
      })();
      await flushPromises();
      singleUp.remove();
      resolveDialog(true);
      await flushPromises();
      expect(useDialogState().message).toBe('Agent completed the upgrade');
      resolveDialog(true);
      await chainedEmpty;
      await flushPromises();
      expect(document.activeElement).toBe(emptyCard);

      // 5. Logical fallbackFocus recovers when both opener and container unmount (e.g. Server disconnect),
      //    skipping hidden candidates to focus the first visible control.
      const logicalHost = makeHost(
        '<div>'
        + '<div class="cosmos-hover-card" role="group" tabindex="-1"><button id="disconnect-up" type="button">Upgrade Agent</button></div>'
        + '<button id="hidden-tag" type="button" hidden>Alpha</button>'
        + '<button id="constants-trigger" type="button">Cosmic Constants</button>'
        + '</div>'
      );
      const disconnectCard = logicalHost.querySelector('.cosmos-hover-card');
      const disconnectUp = logicalHost.querySelector('#disconnect-up');
      const hiddenTag = logicalHost.querySelector('#hidden-tag');
      const constantsTrigger = logicalHost.querySelector('#constants-trigger');
      disconnectUp.focus();
      const pDisconnect = confirmDialog('Upgrade Alpha?', {
        fallbackFocus: () => [hiddenTag, constantsTrigger],
      });
      await flushPromises();
      disconnectCard.remove();
      resolveDialog(false);
      await pDisconnect;
      await flushPromises();
      expect(document.activeElement).toBe(constantsTrigger);

      // 6. preferFallbackFocus redirects parked focus to the returning Agent tag, while respecting
      //    intentional user focus elsewhere when preferFallbackFocus is false.
      const parkedTag = makeHost('<button id="parked-tag" type="button">Earth</button>');
      const returningTag = makeHost('<button id="returning-tag" type="button">Alpha</button>');
      const otherBtn = makeHost('<button id="other-btn" type="button">Beta</button>');
      parkedTag.focus();
      const pReconnect = alertDialog('Alpha completed the upgrade', {
        fallbackFocus: () => [returningTag, constantsTrigger],
        preferFallbackFocus: true,
      });
      await flushPromises();
      resolveDialog(true);
      await pReconnect;
      await flushPromises();
      expect(document.activeElement).toBe(returningTag);

      otherBtn.focus();
      const pUserMoved = alertDialog('Alpha completed the upgrade', {
        fallbackFocus: () => [returningTag, constantsTrigger],
        preferFallbackFocus: false,
      });
      await flushPromises();
      resolveDialog(true);
      await pUserMoved;
      await flushPromises();
      expect(document.activeElement).toBe(otherBtn);
    } finally {
      while (useDialogState().open) {
        resolveDialog(false);
        await flushPromises();
      }
      dialogWrapper?.unmount();
      for (const el of hosts) el.remove();
      globalThis.Vue = savedGlobalVue;
      window.Vue = savedWindowVue;
    }
  });

  it('merges cross-Agent sessions & Projects with planetary micro-orbs, scope chips, offline/unassigned styling, theme shift animation, and Escape focus restore', async () => {
    vi.useFakeTimers();
    const savedGlobalVue = globalThis.Vue;
    const savedWindowVue = window.Vue;
    let wrapper = null;
    try {
      vi.stubGlobal('Vue', Vue);
      const store = Vue.reactive({
        ws: { readyState: 1 },
        connectionState: 'connected',
        sessionDiscoverySupported: false,
        currentView: 'yeaft',
        currentAgent: 'ag-earth',
        yeaftActiveSessionFilter: 'e-1',
        activeSessionRoute: { runtimeProvider: 'yeaft', agentId: 'ag-earth', sessionId: 'e-1' },
        yeaftHistorySearchState: { query: '', senderKey: 'user', loading: false, results: [], hasMore: false },
        workbenchExpanded: false,
        workbenchMaximized: false,
        yeaftTurnDeleteHistoryBySession: {},
        agents: [
          { id: 'ag-earth', name: 'Earth-Mac', online: true, capabilities: [] },
          { id: 'ag-saturn', name: 'Saturn-Cloud', online: true, capabilities: [] },
          { id: 'ag-mars', name: 'Mars-Offline', online: false, capabilities: [] },
          { id: 'ag-extra', name: 'Outer-Relay', online: true, capabilities: [] },
        ],
        sessionProjects: [
          {
            id: 'p-shared',
            name: 'SharedCore',
            parentId: null,
            sortOrder: 0,
            members: [
              { agentId: 'ag-earth', sessionId: 'e-1' },
              { agentId: 'ag-saturn', sessionId: 's-1' },
            ],
          },
        ],
        hasAgentCapability: () => false,
        getYeaftHistoryOutlineState: () => ({ results: [], loading: false, hasMore: false, error: null }),
      });

      vi.stubGlobal('Pinia', {
        defineStore: () => () => ({}),
        useChatStore: () => store,
        useSessionsStore: () => ({
          activeSessionId: 'e-1',
          sessionById: (sid, aid) => ({ id: sid, name: sid, agentId: aid, roster: [] }),
        }),
        useVpStore: () => ({}),
      });

      const earthAgent = {
        id: 'ag-earth',
        name: 'Earth-Mac',
        online: true,
        sessions: [
          { id: 'e-1', agentId: 'ag-earth', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-earth:e-1', title: 'Earth Core', status: 'done', updatedAt: 1000, updatedLabel: '10m', projectId: 'p-shared', projectName: 'SharedCore', projectPath: 'SharedCore' },
        ],
      };
      const saturnAgent = {
        id: 'ag-saturn',
        name: 'Saturn-Cloud',
        online: true,
        sessions: [
          { id: 's-1', agentId: 'ag-saturn', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-saturn:s-1', title: 'Saturn Urgent', status: 'waiting', updatedAt: 2000, updatedLabel: '1m', projectId: 'p-shared', projectName: 'SharedCore', projectPath: 'SharedCore' },
        ],
      };
      const marsAgent = {
        id: 'ag-mars',
        name: 'Mars-Offline',
        online: false,
        sessions: [
          { id: 'm-1', agentId: 'ag-mars', runtimeProvider: 'yeaft', catalogKey: 'yeaft:ag-mars:m-1', title: 'Mars Archive', status: 'done', unread: true, updatedAt: 500, updatedLabel: '2d', projectId: null },
        ],
      };
      const extraAgent = {
        id: 'ag-extra',
        name: 'Outer-Relay',
        online: true,
        sessions: [],
      };

      const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');
      const cosmosI18n = await import('../../web/i18n/cosmos.js');

      // 0. Ensure zhCN and en cosmos i18n keys remain 100% aligned
      expect(Object.keys(cosmosI18n.zhCN).sort()).toEqual(Object.keys(cosmosI18n.en).sort());

      wrapper = mount(CosmosConversationDrawer, {
        attachTo: document.body,
        props: {
          agent: earthAgent,
          planetId: 'earth',
          allAgents: [earthAgent, saturnAgent, marsAgent, extraAgent],
          agentToPlanet: { 'ag-earth': 'earth', 'ag-saturn': 'saturn', 'ag-mars': 'mars' },
        },
        global: {
          config: { globalProperties: { $t: (k) => k } },
          stubs: {
            MessageList: true,
            ChatInput: true,
            SessionSceneSelect: true,
            YeaftConversationOutline: true,
            WorkbenchPanel: true,
            NavigationIcon: true,
          },
        },
      });

      const historyBtn = wrapper.find('button[aria-label="cosmos.panel.history"]');
      await historyBtn.trigger('click');
      await flushPromises();

      // 1. Multi-Agent Project folder shows stacked mini planet orbs (Saturn waiting ordered before Earth done)
      const folder = wrapper.find('.cosmos-history-folder');
      expect(folder.find('.cosmos-history-folder-name').text()).toBe('SharedCore');
      expect(folder.find('.cosmos-history-folder-count').text()).toBe('2');
      const folderOrbs = folder.findAll('.cosmos-folder-orb');
      expect(folderOrbs).toHaveLength(2);
      expect(folderOrbs.map((el) => el.attributes('data-planet-orb'))).toEqual(['saturn', 'earth']);

      // 2. Rows carry planetary micro-orbs, integrated status badges, offline styling, and cross-Agent labels
      const rows = wrapper.findAll('.cosmos-history-row');
      expect(rows.map((r) => r.find('.cosmos-history-row-title').text())).toEqual([
        'Saturn Urgent',
        'Earth Core',
        'Mars Archive',
      ]);
      expect(rows[0].attributes('data-planet-orb')).toBe('saturn');
      expect(rows[0].find('.cosmos-mini-planet-badge.waiting').exists()).toBe(true);
      expect(rows[0].find('.cosmos-history-row-agent').text()).toBe('Saturn-Cloud');

      // Active current-Agent row hides redundant Agent name and carries aria-current="true"
      expect(rows[1].attributes('data-planet-orb')).toBe('earth');
      expect(rows[1].attributes('aria-current')).toBe('true');
      expect(rows[1].find('.cosmos-history-row-agent').exists()).toBe(false);
      expect(rows[1].find('.cosmos-mini-planet-badge').exists()).toBe(false);

      // Offline Agent row renders desaturated mini planet with unread corner badge
      expect(rows[2].attributes('data-planet-orb')).toBe('mars');
      expect(rows[2].find('.cosmos-mini-planet.is-offline').exists()).toBe(true);
      expect(rows[2].find('.cosmos-mini-planet-badge.unread').exists()).toBe(true);

      // 3. Unassigned 9th+ Agent falls back cleanly to data-planet-orb="unassigned" and offers empty reset CTA
      const extraPill = wrapper.find('.cosmos-history-scope-pill[data-planet-orb="unassigned"]');
      expect(extraPill.exists()).toBe(true);
      await extraPill.trigger('click');
      await flushPromises();
      expect(wrapper.findAll('.cosmos-history-row')).toHaveLength(0);
      const resetBtn = wrapper.find('.cosmos-history-reset-btn');
      expect(resetBtn.exists()).toBe(true);
      await resetBtn.trigger('click');
      await flushPromises();
      expect(wrapper.findAll('.cosmos-history-row')).toHaveLength(3);

      // 4. Escape clears search first, then closes history drawer and restores focus to ☰ button
      const searchInput = wrapper.find('.cosmos-history-search-input');
      await searchInput.setValue('Saturn');
      await searchInput.trigger('keydown.esc');
      await flushPromises();
      expect(wrapper.find('.cosmos-history-drawer').exists()).toBe(true);
      expect(searchInput.element.value).toBe('');
      await searchInput.trigger('keydown.esc');
      await flushPromises();
      expect(wrapper.find('.cosmos-history-drawer').exists()).toBe(false);
      expect(document.activeElement).toBe(historyBtn.element);

      // 5. Clicking a cross-Agent session emits its target agentId and switching planetId triggers smooth shift class
      await historyBtn.trigger('click');
      await flushPromises();
      await wrapper.findAll('.cosmos-history-row')[0].trigger('click');
      await flushPromises();
      expect(wrapper.emitted('select-session')?.at(-1)?.[0]).toMatchObject({
        agentId: 'ag-saturn',
        session: expect.objectContaining({ id: 's-1' }),
      });

      await wrapper.setProps({ agent: saturnAgent, planetId: 'saturn' });
      vi.advanceTimersByTime(32);
      await flushPromises();
      expect(wrapper.find('.cosmos-drawer').attributes('data-planet-theme')).toBe('saturn');
      expect(wrapper.find('.cosmos-drawer').classes()).toContain('is-planet-shifting');
      vi.advanceTimersByTime(420);
      await flushPromises();
      expect(wrapper.find('.cosmos-drawer').classes()).not.toContain('is-planet-shifting');
    } finally {
      wrapper?.unmount();
      vi.useRealTimers();
      globalThis.Vue = savedGlobalVue;
      window.Vue = savedWindowVue;
    }
  });
});
