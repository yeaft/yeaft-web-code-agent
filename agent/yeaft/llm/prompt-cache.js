import { LLMAbortError, LLMRequestTooLargeError, classifyFetchError, fetchWithHeadersTimeout, serializeModelRequestBody } from './adapter.js';

function fieldPathRegex(field) {
  const path = field === 'cache_control'
    ? '(?:(?:tools\\.\\d+(?:\\.custom)?|system\\.\\d+(?:\\.text)?|messages\\.\\d+\\.content\\.\\d+(?:\\.(?:text|tool_result))?)\\.)?cache_control'
    : field === 'parallel_tool_calls'
      ? 'parallel_tool_calls'
      : field === 'include'
        ? '(?:include(?:\\.\\d+)?|reasoning\\.encrypted_content)'
        : 'prompt_cache_key';
  return {
    path,
    regex: new RegExp(`^(?:body\\.)?${path}$`, 'i'),
  };
}

// A retry is only safe on pre-generation validation that names only optional
// fields we auto-supplied. Never infer that from a generic 400 or unrelated error.
function findRejectedOptionalFields(status, raw, activeFields) {
  const rejected = new Set();
  if ((status !== 400 && status !== 422) || activeFields.length === 0) return rejected;

  const matchers = activeFields.map(field => {
    const { path, regex } = fieldPathRegex(field);
    const paramToken = `['"\x60]?(?:body\\.)?${path}['"\x60]?`;
    const unsupported = '(?:unknown|unrecogni[sz]ed|unsupported|unexpected)';
    const extra = '(?:extra (?:inputs|fields) (?:are )?not permitted|unknown field|not supported)';
    const messageMatch = new RegExp(`^(?:${unsupported} (?:request )?(?:parameter|field|argument|name|value)(?: supplied)?\\s*:?\\s*${paramToken}(?: is not supported(?: (?:with|by|for) this model)?)?|${paramToken}\\s*:\\s*${extra})\\.?$`, 'i');
    return { field, regex, messageMatch };
  });

  let response;
  try {
    response = JSON.parse(raw);
  } catch {
    if (typeof raw === 'string') {
      for (const m of matchers) {
        if (m.messageMatch.test(raw.trim())) rejected.add(m.field);
      }
    }
    return rejected;
  }

  if (Array.isArray(response?.detail)) {
    if (response.error || response.message || response.detail.length === 0) return rejected;
    const matched = new Set();
    for (const entry of response.detail) {
      if (!['extra_forbidden', 'value_error.extra'].includes(entry?.type)
          || !Array.isArray(entry.loc)
          || !entry.loc.every(part => typeof part === 'string' || Number.isInteger(part))) {
        return new Set();
      }
      const loc = entry.loc.join('.');
      const hit = matchers.find(m => m.regex.test(loc));
      if (!hit) return new Set();
      matched.add(hit.field);
    }
    return matched;
  }

  const error = response?.error ?? response;
  const message = typeof error === 'string' ? error : error?.message ?? response?.detail;
  for (const m of matchers) {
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
export async function fetchWithPromptCacheFallback({ url, headers, body, signal, providerLabel, field, withoutCache, onCacheFallback, withoutParallelToolCalls, withoutInclude, onIncludeFallback, onRequestStart, maxRequestBodyBytes, getHeadersTimeoutMs, onResponseHeaders }) {
  const dispatch = async payload => {
    if (signal?.aborted) throw new LLMAbortError();
    const { body: serialized, requestBytes } = serializeModelRequestBody(payload, maxRequestBodyBytes);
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
    const activeFields = [];
    if (!strippedCache && withoutCache) activeFields.push(field);
    if (!strippedParallel && withoutParallelToolCalls) activeFields.push('parallel_tool_calls');
    if (!strippedInclude && withoutInclude) activeFields.push('include');
    const rejected = findRejectedOptionalFields(response.status, errorBody, activeFields);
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
