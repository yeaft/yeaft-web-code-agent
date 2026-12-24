import { ANTHROPIC_IMAGE_LIMITS } from './anthropic-images.js';

// Yeaft's backstop for known image transports, not a claim about the image
// limits of every model or gateway. Encoded bytes and pixels are fitted first.
const MULTI_IMAGE_POLICY = Object.freeze({ count: 100, toolImages: true });
const RESPONSES_POLICY = Object.freeze({ ...MULTI_IMAGE_POLICY, retainComparisonPrefix: true });
const ANTHROPIC_POLICY = Object.freeze({ ...MULTI_IMAGE_POLICY,
  count: ANTHROPIC_IMAGE_LIMITS.count, anthropicLimits: ANTHROPIC_IMAGE_LIMITS });
const GEMINI_TEXT_TOOL_POLICY = Object.freeze({ ...MULTI_IMAGE_POLICY, toolImages: false });
// Azure OpenAI limits Chat Completions to ten images across the whole call.
const AZURE_CHAT_IMAGE_POLICY = Object.freeze({ ...MULTI_IMAGE_POLICY, count: 10 });

// Native GenerateContent multimodal function responses require Gemini 3+.
// Preserve the existing behavior of custom aliases and non-Gemini transports.
export const supportsGeminiToolImages = model => !/(?:^|[/.])gemini-2(?:[.-]|$)/i.test(model);

/** Resolve image constraints from the actual dispatch route, not the model
 * family (e.g. a Gemini model routed through Responses). */
export function requestImagePolicy(protocol, model, baseUrl) {
  switch (protocol) {
    case 'anthropic': return ANTHROPIC_POLICY;
    case 'openai-responses': return RESPONSES_POLICY;
    case 'openai-chat-completions': {
      const host = typeof baseUrl === 'string' ? URL.parse(baseUrl)?.hostname : null;
      return host?.endsWith('.openai.azure.com') || host?.endsWith('.cognitiveservices.azure.com') || host?.endsWith('.services.ai.azure.com')
        ? AZURE_CHAT_IMAGE_POLICY : MULTI_IMAGE_POLICY;
    }
    case 'gemini': return supportsGeminiToolImages(model) ? MULTI_IMAGE_POLICY : GEMINI_TEXT_TOOL_POLICY;
    default: return null;
  }
}
