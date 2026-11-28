/**
 * 历史检索：查这个 World 自己记下来的 QQ 消息。
 *
 * 数据来自 Cortico 的事件库（host.store），不是 AstrBot 的会话表：
 * 我们绕过了 AstrBot 的 LLM 阶段，它的会话上下文里没有这些对话；
 * 而每一条消息都已经作为 astrbot.message 事件落库，跨重启也在。
 */
import type {
  EventEnvelope,
  EventRangeQuery,
  EventStoreReader,
} from 'cortico/core/types.ts';
import { renderEventLines } from 'cortico/core/util.ts';
import type { Conv } from './driver.ts';

/** 一条事件属于哪个会话；不是消息事件时返回 undefined。 */
export function convOfEvent(e: EventEnvelope): Conv | undefined {
  if (e.type !== 'astrbot.message') return undefined;
  const raw = e.meta?.conv as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  const kind = raw.kind === 'private' ? 'private' : raw.kind === 'group' ? 'group' : null;
  if (!kind) return undefined;
  const umo = typeof (e.meta as { umo?: unknown } | undefined)?.umo === 'string'
    ? String((e.meta as { umo: string }).umo)
    : typeof raw.umo === 'string'
      ? raw.umo
      : undefined;
  return {
    ...(umo ? { umo } : {}),
    kind,
    ...(typeof e.meta?.bridgeHistoryScope === 'string' ? { historyScope: e.meta.bridgeHistoryScope } : {}),
    id: String(raw.id ?? ''),
    ...(typeof e.meta?.channel === 'string' && e.meta.channel !== 'qq' ? { channel: e.meta.channel } : {}),
    name: raw.name === undefined ? undefined : String(raw.name),
  };
}

function inConv(e: EventEnvelope, conv: Conv): boolean {
  if (e.contextDelivery === 'archive-only') return false;
  if (conv.historyScope !== undefined && e.meta?.bridgeHistoryScope !== conv.historyScope) return false;
  const c = convOfEvent(e);
  if (!c) return false;
  if (conv.umo) return c.umo === conv.umo;
  return (!conv.channel || conv.channel === 'qq') && !c.channel && c.kind === conv.kind && c.id === conv.id;
}

const BASE: EventRangeQuery = { source: 'astrbot', origin: 'external' };

/** 一次「读最近消息」最多扫多少条事件。 */
const MAX_LATEST_SCAN = 20_000;

/** Read a known QQ message in its own conversation, including its attachments. */
export function findMessage(store: EventStoreReader, conv: Conv, id: string): EventEnvelope | undefined {
  const pageSize = 300;
  let cursor = store.latestCursor();
  for (let scanned = 0; cursor > 0 && scanned < MAX_LATEST_SCAN; scanned += pageSize) {
    const events = store.range({ ...BASE, toCursor: cursor, limit: pageSize });
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (String(event.meta?.message_id ?? '') === id && inConv(event, conv)) return event;
    }
    if (events.length < pageSize) break;
    cursor = events[0]!.cursor - 1;
  }
  return undefined;
}

/**
 * 该会话最近 limit 条，按时间升序。
 * 事件库不按会话过滤，所以从最新往前翻页，凑够或读到头为止。
 * 扫描有上限：安静会话不会为了几条消息翻遍整库、阻塞主循环。
 */
export function readLatest(
  store: EventStoreReader,
  conv: Conv,
  limit: number,
  sender?: string,
): EventEnvelope[] {
  const picked: EventEnvelope[] = [];
  let toCursor = store.latestCursor();
  let scanned = 0;
  while (picked.length < limit && toCursor > 0) {
    const page = store.range({ ...BASE, toCursor, limit });
    if (page.length === 0) break;
    scanned += page.length;
    for (let i = page.length - 1; i >= 0 && picked.length < limit; i--) {
      const e = page[i]!;
      if (!inConv(e, conv)) continue;
      if (sender && String(e.meta?.platformSenderId ?? e.senderKey ?? '') !== sender) continue;
      picked.push(e);
    }
    if (page.length < limit) break;
    // 到上限就返回已经找到的，剩下的留给下一次；不把主循环卡在冷会话上。
    if (scanned >= MAX_LATEST_SCAN) break;
    const first = page[0]!.cursor;
    if (first <= 1) break;
    toCursor = first - 1;
  }
  return picked.reverse();
}

/** 一次搜索最多扫多少条事件，防止历史很长时把一次工具调用拖太久。 */
const MAX_SEARCH_SCAN = 20_000;
/** 翻页大小。 */
const SEARCH_PAGE = 500;

/**
 * 关键词搜索该会话，每处命中带前后若干条，按时间升序拼接。
 *
 * 不能直接用 store.grep：它的 limit 在「按会话过滤」之前计数，别的会话
 * 命中一多，本会话就会被挤成 0 条；它的 context 也不筛会话，可能把
 * 别的会话的上下文当成命中返回。这里从最新往回翻，先筛会话再匹配。
 */
export function search(
  store: EventStoreReader,
  conv: Conv,
  keyword: string,
  limit: number,
  context: number,
  sender?: string,
): EventEnvelope[][] {
  const needle = keyword.toLowerCase();
  const hits: EventEnvelope[] = [];
  let toCursor = store.latestCursor();
  let scanned = 0;

  while (hits.length < limit && toCursor > 0 && scanned < MAX_SEARCH_SCAN) {
    const page = store.range({ ...BASE, toCursor, limit: SEARCH_PAGE });
    if (page.length === 0) break;
    scanned += page.length;
    for (let i = page.length - 1; i >= 0 && hits.length < limit; i--) {
      const e = page[i]!;
      if (!inConv(e, conv)) continue;
      if (sender && String(e.meta?.platformSenderId ?? e.senderKey ?? '') !== sender) continue;
      if (!String(e.text ?? '').toLowerCase().includes(needle)) continue;
      hits.push(e);
    }
    if (page.length < SEARCH_PAGE) break;
    const first = page[0]!.cursor;
    if (first <= 1) break;
    toCursor = first - 1;
  }

  return hits
    .reverse()
    .map((hit) => store.around(hit.cursor, context, context).filter((e) => inConv(e, conv)))
    .filter((group) => group.length > 0);
}

/** 读最近消息，渲染成给模型看的文本。 */
export function renderLatest(
  store: EventStoreReader,
  conv: Conv,
  limit: number,
  sender?: string,
): string {
  const events = readLatest(store, conv, limit, sender);
  return events.length ? renderEventLines(events) : '';
}

/** 搜索并渲染；每组命中之间用分隔线断开。 */
export function renderSearch(
  store: EventStoreReader,
  conv: Conv,
  keyword: string,
  limit: number,
  context: number,
  sender?: string,
): string {
  const groups = search(store, conv, keyword, limit, context, sender);
  return groups
    .map((group) => renderEventLines(group))
    .filter((text) => text !== '')
    .join('\n---\n');
}
