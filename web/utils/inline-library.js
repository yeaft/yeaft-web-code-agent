import { isVoiceAction } from './inline-actions.js';

// The host persists this plain project state; the library owns only items and scenes.
export const MAX_LIBRARY_TEXT = 4000;
const MAX_REFS = 6;
export const MAX_LIBRARY_REFERENCE_BYTES = 8 * 1024;
const MAX_TOTAL_REFERENCE_BYTES = 32 * 1024;
const encoder = new TextEncoder();
export const libraryBytes = value => encoder.encode(value).length;
const trimmed = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit).toWellFormed() : '';
const names = value => Array.isArray(value)
  ? [...new Set(value.map(name => trimmed(name, 120)).filter(Boolean))].slice(0, 40) : [];
const folded = value => value.normalize('NFKC').toLowerCase();
const distinct = rows => [...new Set(rows)];
// Keep malformed nonempty bounds distinct from legacy/blank (unbounded) values.
function position(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : '';
}

export function libraryPath(value) {
  if (typeof value !== 'string' || !value || !value.isWellFormed() || libraryBytes(value) > 1024 || /[:\x00-\x1f\x7f]/.test(value)) return '';
  const path = value.replace(/\\/g, '/');
  return path.split('/').some(part => !part || part === '.' || part === '..') ? '' : path;
}

export function libraryMarkdownPath(value) {
  const path = libraryPath(value);
  return /\.(?:md|markdown|mdx)$/i.test(path) ? path : '';
}

export function libraryFact(value = {}) {
  value ||= {};
  const knowledge = value.knowledge === 'restricted' ? 'restricted' : value.knowledge === 'public' ? 'public' : '';
  return {
    text: trimmed(value.text, MAX_LIBRARY_TEXT),
    stage: trimmed(value.stage, 120),
    timeline: trimmed(value.timeline, 120),
    storyTime: value.storyTime ?? null,
    revealAt: value.revealAt ?? null,
    knowledge,
    knownTo: names(value.knownTo),
    viewpoints: names(value.viewpoints),
    // An approved excerpt is invalidated when its exact source section changes.
    excerpt: typeof value.excerpt === 'string' && value.excerpt.length <= MAX_LIBRARY_TEXT ? value.excerpt : '',
  };
}

const dialogueAction = /^(?:dialogue(?:tone|[-_]rewrite)?|subtext|rewrite[-_]dialogue|character[-_]voice|voice[-_]match|character[-_]dialogue|人物(?:对白|对话|口吻)|对白(?:改写)?|对话(?:改写)?|改写(?:对白|对话)|贴合人物(?:口吻|语气))$/i;
const viewpointAction = /^(?:pov|viewpoint|(?:switch|change|rewrite)[-_](?:pov|viewpoint)|(?:pov|viewpoint)[-_](?:switch|rewrite)|(?:切换|转换|改写|统一|调整)?视角|视角(?:切换|转换|改写)|人物视角)$/i;
const targetAction = /^(?:inner|emotionBeat|movement|appearance|character(?:[-_](?:rewrite|polish|consistency))?|rewrite[-_]character|人物(?:改写|润色|一致性))$/i;
const wordingOnly = /^(?:rephrase|polish|concise|declutter|pace|proofread|synonyms?|换词|润色|精简)$/i;
const backgroundOnly = /^(?:scenery|logic|evidence|example|reference)$/i;
const textNames = item => names([item.label, ...names(item.aliases)]).map(folded);
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function characterMatches(items, text, exact = false) {
  const haystack = folded(text);
  if (!haystack) return [];
  if (exact) return items.filter(item => textNames(item).includes(haystack));
  const hits = items.flatMap(item => textNames(item).flatMap(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = cjk.test(name) ? escaped : `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`;
    return [...haystack.matchAll(new RegExp(pattern, 'gu'))].map(({ index }) => ({ item, start: index, end: index + name.length }));
  }));
  // A full name such as 李老师 wins over 老师 at that occurrence only. A
  // separate occurrence of 老师, or two cards with the same name, is ambiguous.
  const longest = [];
  let end = -1;
  let start = -1;
  for (const hit of hits.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (hit.end < end || (hit.end === end && hit.start !== start)) continue;
    longest.push(hit);
    ({ start, end } = hit);
  }
  return longest;
}

