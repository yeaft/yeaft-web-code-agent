/**
 * Session 历史复制/合并的纯变换。持久 ID 只在所属 stream 内有意义；
 * origin 跨 fork/merge 保留，绝不把相同提问文本当作共同历史。
 */
import { isVisibleConversationRow } from './internal-control.js';

/** Create a history-boundary error with a stable machine-readable code. */
export function historyError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Visible durable input, including a typed peer request, anchors a history turn. */
export function isDurableRequest(row) {
  return row?.role === 'user' && isVisibleConversationRow(row);
}

export function isHumanRequest(row) {
  return isDurableRequest(row) && row.userAuthored !== false;
}

/** Preserve fork lineage, or establish an origin in the source stream's lifetime. */
export function messageOrigin(row, sessionId, streamId) {
  const origin = row?.origin;
  if (origin && typeof origin.streamId === 'string' && origin.streamId
      && typeof origin.messageId === 'string' && origin.messageId) return { ...origin };
  return { sessionId, streamId, messageId: row.id, ...(row.turnId ? { turnId: row.turnId } : {}) };
}

/**
 * Cross-Session rows are historical projections, never native continuations.
 * Signatures/encrypted reasoning are bound to the original owner and exact
 * tool IDs. Keep the source transcript (linked by origin) as provenance, not
 * an opaque payload in the new Session. Reconstruct only canonical text/tools.
 * This deliberately does not relax replayProviderState's owner/digest fences.
 */
export function historicalReplayRow(row) {
  const { providerState, thinkingBlocks, ...history } = row;
  return history;
}

function originKey(origin) {
  return JSON.stringify([origin.streamId, origin.messageId, origin.rowOccurrence ?? null, origin.copyOccurrence ?? null]);
}

/** 在完整源上分配稳定 lineage，再应用复制边界；保留旧 occurrence 命名空间。 */
export function sessionCopyOrigins(rows, sourceSessionId, streamId) {
  const origins = rows.map(row => messageOrigin(row, sourceSessionId, streamId));
  const reserved = new Set(origins.map(originKey));
  const used = new Set();
  return origins.map(origin => {
    if (!used.has(originKey(origin))) { used.add(originKey(origin)); return origin; }
    let occurrence = 2;
    let candidate;
    do {
      candidate = { ...origin, copyOccurrence: [...(origin.copyOccurrence || []), occurrence++] };
    } while (reserved.has(originKey(candidate)) || used.has(originKey(candidate)));
    used.add(originKey(candidate));
    return candidate;
  });
}

// Client/root identities are local to the row's source stream, including after
// a merge. Persisted row references retain their existing ambiguity rules.
function scopedIdentity(row, id, streamId) {
  return JSON.stringify([row.origin?.streamId || streamId, id]);
}

function explicitIdentities(rows, streamId) {
  const clients = new Map();
  const roots = new Map();
  const add = (map, row, id, index) => {
    const key = scopedIdentity(row, id, streamId);
    map.set(key, [...(map.get(key) || []), index]);
  };
  rows.forEach((row, index) => {
    if (!isDurableRequest(row) || !row.userTurnId) return;
    if (row.clientMessageId) add(clients, row, row.clientMessageId, index);
    if (row.relation !== 'supplement') add(roots, row, row.userTurnId, index);
  });
  return { clients, roots };
}

/**
 * 按源记录位置分配复制身份，不能用 Map<旧 ID, 新 ID> 覆盖冲突记录。
 * 无法唯一识别目标的引用从可执行引用字段移到诊断元数据；保留
 * 原引用及所有目标候选，不阻断复制，也不猜测折叠/因果关系。源行不变。
 * idMap 只提供唯一旧 ID 的兼容查询，绝不返回任意一个冲突候选。
 */
