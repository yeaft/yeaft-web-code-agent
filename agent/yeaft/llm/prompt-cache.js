import { LLMAbortError, LLMRequestTooLargeError, classifyFetchError, classifyPolicyError, fetchWithHeadersTimeout, serializeModelRequestBody } from './adapter.js';

function fieldPathRegex(field, body) {
  if (field === 'include') {
    const includeArr = Array.isArray(body?.include) ? body.include : [];
    const autoIdx = includeArr.indexOf('reasoning.encrypted_content');
    const hasCallerEntries = includeArr.some(item => item !== 'reasoning.encrypted_content');
    return {
      isInclude: true,
      autoIdx,
      hasCallerEntries,
      wholeRegex: /^(?:body\.)?include$/i,
      exactIndexRegex: autoIdx >= 0 ? new RegExp(`^(?:body\\.)?include(?:\\.${autoIdx}|\\[${autoIdx}\\])$`, 'i') : null,
      valueRegex: /^(?:['"`]?reasoning\.encrypted_content['"`]?)$/i,
    };
  }
  const path = field === 'cache_control'
    ? '(?:(?:tools\\.\\d+(?:\\.custom)?|system\\.\\d+(?:\\.text)?|messages\\.\\d+\\.content\\.\\d+(?:\\.(?:text|tool_result))?)\\.)?cache_control'
    : field === 'parallel_tool_calls'
      ? 'parallel_tool_calls'
      : 'prompt_cache_key';
  return {
    isInclude: false,
    path,
    regex: new RegExp(`^(?:body\\.)?${path}$`, 'i'),
  };
}

// A retry is only safe on pre-generation validation that names only optional
// fields we auto-supplied. Never infer that from a generic 400 or unrelated error.
function findRejectedOptionalFields(status, raw, activeFields, body) {
  const rejected = new Set();
  if ((status !== 400 && status !== 422) || activeFields.length === 0) return rejected;

  const unsupported = '(?:unknown|unrecogni[sz]ed|unsupported|unexpected)';
  const invalidOrUnsupported = '(?:invalid|unknown|unrecogni[sz]ed|unsupported|unexpected)';
  const extra = '(?:extra (?:inputs|fields) (?:are )?not permitted|unknown field|not supported)';

  const matchers = activeFields.map(field => {
    const info = fieldPathRegex(field, body);
    if (info.isInclude) {
      const valueToken = `(?:'reasoning\\.encrypted_content'|"reasoning\\.encrypted_content"|\`reasoning\\.encrypted_content\`|reasoning\\.encrypted_content(?=$|\\s|\\.(?:\\s|$)))`;
      const wholeToken = `['"\x60]?(?:body\\.)?include['"\x60]?`;
      const idxToken = info.autoIdx >= 0
        ? `['"\x60]?(?:body\\.)?include(?:\\.${info.autoIdx}|\\[${info.autoIdx}\\])['"\x60]?`
        : null;
      const wholeMessageMatch = new RegExp(`^(?:${unsupported} (?:request )?(?:parameter|field|argument|name)(?: supplied)?\\s*:?\\s*${wholeToken}(?: is not supported(?: (?:with|by|for) this model)?)?|${wholeToken}\\s*:\\s*${extra})\\.?$`, 'i');
      const valueMessageMatch = new RegExp(`^(?:${invalidOrUnsupported} (?:request )?(?:parameter|field|argument|name|value)(?: supplied)?\\s*:?\\s*${valueToken}(?:(?:\\.(?:\\s|$)|\\s|$)[^\\n]*)?|${valueToken}\\s*(?::|is)\\s*(?:not supported|invalid|unsupported)[^\\n]*)\\.?$`, 'i');
      const idxMessageMatch = idxToken
        ? new RegExp(`^(?:${invalidOrUnsupported} (?:request )?(?:parameter|field|argument|name|value)(?: supplied)?\\s*:?\\s*${idxToken}(?:(?:\\.|\\s|$)[^\\n]*)?)\\.?$`, 'i')
        : null;
      return { field, ...info, wholeMessageMatch, valueMessageMatch, idxMessageMatch };
    }
    const { path, regex } = info;
    const paramToken = `['"\x60]?(?:body\\.)?${path}['"\x60]?`;
    const messageMatch = new RegExp(`^(?:${unsupported} (?:request )?(?:parameter|field|argument|name)(?: supplied)?\\s*:?\\s*${paramToken}(?: is not supported(?: (?:with|by|for) this model)?)?|${paramToken}\\s*:\\s*${extra})\\.?$`, 'i');
    return { field, isInclude: false, regex, messageMatch };
  });

  const matchIncludeText = (m, text) => {
    if (m.autoIdx < 0 || typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (m.valueMessageMatch.test(trimmed)) return true;
    if (m.idxMessageMatch && m.idxMessageMatch.test(trimmed)) return true;
    if (!m.hasCallerEntries && m.wholeMessageMatch.test(trimmed)) return true;
    return false;
  };

  let response;
  try {
    response = JSON.parse(raw);
  } catch {
    if (typeof raw === 'string') {
      for (const m of matchers) {
        if (m.isInclude ? matchIncludeText(m, raw) : m.messageMatch.test(raw.trim())) rejected.add(m.field);
      }
    }
    return rejected;
  }

  if (Array.isArray(response?.detail)) {
    if (response.error || response.message || response.detail.length === 0) return rejected;
    const matched = new Set();
    for (const entry of response.detail) {
      if (!Array.isArray(entry?.loc)
          || !entry.loc.every(part => typeof part === 'string' || Number.isInteger(part))) {
        return new Set();
      }
      const loc = entry.loc.join('.');
      const entryType = entry?.type;
      const isExtra = ['extra_forbidden', 'value_error.extra'].includes(entryType);
      const isEnumOrValue = ['literal_error', 'enum', 'value_error', 'value_error.const'].includes(entryType);
      const hit = matchers.find(m => {
        if (m.isInclude) {
          if (m.autoIdx < 0) return false;
          if (!m.hasCallerEntries && isExtra && m.wholeRegex.test(loc)) return true;
          if ((isExtra || isEnumOrValue) && m.exactIndexRegex?.test(loc)) return true;
          return false;
        }
        return isExtra && m.regex.test(loc);
      });
      if (!hit) return new Set();
      matched.add(hit.field);
    }
    return matched;
  }

  const error = response?.error ?? response;
  const message = typeof error === 'string' ? error : error?.message ?? response?.detail;
  for (const m of matchers) {
    if (m.isInclude) {
      if (m.autoIdx < 0) continue;
      const param = typeof error?.param === 'string' ? error.param : null;
      const paramIsWhole = param !== null && m.wholeRegex.test(param);
      const paramIsExactIdx = param !== null && Boolean(m.exactIndexRegex?.test(param));
      if (param !== null && !paramIsWhole && !paramIsExactIdx) continue;
      const code = error?.code ?? error?.type ?? '';
      if (paramIsExactIdx && /^(?:invalid_value|unsupported_value|unknown_parameter|unsupported_parameter|unrecognized_parameter|extra_forbidden)$/.test(code)) {
        rejected.add(m.field);
        continue;
      }
      if (paramIsWhole && m.hasCallerEntries && !(typeof message === 'string' && m.valueMessageMatch.test(message.trim()))) {
        continue;
      }
      if (message != null) {
        if (matchIncludeText(m, message)) rejected.add(m.field);
      } else if (paramIsWhole && !m.hasCallerEntries && /^(?:unknown_parameter|unsupported_parameter|unrecognized_parameter|extra_forbidden)$/.test(code)) {
        rejected.add(m.field);
      }
      continue;
    }
    if (typeof error?.param === 'string' && !m.regex.test(error.param)) continue;
    if (message != null) {
      if (typeof message === 'string' && m.messageMatch.test(message.trim())) rejected.add(m.field);
    } else if (typeof error?.param === 'string'
        && /^(?:unknown_parameter|unsupported_parameter|unrecognized_parameter|extra_forbidden)$/.test(error.code ?? error.type ?? '')) {
      rejected.add(m.field);
    }
  }
  return rejected;
}

/** Dispatch once normally, and at most once per rejected optional wire field. */
export async function fetchWithPromptCacheFallback({ url, headers, body, signal, providerLabel, field, withoutCache, onCacheFallback, withoutParallelToolCalls, withoutInclude, onIncludeFallback, beforeRequestDispatch, onRequestStart, maxRequestBodyBytes, getHeadersTimeoutMs, onResponseHeaders }) {
  const dispatch = async payload => {
    if (signal?.aborted) throw new LLMAbortError();
    const { body: serialized, requestBytes } = serializeModelRequestBody(payload, maxRequestBodyBytes);
    const pendingDispatch = beforeRequestDispatch?.();
    if (pendingDispatch?.then) await pendingDispatch;
    if (signal?.aborted) throw new LLMAbortError();
    try {
      // Re-run the caller's admission hook on every HTTP dispatch: an owned
      // Work Center lease or a request allowance may have expired meanwhile.
      const timeoutMs = getHeadersTimeoutMs?.();
      if (timeoutMs !== 0) onRequestStart?.(timeoutMs);
      const response = await fetchWithHeadersTimeout(url, { method: 'POST', headers, body: serialized, signal }, timeoutMs);
      onResponseHeaders?.();
      if (response.status === 413) {
        await response.body?.cancel().catch(() => {});
        throw new LLMRequestTooLargeError(requestBytes, { limitBytes: maxRequestBodyBytes, received413: true });
      }
      return response;
    } catch (error) {
      throw classifyFetchError(error, { providerLabel, signal });
    }
  };
  let response = await dispatch(body);
  let errorBody = response.ok ? null : await response.text();
  let strippedCache = false;
  let strippedParallel = false;
  let strippedInclude = false;
  while (!response.ok) {
    // A policy rejection is terminal even if the body mentions a cache field.
    if (classifyPolicyError(response.status, errorBody)) break;
    const activeFields = [];
    if (!strippedCache && withoutCache) activeFields.push(field);
    if (!strippedParallel && withoutParallelToolCalls) activeFields.push('parallel_tool_calls');
    if (!strippedInclude && withoutInclude) activeFields.push('include');
    const rejected = findRejectedOptionalFields(response.status, errorBody, activeFields, body);
    if (rejected.size === 0) break;
    if (signal?.aborted) throw new LLMAbortError();
    if (rejected.has(field)) {
      strippedCache = true;
      body = withoutCache(body);
      onCacheFallback?.(body);
    }
    if (rejected.has('parallel_tool_calls')) {
      strippedParallel = true;
      body = withoutParallelToolCalls(body);
    }
    if (rejected.has('include')) {
      strippedInclude = true;
      body = withoutInclude(body);
      onIncludeFallback?.(body);
    }
    response = await dispatch(body);
    errorBody = response.ok ? null : await response.text();
  }
  return { response, errorBody, body };
}
