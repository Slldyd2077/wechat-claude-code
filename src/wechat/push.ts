import { loadLatestAccount } from './accounts.js';
import { WeChatApi } from './api.js';
import { createSender } from './send.js';
import { logger } from '../logger.js';

export interface PushOptions {
  /** 推送目标；默认为绑定账号的 userId（即用户自己）。 */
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
 */
export async function pushText(text: string, opts: PushOptions = {}): Promise<PushResult> {
  const trimmed = text?.trim();
  if (!trimmed) {
    return { ok: false, error: '消息内容为空' };
  }

  const account = loadLatestAccount();
  if (!account) {
    return { ok: false, error: '未找到绑定的微信账号，请先运行 setup 扫码绑定' };
  }

  const toUserId = opts.userId || account.userId;
  if (!toUserId) {
    return { ok: false, error: '账号未配置 userId，无法确定推送目标' };
  }

  const api = new WeChatApi(account.botToken, account.baseUrl);
  const sender = createSender(api, account.accountId);

  try {
    // 空 context_token：主动推送无 inbound 可带，已实测可投递
    await sender.sendText(toUserId, '', trimmed);
    logger.info('Push sent', { toUserId, length: trimmed.length });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Push failed', { error: msg });
    return { ok: false, error: msg };
  }
}
