// Re-export the shared Vercel AI SDK model layer for the Cloudflare Worker.
// core/llm.ts has no Node-only imports so Wrangler bundles it cleanly.
export {
  DEFAULT_REVIEW_MODEL,
  MODEL_ENV_KEYS,
  extractModelEnv,
  parseModel,
  modelKeys,
  missingModelKeyMessage,
  languageModel,
  reviewWithModel,
  type ModelEnv,
  type ParsedModelSpec,
  type LanguageModelInstance,
  type ReviewWithModelParams,
} from '../../core/llm.ts';
