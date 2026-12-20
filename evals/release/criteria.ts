export const methods = ["exact", "map", "language", "mask", "compact", "memory"] as const;
export type Method = (typeof methods)[number];

export const criteria = {
  trialsPerTask: 6,
  requestsPerTrial: 1,
  maxOutputTokens: 96,
  maxInputTokens: 4000,
  maxRequestMs: 30000,
  maxVerifiedLoss: 0,
  maxAdditionalRegressions: 0,
  maxWrongRecalls: 0,
  maxMedianLatencyRatio: 2,
  latencyToleranceMs: 1000,
  maxAdditionalProviderCostUsd: 0,
} as const;
