import type { SessionIndexer, SearchResult } from './indexer.js';

export type Confidence = 'high' | 'low' | 'none';

export interface MatchResult {
  confidence: Confidence;
  /** top-K 候选（已按 score 降序）。confidence 为 none 时为空。 */
  candidates: SearchResult[];
}

/** top-1 命中 token 数 ≥ 此值才自动注入背景（避免低质量误命中）。 */
const HIGH_THRESHOLD = 2;

/**
 * 匹配决策：把用户消息映射到候选本机会话 + 置信度。
 * - none：无命中，不注入
 * - low：有命中但信号弱，不自动注入（提示用户 /resume 显式选）
 * - high：强命中，自动注入 top-1 摘要到 systemPrompt
 */
export function match(indexer: SessionIndexer, text: string, topK = 3): MatchResult {
  const candidates = indexer.search(text, topK);
  if (candidates.length === 0 || candidates[0].score === 0) {
    return { confidence: 'none', candidates: [] };
  }
  const confidence: Confidence = candidates[0].score >= HIGH_THRESHOLD ? 'high' : 'low';
  return { confidence, candidates };
}
