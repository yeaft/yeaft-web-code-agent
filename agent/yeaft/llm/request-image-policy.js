import { ANTHROPIC_IMAGE_LIMITS } from './anthropic-images.js';

// Yeaft's backstop for known image transports, not a claim about the image
// limits of every model or gateway. Encoded bytes and pixels are fitted first.
const MULTI_IMAGE_POLICY = Object.freeze({ count: 100, toolImages: true });
const ANTHROPIC_POLICY = Object.freeze({ ...MULTI_IMAGE_POLICY,
  count: ANTHROPIC_IMAGE_LIMITS.count, anthropicLimits: ANTHROPIC_IMAGE_LIMITS });
const GEMINI_TEXT_TOOL_POLICY = Object.freeze({ ...MULTI_IMAGE_POLICY, toolImages: false });

// Native GenerateContent multimodal function responses require Gemini 3+.
// Preserve the existing behavior of custom aliases and non-Gemini transports.
export const supportsGeminiToolImages = model => !/(?:^|\/)gemini-2(?:[.\-]|$)/i.test(model);

/** Resolve the image transport from the actual dispatch protocol, not from
 * the model family (e.g. a Gemini model routed through Responses). */
export function requestImagePolicy(protocol, model) {
  switch (protocol) {
    case 'anthropic': return ANTHROPIC_POLICY;
    case 'openai-responses':
    case 'openai-chat-completions': return MULTI_IMAGE_POLICY;
    case 'gemini': return supportsGeminiToolImages(model) ? MULTI_IMAGE_POLICY : GEMINI_TEXT_TOOL_POLICY;
    default: return null;
  }
}
