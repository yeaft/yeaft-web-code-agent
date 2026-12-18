import { projectCosmicWeb } from './web-graph.js';

/** Resolve immutable issue snapshots against the rendered graph, never against a domain hub. */
export function resolveWebEvidence(graph, events) {
  const byCluster = new Map();
  if (!graph?.isAmbient) {
    for (const [index, node] of (graph?.nodes || []).entries()) {
      if (node.kind === 'cluster' && node.clusterId) byCluster.set(node.clusterId, index);
    }
  }
  const entries = [];
  const nodeIds = new Set();
  const indices = [];
  const seen = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    if (typeof event?.id !== 'string' || !event.id || seen.has(event.id)) continue;
    seen.add(event.id);
    const index = byCluster.get(event.id);
    const node = graph?.nodes?.[index];
    entries.push({ ...event, onMap: Boolean(node) });
    if (node) {
      nodeIds.add(node.id);
      indices.push(index);
    }
    if (entries.length === 5) break; // Issue contract: at most five unique citations.
  }
  // Temporary undirected display links, not graph edges (no pulses, mutation or inferred causality).
  const links = indices.flatMap((a, i) => indices.slice(i + 1).map((b) => [a, b]));
  return { entries, nodeIds, indices, links };
}

/** Fit cited stars to the part of the viewport not covered by the explanation panel. */
export function fitWebEvidenceFrame(graph, indices, w, h, compact) {
  if (!indices.length || w <= 0 || h <= 0) return null;
  const nodes = indices.map((index) => graph.nodes[index]);
  const points = projectCosmicWeb({ nodes }, w, h, null, { rotationMix: 1 });
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  // The reserved space matches web-evidence.css; labels can reflow independently of stars.
  const rightEdge = compact ? w : w - Math.min(360, w * 0.37) - 24;
  const bottomEdge = compact ? h - Math.min(360, h * 0.48) - 12 : h;
  const left = compact ? 48 : 76;
  const right = Math.max(left + 1, rightEdge - 30);
  const top = Math.min(88, bottomEdge * 0.38);
  const bottom = Math.max(top + 1, bottomEdge - 46);
  const scale = Math.min(2.65, (right - left) / Math.max(1, maxX - minX),
    (bottom - top) / Math.max(1, maxY - minY));
  return {
    scale, rightEdge, bottomEdge,
    centerShiftX: (left + right - w - (minX + maxX - w) * scale) / 2,
    centerShiftY: (top + bottom - h - (minY + maxY - h) * scale) / 2,
  };
}
