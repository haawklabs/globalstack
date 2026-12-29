// Azure model deployments GlobalStack can serve, each backed by a named local open model.
// The local model is reported in a response header, never substituted silently.
// encoding and the token limits are the Azure model's, used for usage counts and validation.
export const cognitiveModels = new Map([
  ['openai/text-embedding-3-small/1', { capability: 'embeddings', localModel: 'nomic-embed-text', azureMaxDimensions: 1536, localMaxDimensions: 768,
    encoding: 'cl100k_base', maxInputTokens: 8192 }],
  ['openai/gpt-4.1-mini/2025-04-14', { capability: 'chat', localModel: 'qwen2.5:7b-instruct', encoding: 'o200k_base', contextWindow: 1047576, maxOutputTokens: 32768 }],
]);

export const cognitiveAccountKinds = new Set(['openai', 'contentsafety', 'textanalytics']);

export function deploymentModel(model = {}) {
  if (model.version !== undefined) return model;
  const matches = [...cognitiveModels.keys()].map(key => key.split('/'))
    .filter(([format, name]) => format === String(model.format).toLowerCase() && name === model.name);
  return matches.length === 1 ? { ...model, version: matches[0][2] } : model;
}

export function cognitiveModel(model = {}) {
  return cognitiveModels.get(`${String(model.format ?? '').toLowerCase()}/${model.name}/${model.version}`) ?? null;
}

export function deploymentModelNotSupported(model = {}) {
  return { code: 'DeploymentModelNotSupported',
    message: `The model 'Format:${model.format},Name:${model.name}${model.version === undefined ? '' : `,Version:${model.version}`}' of account deployment is not supported.` };
}
