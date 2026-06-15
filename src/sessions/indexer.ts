import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { extractSummary, type SessionSummary } from './summary.js';
import { logger } from '../logger.js';

const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 简单分词：CJK 每字一个 token + 英文/数字词（≥2 字符，小写）。
 * 够用于几十~几百会话的倒排检索；不上 embedding，零依赖、零 API 成本。
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const cjk = text.match(/[一-鿿㐀-䶿]/g);
  if (cjk) tokens.push(...cjk);
  const words = text.toLowerCase().match(/[a-z0-9_]{2,}/g);
  if (words) tokens.push(...words);
  return tokens;
}

export interface SearchResult {
  summary: SessionSummary;
  score: number;
}

/**
 * 本机 Claude Code 会话的内存倒排索引。
 * daemon 启动时 start()（异步首次重建 + 5min 定时刷新）；不阻塞消息处理。
 */
export class SessionIndexer {
  private summaries = new Map<string, SessionSummary>();
  private inverted = new Map<string, Set<string>>(); // token → sessionIds
  private timer: ReturnType<typeof setInterval> | undefined;
  private building = false;

  /** 全量重建。异步、内部 catch 不抛。 */
  async rebuild(): Promise<void> {
    if (this.building) return;
    this.building = true;
    try {
      const summaries = new Map<string, SessionSummary>();
      const inverted = new Map<string, Set<string>>();

      let projectDirs: string[] = [];
      try {
        projectDirs = readdirSync(PROJECTS_DIR);
      } catch {
        logger.warn('SessionIndexer: projects dir not readable', { PROJECTS_DIR });
      }

      let count = 0;
      let scanned = 0;
      for (const project of projectDirs) {
        const dir = join(PROJECTS_DIR, project);
        try {
          if (!statSync(dir).isDirectory()) continue;
        } catch {
          continue;
        }
        let files: string[] = [];
        try {
          files = readdirSync(dir);
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const summary = extractSummary(join(dir, f));
          if (!summary) continue;
          summaries.set(summary.sessionId, summary);
          count++;
          // 倒排：用 title + recentTurns 的去重 token
          const doc = `${summary.title} ${summary.recentTurns}`;
          for (const tok of new Set(tokenize(doc))) {
            let set = inverted.get(tok);
            if (!set) {
              set = new Set();
              inverted.set(tok, set);
            }
            set.add(summary.sessionId);
          }
          // 定期 yield：上千会话同步 IO 会阻塞 event loop，每 25 个让出一次给 monitor
          scanned++;
          if (scanned % 25 === 0) await new Promise<void>((r) => setImmediate(r));
        }
      }

      this.summaries = summaries;
      this.inverted = inverted;
      logger.info('SessionIndexer: rebuild done', { sessions: count });
    } catch (err) {
      logger.error('SessionIndexer: rebuild failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.building = false;
    }
  }

  /** 启动：异步首次重建 + 定时刷新。 */
  start(): void {
    void this.rebuild();
    this.timer = setInterval(() => {
      void this.rebuild();
    }, REFRESH_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get(sessionId: string): SessionSummary | undefined {
    return this.summaries.get(sessionId);
  }

  /** 所有会话，按 mtime 降序（最近活跃在前）。 */
  list(): SessionSummary[] {
    return [...this.summaries.values()].sort((a, b) => b.mtime - a.mtime);
  }

  /** 按 sessionId 精确/前缀 或 title 包含 查找单个会话（供 /resume <name|id>）。 */
  find(query: string): SessionSummary | undefined {
    const q = query.trim().toLowerCase();
    if (!q) return undefined;
    for (const s of this.summaries.values()) {
      if (s.sessionId === query || s.sessionId.startsWith(q)) return s;
    }
    let best: SessionSummary | undefined;
    let bestLen = Infinity;
    for (const s of this.summaries.values()) {
      const t = s.title.toLowerCase();
      if (t.includes(q) && t.length < bestLen) {
        best = s;
        bestLen = t.length;
      }
    }
    return best;
  }

  /** 倒排检索：text → top-K 会话 + 命中 token 数打分（mtime 作 tiebreak）。 */
  search(text: string, topK = 3): SearchResult[] {
    const tokens = tokenize(text);
    if (tokens.length === 0 || this.summaries.size === 0) return [];

    const scores = new Map<string, number>();
    for (const tok of tokens) {
      const set = this.inverted.get(tok);
      if (!set) continue;
      for (const sid of set) {
        scores.set(sid, (scores.get(sid) || 0) + 1);
      }
    }

    return [...scores.entries()]
      .map(([sid, score]) => ({ summary: this.summaries.get(sid)!, score }))
      .filter((r) => r.summary)
      .sort((a, b) => b.score - a.score || b.summary.mtime - a.summary.mtime)
      .slice(0, topK);
  }
}
