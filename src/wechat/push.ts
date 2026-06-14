import { loadLatestAccount } from './accounts.js';
import { WeChatApi } from './api.js';
import { createSender } from './send.js';
import { logger } from '../logger.js';

/** 单条推送消息长度上限（与 daemon 回复路径 MAX_MESSAGE_LENGTH 对齐）。 */
const MAX_PUSH_LENGTH = 4000;

export interface PushOptions {
  /**
   * 推送目标。出于安全考虑，仅允许传入与绑定账号 userId 相等的值
   * （即用户自己）；传入任何其它值会被拒绝。省略则默认推送给绑定用户。
   */
  userId?: string;
}

export interface PushResult {
  ok: boolean;
  error?: string;
}

/**
 * 主动给用户推送一条微信文本消息。
 *
 * 与 daemon 的被动回复不同：此函数不依赖任何 inbound 消息——
 * sendText 的 context_token 传空串（已验证微信服务端不强制 inbound token）。
 *
 * 无状态：每次调用都重新加载最新账号并新建发送实例，因此可被
 * 独立 CLI 进程、外部系统、以及（未来）daemon 内嵌的 HTTP 服务共用。
 *
 * 安全：锁死推送目标为绑定用户（opts.userId 仅作等值校验，禁止外发其它目标）；
 * 消息长度上限 MAX_PUSH_LENGTH；错误回显截断以避免服务端响应全文泄露给调用方。
 */
export async function pushText(text: string, opts: PushOptions = {}): Promise<PushResult> {
  const trimmed = text?.trim();
  if (!trimmed) {
    return { ok: false, error: '消息内容为空' };
  }

  if (trimmed.length > MAX_PUSH_LENGTH) {
    return { ok: false, error: `消息过长（${trimmed.length} 字符，上限 ${MAX_PUSH_LENGTH}），请分段推送` };
  }

  const account = loadLatestAccount();
  if (!account) {
    return { ok: false, error: '未找到绑定的微信账号，请先运行 setup 扫码绑定' };
  }

  // 安全：锁死推送目标为绑定用户，禁止外发其它 userId
  if (opts.userId && opts.userId !== account.userId) {
    return { ok: false, error: '仅允许推送至绑定用户' };
  }
  const toUserId = account.userId;
  if (!toUserId) {
    return { ok: false, error: '账号未配置 userId，无法确定推送目标' };
  }

  const api = new WeChatApi(account.botToken, account.baseUrl);
  const sender = createSender(api, account.accountId);

  try {
    // 空 context_token：主动推送无 inbound 可带，已实测可投递
    await sender.sendText(toUserId, '', trimmed);
    logger.info('Push sent', { accountId: account.accountId, toUserId, length: trimmed.length });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Push failed', { accountId: account.accountId, error: msg });
    // 截断：服务端响应可能含 trace，避免全文回显给 CLI 调用方（完整错误已记入日志）
    const safe = msg.length > 200 ? msg.slice(0, 200) + '...' : msg;
    return { ok: false, error: safe };
  }
}