// Match the narration attached to THIS utterance, not a name inside it, a
// previous turn, or the nearest person mentioned. Never read a profile here.
export function dialogueSpeaker(items, { before = '', selectedText = '', after = '' }) {
  const left = folded(before.slice(-500));
  const right = folded(after.slice(0, 500).split(/[\r\n]/, 1)[0]);
  const text = folded(selectedText.slice(0, 2000));
  const nearby = () => distinct(characterMatches(items, `${left}\n${text}\n${right}`).map(hit => hit.item));
  const result = people => ({ detected: people.length === 1 ? people[0].id : '', candidates: people.length ? people : nearby() });
  if (selectedText.length > 2000 || /[\r\n]/u.test(text.trim())) return result([]);
  const context = left + text + right;
  const turns = [...context.matchAll(/“[^“”\r\n]*”|「[^「」\r\n]*」|『[^『』\r\n]*』|"[^"\r\n]*"/gu)]
    .filter(m => m.index < left.length + text.length && m.index + m[0].length > left.length);
  if (turns.length > 1) return result([]);
  const [turn] = turns;
  const prefix = turn ? context.slice(0, turn.index) : left.replace(/[“「『"]\s*$/u, '');
  const suffix = turn ? context.slice(turn.index + turn[0].length) : '';
  const lead = prefix.trimEnd().split(/[。！？!?;；\r\n“”「」『』"]/u).at(-1).trim();
  const tail = suffix.split(/[。！？.!?;；\r\n“”「」『』"]/u, 1)[0].replace(/^[\s,，]+/u, '');
  const people = [];
  // A line label must match in full. Speech verbs may have an intervening
  // listener (阿宁对老周说), but that listener is not the speaker.
  if (lead.endsWith(':')) people.push(...characterMatches(items, lead.slice(0, -1).trim(), true));
  const verb = /^(?:(?:轻声|低声|小声|笑着|冷冷地?|低声地|缓缓|忍不住|又|忙|轻轻地?)\s*)?(?:说道|问道|答道|喊道|回道|回答|开口|说|问|答|道|喊|says?|said|asks?|asked|replied|whispered)$/u;
  function attribute(clause, inverted = false) {
    const hits = characterMatches(items, clause);
    for (const { item, start, end } of hits) {
      const rest = clause.slice(end).trim();
      if (inverted && verb.test(clause.slice(0, start).trim()) && !rest) people.push(item);
      if (start) continue;
      // Require the whole intervening phrase to be a known listener plus a
      // speech verb. In “阿宁对面的老周说” 对面 is a location, not 对 + name.
      if (verb.test(rest) || hits.some(listener => listener.start > end
        && /^[对向跟朝]$/u.test(clause.slice(end, listener.start).trim())
        && verb.test(clause.slice(listener.end).trim()))) people.push(item);
    }
  }
  attribute(lead.replace(/[:,，]$/u, '').split(/[,，]/u).at(-1).trim());
  if (turn && !tail.includes(':')) attribute(tail.split(/[,，]/u, 1)[0].trim(), true);
  return result(distinct(people));
}

function speakerCues(items, text) {
  const labels = [...text.matchAll(/(?:^|\n)[\t ]*([^\n:：]{1,120})[:：]/gu)];
  const tagged = labels.flatMap(([, name]) => characterMatches(items, name.trim(), true));
  const normalized = folded(text);
  const hits = characterMatches(items, text);
  const attributed = hits.flatMap(({ item, start, end }) => {
    if (!/^\s*(?:(?:说|问|答|道|喊)(?:[：:，,]\s*[“「『"']|[。！？，,.!?]|$)|(?:says?|said|asks?|asked|replied)\b)/u.test(normalized.slice(end))) return [];
    // In “甲对乙说”, the name attached to the speech verb is the recipient.
    if (/[对向]\s*$/u.test(normalized.slice(0, start))) {
      return hits.filter(prior => prior.end <= start && /^\s*[对向]\s*$/u.test(normalized.slice(prior.end, start)))
        .map(prior => prior.item);
    }
    return [item];
  });
  return { people: distinct([...tagged, ...attributed]), hasDialogue: labels.length > 0 || /^[“「『"']/u.test(text) };
}

export function libraryFactVisible(fact, { stage, timeline, storyTime, progress, viewpoint, speaker, subject } = {}) {
  const sameScope = (limit, current) => !limit || (current && folded(limit) === folded(current));
  const reached = (limit, current) => {
    const bound = position(limit);
    const now = position(current);
    return bound === null || (typeof bound === 'number' && typeof now === 'number' && now >= bound);
  };
  if (!fact.text || !sameScope(fact.stage, stage) || !sameScope(fact.timeline, timeline)
    || !reached(fact.storyTime, storyTime) || !reached(fact.revealAt, progress)) return false;
  if (fact.viewpoints.length && (!viewpoint || !fact.viewpoints.includes(viewpoint))) return false;
  if (fact.knowledge === 'public') return true;
  // The perceiving viewpoint and the person speaking/thinking must know it independently.
  return fact.knowledge === 'restricted' && !!viewpoint && fact.knownTo.includes(viewpoint)
    && (!speaker || fact.knownTo.includes(speaker)) && (!subject || fact.knownTo.includes(subject));
}

/** Resolves only classified, author-approved facts. `readExcerpt` returns the current section or null. */
export async function resolveInlineLibrary({ items = [], scene = {}, request = {}, readExcerpt = async () => null, message }) {
  const action = request.action === '内心' ? 'inner' : trimmed(request.action, 120);
  const instruction = trimmed(request.instruction, 4096);
  const nonfictionPreset = /^(?:不编造事实、来源、引语或人物内心；|Do not fabricate facts, sources, quotes, or private thoughts;)/mu.test(instruction);
  const nonfiction = request.fiction === false || nonfictionPreset;
  const safe = nonfiction ? [message('nonfiction')] : [];
  if (request.textOnly) return { references: [], guidance: [...safe, message('manuscriptOnly'),
    ...(action === 'inner' ? [message('observableOnly')] : []), message('keepViewpoint')].join('\n') };
  if (wordingOnly.test(action) && (!request.refIds?.length || action === 'rephrase')) {
    return { references: [], guidance: [...safe, message('wordingOnly')].join('\n') };
  }
  const dialogue = dialogueAction.test(action);
  const changeViewpoint = viewpointAction.test(action);
  const inner = action.toLowerCase() === 'inner';
  const role = dialogue ? 'speaker' : changeViewpoint ? 'viewpoint' : targetAction.test(action) ? 'subject' : '';
  const chars = items.filter(item => item.kind === 'character');
  const selected = trimmed(request.selectedText, 6000);
  const nearby = `${trimmed(request.before, 1800)}\n${trimmed(request.after, 1800)}`;
  const find = id => id && chars.find(item => item.id === id);
  const byMention = text => distinct(characterMatches(chars, text).map(hit => hit.item));
  const selectedMatches = byMention(selected);
  const nearbyMatches = byMention(nearby);
  const { people: cues, hasDialogue } = speakerCues(chars, selected);
  const subjectLine = /^(?:对象|Subject)\s*[:：]\s*(.*)$/imu.exec(instruction);
  const roleLine = dialogue ? /^(?:说话人|Speaker)\s*[:：]\s*(.*)$/imu.exec(instruction)
    : changeViewpoint ? /^(?:视角|Viewpoint)\s*[:：]\s*(.*)$/imu.exec(instruction) : null;
  const requests = [...instruction.matchAll(/^(?:具体要求|Specific request)\s*[:：]\s*(.*)$/gimu)].map(([, text]) => text);
  const presetInstruction = nonfictionPreset || /^(?:遵守当下视角、|Respect viewpoint, character knowledge,)/mu.test(instruction);
  const direction = (roleLine || subjectLine)?.[1] || (requests.length ? requests.join('\n') : presetInstruction ? '' : instruction);
  const instructionMatches = byMention(direction);
  const stageSpeaker = find(request.speakerId || scene.speaker);
  const writtenSubject = roleLine && subjectLine ? byMention(subjectLine[1]) : [];
  const stageSubject = find(request.subjectId) || (writtenSubject.length === 1 ? writtenSubject[0] : find(scene.subject));
  const untaggedQuote = hasDialogue && !cues.length;
  const configured = dialogue ? stageSpeaker : role === 'subject' ? stageSubject || (inner && untaggedQuote && stageSpeaker) : null;
  const roleMatches = dialogue || inner ? (cues.length ? cues : untaggedQuote ? [] : selectedMatches) : selectedMatches;
  const explicitDirection = roleLine || subjectLine || instructionMatches.length;
  const pronouns = `${selected}\n${direction}`.match(/[他她它]|\b(?:he|she|him|her|they|them)\b/giu)?.length || 0;
  const pronounCandidates = pronouns && !cues.length && !configured ? distinct([...selectedMatches, ...nearbyMatches]) : [];
  const candidates = explicitDirection ? instructionMatches : distinct([...roleMatches, ...(configured ? [configured] : []),
    ...(pronounCandidates.length > 1 ? pronounCandidates : [])]);
  const shortlist = candidates.length ? candidates : explicitDirection ? [] : distinct([...nearbyMatches, ...(untaggedQuote ? selectedMatches : [])]);
  const choices = rows => rows.map(({ id, label, source, aliases }) => ({ id,
    label: [label, names(aliases).join(', '), source?.path, source?.title].filter(Boolean).join(' — ') }));
  const blocked = rows => ({ references: [], guidance: '', blocked: message(dialogue ? 'chooseSpeaker' : changeViewpoint ? 'chooseViewpoint' : 'chooseTarget'), candidates: choices(rows) });
  const explicitId = request.targetId || (dialogue ? request.speakerId : changeViewpoint ? request.viewpointId : request.subjectId);
  let target = find(explicitId);
  if (explicitId && !target) return blocked(shortlist);
  // Markers and queued tasks set back to automatic use the same local cues
  // as the popover. A shared alias cannot be resolved by a chapter default.
  if (!target && isVoiceAction(action) && !roleLine && !subjectLine && chars.length) {
    const hint = dialogueSpeaker(chars, request);
    if (instructionMatches.length && hint.candidates.length) {
      const possible = distinct([...instructionMatches, ...hint.candidates]);
      if (possible.length > 1) return blocked(possible);
    }
    if (hint.detected) target = find(hint.detected);
    else if (hint.candidates.length) return blocked(hint.candidates);
  }
  if (!target && role) {
    if (shortlist.length > 1 || (changeViewpoint && !explicitDirection && shortlist.length)) return blocked(shortlist);
    const uncertain = ((pronouns || untaggedQuote) && !candidates.length)
      || (pronouns > 1 && !explicitDirection && !configured && !cues.length);
    if (!uncertain) [target] = shortlist;
  }
  const canSwitch = !nonfiction && ((changeViewpoint && (target || direction))
    || (inner && target && (request.allowViewpointSwitch === true || scene.allowInnerViewpointSwitch === true)));
  const viewpoint = (canSwitch && target) || find(scene.viewpoint);
  const speaker = dialogue ? target : cues.length === 1 ? cues[0] : cues.length ? null : stageSpeaker;
  const subject = role === 'subject' ? target : role ? stageSubject : null;
  const observable = inner && (nonfiction || !subject || subject !== viewpoint);
  const stage = trimmed(scene.stage, 120);
  const timeline = trimmed(scene.timeline, 120);
  const scope = { stage, timeline, storyTime: scene.storyTime, progress: scene.progress, viewpoint: viewpoint?.id,
    speaker: dialogue && speaker?.id, subject: inner && subject?.id };
  const requested = Array.isArray(request.refIds);
  const pins = new Set(requested ? request.refIds : Array.isArray(scene.refIds) ? scene.refIds : []);
  const background = items.filter(item => item.kind !== 'character');
  const mentioned = !role && !backgroundOnly.test(action) ? distinct([...selectedMatches, ...instructionMatches]) : [];
  // A non-person action does not need a character-choice interruption for a
  // shared title. Omit colliding cards unless the author pinned one explicitly.
  const collisions = new Set();
  if (mentioned.length > 1 && !requested) {
    for (const text of [selected, direction]) {
      const at = new Map();
      for (const { item, start, end } of characterMatches(chars, text)) {
        const span = `${start}:${end}`;
        const other = at.get(span);
        if (other && other !== item) { collisions.add(other); collisions.add(item); }
        else at.set(span, item);
      }
    }
  }
  const automatic = mentioned.filter(item => !collisions.has(item));
  const pinned = items.filter(item => pins.has(item.id) && (requested || item.kind !== 'character' || (!role && !backgroundOnly.test(action))));
  const topicalBackground = [selected, direction].flatMap(text => characterMatches(background, text).map(hit => hit.item));
  // Prioritize the bound voice within the reference budget, never override
  // the author's manual exclusions when retrying from the writing queue.
  const includeTarget = target && (!requested || (isVoiceAction(action) && pins.has(target.id)));
  const pool = role && !target && !requested ? [] : distinct([...(includeTarget ? [target] : []), ...pinned,
    ...(!requested ? [...automatic, ...topicalBackground, ...background.filter(item => item.always)] : [])]);
  const references = [];
  let remaining = MAX_TOTAL_REFERENCE_BYTES;
  let withheld = false;
  let expired = false;
  for (const item of pool) {
    if (references.length >= MAX_REFS || remaining <= 0) break;
    const usable = [];
    const ref = { id: item.id, label: item.label,
      source: item.source?.path || message(item.kind === 'character' ? 'character' : 'background') };
    let bytes = encoder.encode(JSON.stringify({ ...ref, text: '' })).byteLength;
    const limit = Math.min(MAX_LIBRARY_REFERENCE_BYTES, remaining - Number(references.length > 0) - 2);
    let excerpt;
    for (const raw of Array.isArray(item.facts) ? item.facts : []) {
      if (!raw || raw.sourceStale || raw.basis === 'speculation') { withheld = true; continue; }
      const fact = libraryFact(raw);
      if (!libraryFactVisible(fact, scope) || ((dialogue || inner) && !target && fact.knowledge === 'restricted')) { withheld = true; continue; }
      if (raw.excerpt) {
        if (excerpt === undefined) {
          try { excerpt = item.source ? await readExcerpt(item.source) : null; } catch { excerpt = null; }
        }
        if (!fact.excerpt || excerpt !== fact.excerpt) { expired = true; continue; }
      }
      const cost = encoder.encode(JSON.stringify(fact.text)).byteLength - 2 + (usable.length ? 4 : 0);
      if (bytes + cost > limit) continue;
      usable.push(fact.text);
      bytes += cost;
    }
    if (usable.length) {
      remaining -= bytes + Number(references.length > 0);
      references.push({ ...ref, text: usable.join('\n\n') });
    }
  }
  const guidance = [
    ...safe,
    ...(speaker ? [`${message('speaker')}: ${speaker.label}`] : []),
    ...(subject ? [`${message('focusTarget')} ${subject.label}`] : []),
    ...(viewpoint ? [`${message('viewpoint')}: ${viewpoint.label}`] : []),
    ...(observable ? [message('observableOnly')] : []),
    ...(role && !canSwitch ? [message('keepViewpoint')] : []),
    ...(stage ? [`${message('stage')} ${stage}`] : []),
    ...(timeline ? [`${message('timeline')} ${timeline}`] : []),
    ...(typeof position(scene.storyTime) === 'number' ? [`${message('storyTime')} ${position(scene.storyTime)}`] : []),
    ...(typeof position(scene.progress) === 'number' ? [`${message('progress')} ${position(scene.progress)}`] : []),
    ...(role && !target && !references.length ? [message('manuscriptOnly')] : []),
    ...(pool.length ? [message('useApprovedOnly')] : []),
    ...(withheld ? [message('withheld')] : []),
    ...(expired ? [message('expiredSource')] : []),
  ].join('\n');
  return { references, guidance, ...(target ? { targetId: target.id } : {}), ...(expired ? { expired } : {}) };
}

/** Treat model output as proposals only. Ignore every generated id, path and scope. */
export function parseLibraryExtraction(output, selectedText) {
  if (typeof output !== 'string' || output.length > 32000 || typeof selectedText !== 'string' || !selectedText) return [];
  let parsed;
  try { parsed = JSON.parse(output.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(0, 12).flatMap(row => {
    if (!row || !['background', 'character', 'location', 'relationship', 'style', 'rule', 'source', 'term', 'custom'].includes(row.kind)) return [];
    const label = trimmed(row.label, 120);
    const text = trimmed(row.text, MAX_LIBRARY_TEXT);
    const evidence = typeof row.evidence === 'string' ? row.evidence : '';
    const customKind = row.kind === 'custom' ? trimmed(row.customKind, 60) : '';
    const start = selectedText.indexOf(evidence);
    if (!label || !text || !evidence.trim() || evidence.length > MAX_LIBRARY_TEXT || start < 0 || (row.kind === 'custom' && !customKind)) return [];
    // Offsets are derived locally. A repeated quote is evidence, but not a unique position.
    const offset = selectedText.indexOf(evidence, start + 1) === -1 ? start : null;
    return [{ kind: row.kind, customKind, label, aliases: names(row.aliases), text, evidence, offset,
      basis: row.basis === 'fact' ? 'fact' : 'speculation' }];
  });
}