export function materializeSessionCopy(rows, { sourceSessionId, streamId, targetSessionId, firstSeq, sourceRows = rows, origins = sessionCopyOrigins(sourceRows, sourceSessionId, streamId) }) {
  const ids = rows.map((_, index) => `m${String(firstSeq + index).padStart(4, '0')}`);
  const occurrences = new Map();
  sourceRows.forEach((row, index) => {
    const positions = occurrences.get(row.id) || [];
    positions.push(index);
    occurrences.set(row.id, positions);
  });
  const idMap = new Map([...occurrences].filter(([, positions]) => positions.length === 1 && positions[0] < rows.length)
    .map(([id, positions]) => [id, ids[positions[0]]]));
  const identities = explicitIdentities(sourceRows, streamId);
  const copies = rows.map((row, index) => {
    const copy = { ...historicalReplayRow(row), id: ids[index], seq: firstSeq + index,
      sessionId: targetSessionId, origin: origins[index] };
    // Existing diagnostics also belong to the copied namespace on nested forks.
    const unresolved = (row.unresolvedMessageReferences || []).map(reference => ({ ...reference,
      candidateMessageIds: (reference.candidateMessageIds || []).flatMap(id =>
        occurrences.has(id) ? occurrences.get(id).map(candidate => ids[candidate]).filter(Boolean) : [id]),
    }));
    const remap = (id, field, referenceIndex) => {
      const positions = occurrences.get(id);
      if (!positions) return id; // External/client identities are not persisted row IDs.
      // Duplicate bare IDs contain no record-level target identity. Role,
      // proximity and a matching VP turn cannot prove the intended record
      // (and may select this very row). Never infer a live reference from them.
      if (positions.length === 1) return ids[positions[0]] || id;
      unresolved.push({ field, ...(referenceIndex === undefined ? {} : { index: referenceIndex }),
        messageId: id, candidateMessageIds: positions.map(position => ids[position]).filter(Boolean),
        candidateOrigins: positions.map(position => origins[position]) });
      return undefined;
    };
    const remapIdentity = (id, field, map) => {
      const positions = map.get(scopedIdentity(row, id, streamId));
      if (!positions) return id;
      if (positions.length === 1) return ids[positions[0]] || id;
      unresolved.push({ field, messageId: id,
        candidateMessageIds: positions.map(position => ids[position]).filter(Boolean),
        candidateOrigins: positions.map(position => origins[position]) });
      return undefined;
    };
    for (const [field, map] of [['userTurnId', identities.roots], ['clientMessageId', identities.clients]]) {
      if (!row.userTurnId || !row[field]) continue;
      const value = remapIdentity(row[field], field, map);
      if (value === undefined) delete copy[field];
      else copy[field] = value;
    }
    if (row.causalRootId) {
      const value = occurrences.has(row.causalRootId) ? remap(row.causalRootId, 'causalRootId')
        : remapIdentity(row.causalRootId, 'causalRootId', identities.clients);
      if (value === undefined) delete copy.causalRootId;
      else copy.causalRootId = value;
    }
    for (const field of ['id', 'messageId']) {
      if (!row.quote?.[field]) continue;
      copy.quote = { ...copy.quote };
      const value = remap(row.quote[field], `quote.${field}`);
      if (value === undefined) delete copy.quote[field];
      else copy.quote[field] = value;
    }
    for (const field of ['foldedMessageIds', 'sourceMessageIds']) {
      if (Array.isArray(row[field])) copy[field] = row[field]
        .map((id, referenceIndex) => remap(id, field, referenceIndex)).filter(id => id !== undefined);
    }
    if (unresolved.length) copy.unresolvedMessageReferences = unresolved;
    return copy;
  });
  return { rows: copies, idMap };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sentAt(row) {
  return row.time ?? row.timestamp ?? row.ts ?? '';
}

function toolScope(row, callId) {
  return JSON.stringify([row.turnId || '', row.speakerVpId || row.vpId || '', row.threadId || 'main', callId]);
}

function ambiguous(message) {
  throw historyError('ambiguous_merge_history', message);
}

// 原始 transcript 不被 sanitize（sanitize 会丢数据）。返回每个结果对应的
// assistant 调用位置，允许不同 VP/turn 重用同一个 provider tool-call ID。
function toolLinks(rows) {
  const calls = new Map();
  const results = new Map();
  const paired = new Set();
  for (const [index, row] of rows.entries()) {
    for (const [callIndex, call] of (row.toolCalls || []).entries()) {
      const key = toolScope(row, call.id);
      if (!call.id || calls.has(key)) ambiguous('Duplicate tool call identity within a request');
      calls.set(key, { index, callIndex });
    }
    if (row.role !== 'tool') continue;
    const key = toolScope(row, row.toolCallId);
    let call = calls.get(key);
    // Some legacy tool rows lack speaker/turn metadata. Only accept an
    // unambiguous preceding call, never a globally colliding bare tool id.
    if (!call) {
      const candidates = [...calls.values()].filter(candidate => {
        const owner = rows[candidate.index];
        return owner.toolCalls[candidate.callIndex].id === row.toolCallId
          && (!row.turnId || owner.turnId === row.turnId)
          && (!(row.speakerVpId || row.vpId) || (owner.speakerVpId || owner.vpId) === (row.speakerVpId || row.vpId))
          && (!row.threadId || (owner.threadId || 'main') === row.threadId);
      });
      if (candidates.length === 1) [call] = candidates;
    }
    if (!call || paired.has(call)) ambiguous('Unpaired or ambiguous tool result within a request');
    results.set(index, call);
    paired.add(call);
  }
  if ([...calls.values()].some(call => !paired.has(call))) ambiguous('Incomplete tool history within a request');
  return { calls, results };
}

function requestTurns(input) {
  const { rows, sessionId, streamId } = input;
  if (new Set(rows.map(row => row.id)).size !== rows.length) ambiguous('Duplicate persisted identity within one Session');
  const turns = [];
  const byRow = new Map();
  const byClient = new Map();
  const byRoot = new Map();
  const clientRows = new Map();
  for (const [index, row] of rows.entries()) {
    if (!isDurableRequest(row)) continue;
    const candidates = row.clientMessageId ? (byClient.get(row.clientMessageId) || []) : [];
    // Historical multi-VP prompt variants share a client identity and source
    // stream. Distinct origins in a merged Session must remain distinct even
    // if two clients happened to reuse the same clientMessageId.
    const sameStream = candidate => !candidate.user.origin || !row.origin
      || candidate.user.origin.streamId === row.origin.streamId;
    const clientKey = row.clientMessageId && scopedIdentity(row, row.clientMessageId, streamId);
    if (row.userTurnId ? (clientRows.get(clientKey) || []).some(candidate => sentAt(candidate) !== sentAt(row))
      : candidates.some(candidate => sameStream(candidate) && sentAt(candidate.user) !== sentAt(row))) {
      ambiguous('Reused clientMessageId within one Session');
    }
    if (clientKey) clientRows.set(clientKey, [...(clientRows.get(clientKey) || []), row]);
    const rootKey = row.userTurnId && scopedIdentity(row, row.userTurnId, streamId);
    let turn = rootKey ? byRoot.get(rootKey)
      : candidates.find(candidate => sameStream(candidate) && sentAt(candidate.user) === sentAt(row));
    if (!turn) {
      turn = { user: row, rows: [], origins: new Set(), explicitOrigins: false, index, input };
      turns.push(turn);
    }
    if (row.clientMessageId && !candidates.includes(turn)) byClient.set(row.clientMessageId, [...candidates, turn]);
    if (rootKey) byRoot.set(rootKey, turn);
    byRow.set(row.id, turn);
    turn.origins.add(originKey(messageOrigin(row, sessionId, streamId)));
    turn.explicitOrigins ||= !!row.origin;
  }
  if (!turns.length) {
    if (rows.length) ambiguous('History without a durable request cannot be merged');
    return [];
  }
  const records = new Map(rows.map(row => [row.id, row]));
  function causalTurn(row, seen = new Set()) {
    if (!row?.causalRootId || seen.has(row.id)) return null;
    seen.add(row.id);
    const direct = byRow.get(row.causalRootId);
    if (direct) return direct;
    const candidates = byClient.get(row.causalRootId) || [];
    if (candidates.length > 1) ambiguous('Ambiguous client causal reference');
    return candidates[0] || causalTurn(records.get(row.causalRootId), seen);
  }
  const explicitTurn = row => row.userTurnId && byRoot.get(scopedIdentity(row, row.userTurnId, streamId));
  const byVpTurn = new Map();
  const vpTurnKey = row => row.turnId ? JSON.stringify([row.speakerVpId || row.vpId || '', row.turnId]) : null;
  // Learn explicit causal ownership before assigning interleaved legacy tails.
  for (const row of rows) {
    const turn = explicitTurn(row) || causalTurn(row);
    const key = vpTurnKey(row);
    if (!turn || !key) continue;
    if (byVpTurn.has(key) && byVpTurn.get(key) !== turn) ambiguous('A VP turn belongs to multiple requests');
    byVpTurn.set(key, turn);
  }
  let current = null;
  for (const row of rows) {
    if (isDurableRequest(row)) current = byRow.get(row.id);
    const key = vpTurnKey(row);
    const turn = byRow.get(row.id) || explicitTurn(row) || causalTurn(row) || byVpTurn.get(key) || current;
    if (!turn) {
      if (isVisibleConversationRow(row) && row.role !== 'system') ambiguous('History begins inside a request');
      turns[0].rows.push(row);
      byRow.set(row.id, turns[0]);
      continue;
    }
    if (key) {
      if (byVpTurn.has(key) && byVpTurn.get(key) !== turn) ambiguous('Ambiguous interleaved VP history');
      byVpTurn.set(key, turn);
    }
    turn.rows.push(row);
    byRow.set(row.id, turn);
  }
  for (const turn of turns) {
    turn.links = toolLinks(turn.rows);
    turn.vpTurns = new Set(turn.rows.filter(row => row.role === 'assistant' && row.turnId)
      .map(row => JSON.stringify([row.speakerVpId || row.vpId || '', row.origin?.turnId || row.turnId])));
    // Legacy forks preserved these identities, even though persisted row IDs
    // were remapped. Require sent-time evidence too; no text-only matching.
    turn.legacyKey = turn.user.clientMessageId && sentAt(turn.user)
      ? stableJson(['client', turn.user.clientMessageId, sentAt(turn.user)])
      : (turn.vpTurns.size && sentAt(turn.user)
        ? stableJson(['turns', [...turn.vpTurns].sort(), sentAt(turn.user)]) : null);
  }
  return turns;
}

function commonRequest(left, right) {
  if ([...left.origins].some(key => right.origins.has(key))) return true;
  if (left.user.clientMessageId && right.user.clientMessageId
      && left.user.clientMessageId !== right.user.clientMessageId) return false;
  // Explicit, different origins prove these are distinct user requests.
  if (left.explicitOrigins && right.explicitOrigins) return false;
  if (left.legacyKey && left.legacyKey === right.legacyKey) return true;
  // A fork made at an assistant boundary may contain only one VP's answer.
  // Recognize overlap, then reject unequal request bodies below instead of
  // treating that partial shared request as two independent user requests.
  return !!sentAt(left.user) && sentAt(left.user) === sentAt(right.user)
    && [...left.vpTurns].some(key => right.vpTurns.has(key));
}

function equivalentRows(left, right, aliases) {
  if (left.rows.length !== right.rows.length) return false;
  function normalized(turn) {
    const rowRefs = new Map();
    for (const candidate of turn.input.turns) {
      const canonical = aliases.get(candidate) || candidate;
      const requestKey = originKey(messageOrigin(canonical.user, canonical.input.sessionId, canonical.input.streamId));
      candidate.rows.forEach((row, index) => rowRefs.set(row.id, `${requestKey}:${index}`));
    }
    const clientRefs = new Map();
    for (const candidate of turn.input.turns) {
      if (!candidate.user.clientMessageId) continue;
      const clientId = candidate.user.clientMessageId;
      const canonical = rowRefs.get(candidate.user.id);
      clientRefs.set(clientId, clientRefs.has(clientId) && clientRefs.get(clientId) !== canonical ? null : canonical);
    }
    const explicit = explicitIdentities(turn.input.rows, turn.input.streamId);
    const identityRef = (row, value, map) => {
      const positions = map.get(scopedIdentity(row, value, turn.input.streamId));
      return positions?.length === 1 ? rowRefs.get(turn.input.rows[positions[0]].id) : null;
    };
    const remap = value => rowRefs.get(value) || value;
    const callRefs = new Map([...turn.links.calls].map(([key, call]) => [key, `call:${call.index}:${call.callIndex}`]));
    return turn.rows.map((row, index) => {
      const copy = historicalReplayRow(row);
      for (const key of ['id', 'seq', 'sessionId', 'origin', 'cold']) delete copy[key];
      if (row.turnId) copy.turnId = row.origin?.turnId || row.turnId;
      if (row.userTurnId) {
        copy.userTurnId = identityRef(row, row.userTurnId, explicit.roots) || row.userTurnId;
        if (row.clientMessageId) copy.clientMessageId = identityRef(row, row.clientMessageId, explicit.clients) || row.clientMessageId;
      }
      if (row.causalRootId) copy.causalRootId = rowRefs.get(row.causalRootId)
        || identityRef(row, row.causalRootId, explicit.clients) || clientRefs.get(row.causalRootId) || row.causalRootId;
      for (const key of ['foldedMessageIds', 'sourceMessageIds']) {
        if (Array.isArray(row[key])) copy[key] = row[key].map(remap);
      }
      if (row.quote?.id || row.quote?.messageId) copy.quote = {
        ...row.quote,
        ...(row.quote.id ? { id: remap(row.quote.id) } : {}),
        ...(row.quote.messageId ? { messageId: remap(row.quote.messageId) } : {}),
      };
      if (row.unresolvedMessageReferences) copy.unresolvedMessageReferences = row.unresolvedMessageReferences
        .map(reference => {
          if (reference.candidateOrigins) {
            const { candidateMessageIds, ...identity } = reference;
            return identity; // Scope-independent evidence includes excluded suffix candidates.
          }
          return { ...reference, candidateMessageIds: reference.candidateMessageIds.map(remap) };
        });
      if (Array.isArray(row.attachments)) copy.attachments = row.attachments.map(att => {
        const { path, ...metadata } = att;
        return metadata;
      });
      if (row.toolCalls) copy.toolCalls = row.toolCalls.map(call => ({ ...call, id: callRefs.get(toolScope(row, call.id)) }));
      const call = turn.links.results.get(index);
      if (call) copy.toolCallId = `call:${call.index}:${call.callIndex}`;
      if (copy.presentationCallId && callRefs.has(toolScope(row, copy.presentationCallId))) {
        copy.presentationCallId = callRefs.get(toolScope(row, copy.presentationCallId));
      }
      return copy;
    });
  }
  return stableJson(normalized(left)) === stableJson(normalized(right));
}

/**
 * 规划两份 idle Session transcript 的完整请求合并；不写磁盘。
 * @param {Array<{sessionId:string, streamId:string, rows:object[]}>} inputs
 * @returns {{turns:object[], aliases:Map<object,object>, sharedTurnCount:number}}
 */
export function planSessionMerge(inputs) {
  for (const input of inputs) input.turns = requestTurns(input);
  const [left, right] = inputs.map(input => input.turns);
  const aliases = new Map();
  for (const other of right) {
    const matches = left.filter(turn => commonRequest(turn, other));
    if (matches.length > 1) ambiguous('Shared request identity is not unique');
    if (matches.length) {
      if ([...aliases.values()].includes(matches[0])) ambiguous('Shared request occurs more than once');
      aliases.set(other, matches[0]);
    }
  }
  for (const [other, source] of aliases) {
    if (!equivalentRows(source, other, aliases)) ambiguous('Shared human request has divergent or partial branch history');
  }
  // Only an aligned shared prefix precedes the chronological merge. A shared
  // request can also occur in the middle after earlier merges (AB + BC); moving
  // every shared request to the front would incorrectly produce B, A, C.
  let prefixLength = 0;
  while (prefixLength < left.length && aliases.get(right[prefixLength]) === left[prefixLength]) prefixLength++;
  const common = left.slice(0, prefixLength);
  const tails = [...left.slice(prefixLength), ...right.slice(prefixLength).filter(turn => !aliases.has(turn))];
  const timestamp = turn => {
    const value = sentAt(turn.user);
    const parsed = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  // Stable tie break: source argument order, then original request order.
  tails.sort((a, b) => timestamp(a) - timestamp(b)
    || inputs.indexOf(a.input) - inputs.indexOf(b.input) || a.index - b.index);
  return { turns: [...common, ...tails], aliases, sharedTurnCount: aliases.size };
}

/**
 * 为计划分配新 persisted IDs 并重写内部引用；每个源有独立命名空间。
 * 附件由调用者按实际源所有权复制；provider 私有状态转为 canonical 历史。
 * @param {object} plan planSessionMerge 的返回值
 * @param {string} targetSessionId 新 Session
 * @param {number} firstSeq 已保留的起始序号
 * @returns {{rows:object[], idMaps:Map<string,Map<string,string>>}}
 */
export function materializeSessionMerge(plan, targetSessionId, firstSeq) {
  const idMaps = new Map();
  const mapping = input => {
    if (!idMaps.has(input.sessionId)) idMaps.set(input.sessionId, new Map());
    return idMaps.get(input.sessionId);
  };
  let seq = firstSeq;
  for (const turn of plan.turns) {
    for (const row of turn.rows) mapping(turn.input).set(row.id, `m${String(seq++).padStart(4, '0')}`);
  }
  for (const [other, source] of plan.aliases) {
    other.rows.forEach((row, index) => mapping(other.input).set(row.id, mapping(source.input).get(source.rows[index].id)));
  }
  const clientMaps = new Map();
  for (const input of new Set([...plan.turns, ...plan.aliases.keys()].map(turn => turn.input))) {
    const clients = new Map();
    for (const turn of input.turns) {
      if (!turn.user.clientMessageId) continue;
      const clientId = turn.user.clientMessageId;
      const targetId = mapping(input).get(turn.user.id);
      clients.set(clientId, clients.has(clientId) && clients.get(clientId) !== targetId ? null : targetId);
    }
    clientMaps.set(input, clients);
  }
  const identities = new Map([...clientMaps.keys()].map(input => [input, explicitIdentities(input.rows, input.streamId)]));
  const rows = [];
  for (const turn of plan.turns) {
    const ids = mapping(turn.input);
    const vpTurns = new Map();
    const identityRef = (row, value, map) => {
      const positions = map.get(scopedIdentity(row, value, turn.input.streamId));
      if (positions?.length > 1) ambiguous('Ambiguous explicit client/root identity');
      return positions?.length === 1 ? ids.get(turn.input.rows[positions[0]].id) : null;
    };
    const explicit = identities.get(turn.input);
    const remap = id => ids.get(id) || id;
    const callId = call => `merge_${ids.get(turn.rows[call.index].id)}_${call.callIndex}`;
    const calls = new Map([...turn.links.calls].map(([key, call]) => [key, callId(call)]));
    for (const [index, row] of turn.rows.entries()) {
      const copy = { ...historicalReplayRow(row), id: ids.get(row.id), sessionId: targetSessionId,
        origin: messageOrigin(row, turn.input.sessionId, turn.input.streamId) };
      delete copy.seq;
      if (row.turnId) {
        const key = JSON.stringify([row.speakerVpId || row.vpId || '', row.turnId]);
        if (!vpTurns.has(key)) vpTurns.set(key, `merge_${copy.id}_turn`);
        copy.turnId = vpTurns.get(key);
      }
      if (row.userTurnId) {
        copy.userTurnId = identityRef(row, row.userTurnId, explicit.roots) || row.userTurnId;
        if (row.clientMessageId) copy.clientMessageId = identityRef(row, row.clientMessageId, explicit.clients) || row.clientMessageId;
      }
      if (row.causalRootId) copy.causalRootId = ids.get(row.causalRootId)
        || identityRef(row, row.causalRootId, explicit.clients)
        || clientMaps.get(turn.input)?.get(row.causalRootId) || row.causalRootId;
      for (const key of ['foldedMessageIds', 'sourceMessageIds']) {
        if (Array.isArray(row[key])) copy[key] = row[key].map(remap);
      }
      if (row.quote?.id || row.quote?.messageId) copy.quote = {
        ...row.quote,
        ...(row.quote.id ? { id: remap(row.quote.id) } : {}),
        ...(row.quote.messageId ? { messageId: remap(row.quote.messageId) } : {}),
      };
      if (row.unresolvedMessageReferences) copy.unresolvedMessageReferences = row.unresolvedMessageReferences
        .map(reference => ({ ...reference, candidateMessageIds: reference.candidateMessageIds.map(remap) }));
      if (row.toolCalls) copy.toolCalls = row.toolCalls.map(call => ({ ...call, id: calls.get(toolScope(row, call.id)) }));
      if (turn.links.results.has(index)) copy.toolCallId = callId(turn.links.results.get(index));
      if (calls.has(toolScope(row, row.presentationCallId))) copy.presentationCallId = calls.get(toolScope(row, row.presentationCallId));
      rows.push(copy);
    }
  }
  return { rows, idMaps };
}
