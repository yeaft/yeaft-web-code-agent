// The outline contains replies as well as questions. Its totalCount is NOT a turn count.
// Never merge on prompt text, time, VP execution or array index.
export function buildTurnRail(blocks, results = []) {
  const local = new Map();
  const entries = [];
  for (const block of blocks) {
    for (const item of block.items || []) {
      if (item.type !== 'user') continue;
      const message = item.message;
      const ids = [message.dbMessageId, message.persistedMessageId, message.messageId, message.id, message.clientMessageId].filter(Boolean);
      const entry = {
        key: String(ids[0] || item.id), rowId: item.id,
        seq: message.seq, snippet: excerpt(message.content),
      };
      for (const id of ids) local.set(id, entry);
      entries.push(entry);
    }
  }
  const indexed = new Map();
  for (const result of results) {
    if (result.role !== 'user' || !result.messageId) continue;
    const match = local.get(result.messageId) || local.get(result.clientMessageId);
    if (match) {
      if (!Number.isFinite(match.seq)) match.seq = result.seq;
    } else if (result.entryId && Number.isFinite(result.indexGeneration) && Number.isFinite(result.entryStartSeq)
      && Number.isFinite(result.seq)) {
      indexed.set(result.messageId, { key: result.messageId, seq: result.seq, snippet: excerpt(result.snippet), result });
    }
  }
  if (!indexed.size) return entries;
  // Preserve the transcript's own order for concurrent roots, inserting missing
  // historical questions at their sequence boundary, before optimistic sends.
  const older = [...indexed.values()].sort((a, b) => a.seq - b.seq);
  const merged = [];
  let cursor = 0;
  for (const entry of entries) {
    while (cursor < older.length && (!Number.isFinite(entry.seq) || older[cursor].seq < entry.seq)) merged.push(older[cursor++]);
    merged.push(entry);
  }
  return merged.concat(older.slice(cursor));
}

function excerpt(value) {
  return typeof value === 'string' ? value.slice(0, 360).replace(/\s+/g, ' ').trim().slice(0, 180) : '';
}

// Only the virtual transcript's mounted rows participate in layout reads.
export function turnViewport(rows, top, height, bottom, pinned) {
  const mounted = rows.map(row => row.dataset.msgId);
  if (pinned && mounted.includes(pinned)) return { mounted, active: pinned };
  let active = mounted[0];
  const cursor = top + Math.min(42, height * 0.14);
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.top <= cursor || (bottom && rect.top < top + height)) active = row.dataset.msgId;
  }
  return { mounted, active };
}

export function railWindow(count, pitch, height, scrollTop) {
  const length = count * pitch;
  const max = Math.max(0, length - height);
  const offset = Math.min(max, Math.max(0, scrollTop));
  const thumb = max ? Math.min(height, Math.max(22, height * height / length)) : 0;
  return {
    length, max, offset, thumb, travel: height - thumb,
    thumbTop: max ? offset / max * (height - thumb) : 0,
    start: Math.max(0, Math.floor(offset / pitch) - 1),
    end: Math.min(count, Math.ceil((offset + height) / pitch) + 1),
  };
}
