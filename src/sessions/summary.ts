import { readFileSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { logger } from '../logger.js';

/** 一条本机 Claude Code 会话的摘要（从 transcript jsonl 提炼，供索引/匹配/注入用）。 */
export interface SessionSummary {
  sessionId: string;
  /** project 编码目录名（工作目录线索，如 C--Users-caiyu-Documents-ClaudeCode）。 */
  project: string;
  /** 会话主题：最新一条 last-prompt，无则首条 user 消息（截断）。 */
  title: string;
  /** 最近若干轮 user/assistant 文本（截断），供注入背景用。 */
  recentTurns: string;
  /** jsonl 最后修改时间（ms），用于排序"最近活跃"。 */
  mtime: number;
}

const MAX_TITLE = 80;
const MAX_TURN = 200;
/** 最近轮次（user+assistant 各算一条，取末尾这么多条）。 */
const RECENT_TAIL = 6;

/** Claude Code 注入的系统/caveat/命令消息——非真实用户输入，过滤掉避免污染 title 与倒排索引。 */
function isSystemNoise(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    t.startsWith('<local-command-caveat>') ||
    /^<command-(name|message|args)/.test(t) ||
    /^<system-reminder>/i.test(t) ||
    /^IMPORTANT:\s+You\s+are\s+running/i.test(t) ||
    /^Caveat:\s/.test(t) ||
    /^<task-/i.test(t) ||
    /^<tool_/i.test(t) ||
    /^<environment_details>/i.test(t)
  );
}

/** 从一条 transcript jsonl 提炼会话摘要。解析失败/空会话返回 null。 */
export function extractSummary(jsonlPath: string): SessionSummary | null {
  let raw: string;
  try {
    raw = readFileSync(jsonlPath, 'utf8');
  } catch (err) {
    logger.debug('extractSummary: read failed', { jsonlPath, error: err instanceof Error ? err.message : String(err) });
    return null;
  }

  const lines = raw.split('\n').filter((l) => l.trim());
  if (lines.length === 0) return null;

  const project = basename(dirname(jsonlPath));
  const sessionId = basename(jsonlPath, '.jsonl');

  let lastPrompt = '';
  const turns: string[] = [];

  for (const line of lines) {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === 'last-prompt' && typeof obj.content === 'string') {
      const c = obj.content.trim();
      if (c && !isSystemNoise(c)) lastPrompt = c; // 不断覆盖，保留最新一条真实 prompt
    } else if (obj.type === 'user' || obj.type === 'assistant') {
      const content = obj.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
              .map((b: any) => b.text)
              .join('')
          : '';
      const clean = text.trim();
      if (clean && !isSystemNoise(clean)) {
        turns.push(`${obj.type === 'user' ? '用户' : '助手'}: ${clean.slice(0, MAX_TURN)}`);
      }
    }
  }

  // title：优先最新 last-prompt，否则首条「用户」turn（跳过助手首发与系统噪声）
  let title = lastPrompt;
  if (!title) {
    for (const t of turns) {
      if (t.startsWith('助手:')) continue;
      title = t.replace(/^用户:\s*/, '');
      break;
    }
  }
  title = title.slice(0, MAX_TITLE).trim();
  if (!title) return null; // 空会话，不入索引

  const recentTurns = turns.slice(-RECENT_TAIL).join('\n');

  let mtime = 0;
  try {
    mtime = statSync(jsonlPath).mtimeMs;
  } catch {
    /* ignore */
  }

  return { sessionId, project, title, recentTurns, mtime };
}
