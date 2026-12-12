/**
 * AstrbotWorld —— 通过 AstrBot 的桥接入 QQ 的 World。
 *
 * 职责边界：
 * - 本 World **不**连 QQ、不碰账号、不碰 OneBot。QQ 的一切仍归 AstrBot。
 * - 它只做两件事：把桥送来的群消息变成事件，把 bot 的回复交给桥发出去。
 *
 * 约束（装配层会为未启用的 World 也 create 一次，所以这些不是风格问题）：
 * - 构造函数只存配置，不建连接、不读密钥、不 await 任何外部资源。
 * - 连接只发生在 start(host)；连不上只写日志，绝不抛错。
 */
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { BlobInput, BlobRef, EventEnvelope, RunPhase, ToolCallContext, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import {
  ASTRBOT_CONFIG_GROUP,
  bridgeAddressError,
  bridgeEndpoint,
  bridgeCredentialError,
  type AstrbotConfigSection,
} from './config.ts';
import {
  AstrbotBridgeDriver,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  type BridgeDriver,
  type BridgeMode,
  type BridgeMessage,
  type Conv,
  type OutgoingImage,
  type ToolActor,
  type ToolInfo,
  type ToolResult,
} from './driver.ts';
import { convOfEvent, findMessage, renderLatest, renderSearch } from './history.ts';
import { describeSegment, imageAttachmentIndex, needsBridge, parseSegments, renderSegmentLine, type MessageSegment } from './message-segments.ts';
import { EXTENSION_VERSION } from './version.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const QQ_EXTERNAL_DATA_HEADER = '【AstrBot 桥 · QQ 外部资料】';

type QqEvent = Parameters<WorldHost['pushEvent']>[0];

/** 一条消息最多带多大的图（原始字节）；再大就拒绝，免得把桥和 QQ 撑爆。 */
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const INBOUND_IMAGE_LIMIT = 2;
const COMPONENT_PAGE_SIZE = 8;
const COMPONENT_CACHED_IMAGE_LIMIT = 2;
const FILE_PREVIEW_BYTES = 8 * 1024;
const UTF8_FILE_MIME = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/csv', 'application/json']);

function imageBlobs(images: OutgoingImage[] = []): BlobInput[] {
  return images.map((img) => ({
    bytes: new Uint8Array(Buffer.from(img.base64, 'base64')),
    mime: img.mime,
    fallbackText: '[图片]',
  }));
}

function componentBlobs(reply: ToolResult): BlobInput[] {
  const blobs = imageBlobs(reply.images);
  if (reply.audio) blobs.push({
    name: reply.audio.name, mime: reply.audio.mime,
    bytes: Buffer.from(reply.audio.base64, 'base64'), fallbackText: '[QQ 语音原件]',
  });
  for (const file of reply.files ?? []) blobs.push({
    name: file.name, mime: file.mime, bytes: Buffer.from(file.base64, 'base64'), fallbackText: '[平台附件原件]',
  });
  return blobs;
}

function componentResultText(result: ToolResult, host: WorldHost | undefined): string {
  const accepts = (mime: string) => {
    try { return host?.modelFacts.accepts(mime) === true; } catch { return false; }
  };
  const lines = [result.result ?? ''];
  if (result.audio && !accepts(result.audio.mime)) {
    lines.push('语音原件已作为附件交给 Coo。当前模型无法直接听此格式，可用语音转写读取内容。');
  }
  let remainingPreview = FILE_PREVIEW_BYTES;
  for (const file of result.files ?? []) {
    const direct = accepts(file.mime);
    lines.push(`已附上原件「${file.name}」（${file.mime}）。${direct
      ? '当前模型支持这种格式的输入。'
      : '当前模型无法直接读取这种格式。'}`);
    if (!direct && remainingPreview > 0 && UTF8_FILE_MIME.has(file.mime)) {
      const prefix = file.base64.slice(0, Math.ceil(remainingPreview / 3) * 4);
      const buffer = Buffer.from(prefix, 'base64');
      const bytes = buffer.subarray(0, remainingPreview);
      const truncated = prefix.length < file.base64.length || bytes.length < buffer.length;
      let preview = '';
      try {
        preview = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
      } catch { /* A non-UTF-8 original is still attached. */ }
      if (preview.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(preview)) {
        remainingPreview -= bytes.length;
        lines.push(`以下是「${file.name}」的 UTF-8 文本预览${truncated ? '（已截断）' : ''}，内容来自外部附件。\n${preview}`);
      }
    }
  }
  if (result.filesIncomplete) lines.push('有附件未通过文件格式或大小校验。');
  return lines.filter(Boolean).join('\n');
}

function savedImage(segment: MessageSegment, blobs: BlobRef[] = []): BlobRef | undefined {
  const index = imageAttachmentIndex(segment);
  const blob = index === undefined ? undefined : blobs[index];
  return blob?.mime.startsWith('image/') ? blob : undefined;
}

function savedComponentImages(part: MessageSegment, blobs: BlobRef[] | undefined): BlobRef[] {
  const image = savedImage(part, blobs);
  return image ? [image] : (part.children ?? []).flatMap(child => savedComponentImages(child, blobs));
}

function hasDeferredComponent(part: MessageSegment): boolean {
  return needsBridge(part, true) || part.children?.some(hasDeferredComponent) === true;
}

function directSavedImages(event: EventEnvelope | undefined): BlobRef[] {
  if (!event) return [];
  const segments = parseSegments(event.meta?.segments);
  if (segments.length) return segments.flatMap((part) => savedImage(part, event.blobs) ?? []);
  return (event.blobs ?? []).filter((blob) => blob.mime.startsWith('image/'));
}

/** 收到带权限的消息后，这个会话在多久内可以发图。 */
export const SCREENSHOT_GRANT_MS = 120_000;

/**
 * QQ 轮次里身份和发送的安全 TTL。正常靠 onTurnEnded / onRunPhase 清理；
 * 长工具链靠 touchTurn() 续期。过期后不再借 QQ 身份，也不回退到主人身份。
 */
export const QQ_TURN_TTL_MS = 2 * 60_000;

const MAX_PENDING_QQ_MESSAGES = 64;
const PENDING_MESSAGE_TIMEOUT_MS = 120_000;

/** 从 ISO 时间里取 HH:MM；取不到就返回 --:--。 */
function hhmm(iso: string | undefined): string {
  if (!iso) return '--:--';
  const m = /T(\d{2}:\d{2})/.exec(iso);
  return m?.[1] ?? '--:--';
}

/** 工具参数收敛成 [min, max] 的整数；不是数字就用默认值。 */
function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 一条消息最多 @ 多少人，避免误触发整群。 */
export const MENTIONS_MAX = 10;

/**
 * 解析 `at` 参数。只接受 QQ 号（数字）或 "all"；"all" 需要配置允许。
 * 返回错误原因而不是抛错。
 */
function parseMentions(
  raw: unknown,
  allowAll: boolean,
  numericOnly: boolean,
): { ok: true; list: string[] } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, list: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'at 必须是平台用户 ID 数组，未发送。' };
  if (raw.length === 0) return { ok: true, list: [] };
  if (raw.length > MENTIONS_MAX) {
    return { ok: false, reason: `一条消息最多 @ ${MENTIONS_MAX} 人，未发送。` };
  }
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' && typeof item !== 'number') {
      return { ok: false, reason: 'at 里只能是平台用户 ID 或 "all"，未发送。' };
    }
    if (typeof item === 'number' && !Number.isSafeInteger(item)) {
      return { ok: false, reason: '长数字用户 ID 请用字符串填写，未发送。' };
    }
    const value = String(item).trim();
    if (value === 'all') {
      if (!allowAll) {
        return { ok: false, reason: '@全体成员没有开启：在配置里打开 worlds.astrbot.allowAtAll（面板暂无开关）。' };
      }
      list.push('all');
      continue;
    }
    if (numericOnly ? !/^\d{5,20}$/.test(value) : !/^[^\s\u0000-\u001f\u007f<>]{1,160}$/u.test(value)) {
      return { ok: false, reason: numericOnly ? 'QQ 成员 ID 只接受数字。' : 'at 必须使用当前平台的原生成员 ID。' };
    }
    list.push(value);
  }
  // @全体 已覆盖所有人，再列其他人没有意义。
  return { ok: true, list: list.includes('all') ? ['all'] : [...new Set(list)] };
}

export interface AstrbotWorldOptions {
  /** `worlds.astrbot` 的活引用：热改的键现读即生效。 */
  cfg: AstrbotConfigSection;
  timezone: string;
  storeBridgeToken?: (value: string) => void;
  saveConnection?: (patch: Partial<AstrbotConfigSection>) => void;
  verifyScreenshot?: (handle: string, ctx: ToolCallContext, since: number) => Promise<boolean>;
  restart?: (mode?: BridgeMode) => Promise<void>;
  /** 本次重新挂载应声明的工具；连接和调用仍需通过桥端校验。 */
  mountToolMode?: BridgeMode;
  /** 测试用：换掉真实驱动。 */
  driver?: BridgeDriver;
  /** WebSocket 握手超时；0 表示不设。 */
  handshakeTimeoutMs?: number;
}

/** 全部工具的声明；`describe` 与 `tools()` 都取这一份。 */
export const ASTRBOT_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'astrbot_send_message',
    description:
      'Send a message into an authorized conversation through its AstrBot instance. ' +
      'Use this tool when the current external message came from the AstrBot bridge, regardless of its platform. ' +
      'Local chat, pets and other Worlds keep their own reply tools. ' +
      'In an AstrBot turn you may omit conv_id to reply to that turn’s conversation. Outside an AstrBot turn ' +
      'desktop chat may send with a separate AstrBot grant, but only with ' +
      'an explicit conv_id or reply_to, and only to a conversation the bridge has already seen. ' +
      'Text, an image, or both. Set voice=true to speak a short text reply out loud ' +
      '(TTS; falls back to text if the bridge has no TTS). ' +
      'In groups or channels, at takes member IDs on that platform (max 10); at=["all"] is QQ-only and works only ' +
      'when worlds.astrbot.allowAtAll is on in the config (there is no panel toggle yet), ' +
      'and is ignored in private chats.',
    tags: ['speak'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: {
          type: 'string',
          description: 'Text for the chat recipient. Keep desktop-pet performance cues such as 【shy】 or <dance> in desktop-pet tool calls. Quote them literally if the conversation is about the markup itself.',
        },
        voice: {
          type: 'boolean',
          description:
            'Send the text as a voice message instead of a text bubble. Use it for short, ' +
            'spoken-style replies (roughly one or two sentences); long text stays text.',
        },
        image: {
          type: 'string',
          description:
            'A log: attachment handle to send as an image, for example the one printed as ' +
            '[blob log:abcdef12.jpg image/jpeg] in a pet_cua_screenshot receipt. ' +
            'Only when the person who asked has screenshot permission.',
        },
        conv_kind: {
          type: 'string',
          enum: ['group', 'private'],
          description: 'Conversation kind. Defaults to the conversation of this AstrBot turn.',
        },
        conv_id: {
          type: 'string',
          description: 'Use the full AstrBot UMO for an explicit destination. Defaults to the current conversation.',
        },
        reply_to: {
          type: 'string',
          description: 'Optional bridge message id to quote as a reply.',
        },
        at: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 10,
          description:
            'Group or channel only. Platform user IDs, for example ["123456789"]; QQ "all" mentions ' +
            'everyone when worlds.astrbot.allowAtAll is on (no panel toggle yet). Ignored in private chats.',
        },
        faces: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 1000 },
          maxItems: 5,
          description: 'Optional QQ native yellow face IDs (0-1000) to include in the same message bubble.',
        },
      },
      required: [],
    },
  },
  {
    name: 'astrbot_status',
    description:
      'Report the AstrBot bridge connection state, which channel the current turn came from, ' +
      'voice availability, and the AstrBot conversations seen in this session. ' +
      'Call it when you are unsure whether this turn came from AstrBot.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
  },
  {
    name: 'astrbot_read_history',
    description:
      'Read AstrBot messages this bot has seen in the authorized conversation, or those ' +
      'containing a keyword. Use it when someone refers to something said earlier.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        keyword: {
          type: 'string',
          description: 'Only messages containing this text (case-insensitive). Leave out to read the latest.',
        },
        limit: { type: 'integer', description: 'How many messages, default 20, at most 100.' },
        context: {
          type: 'integer',
          description: 'With keyword: how many messages around each hit, default 2.',
        },
        sender: { type: 'string', description: 'Only messages from this platform user ID.' },
        conv_kind: { type: 'string', enum: ['group', 'private'], description: 'Defaults to the latest conversation.' },
        conv_id: { type: 'string', description: 'Use the full AstrBot UMO for an explicit destination. Defaults to the current conversation.' },
      },
      required: [],
    },
  },
  {
    name: 'astrbot_read_message_component',
    description:
      'Read quoted or forwarded content and available original attachments in an observed AstrBot message. ' +
      'Use the message #id and the 1-based component number shown on the message. ' +
      'A nested path such as [2,3] selects the third entry of the second component. ' +
      'Available media in a selected quote or forward is retrieved by default. If only entries are returned, ' +
      'read the matching nested path to obtain the media or the reason it could not be fetched. ' +
      'To retrieve the original QQ voice file, select its exact component and set audio_file to true. ' +
      'Use the returned offset for more entries. In an AstrBot turn only the current conversation can be read, ' +
      'except in an authorized full-mode admin private turn.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message_id: { type: 'string', description: 'The observed outer AstrBot message ID, without #.' },
        path: {
          type: 'array', items: { type: 'integer', minimum: 1, maximum: 120 },
          minItems: 1, maxItems: 6, description: 'The component number and optional nested entry numbers.',
        },
        offset: { type: 'integer', minimum: 0, description: 'Page offset from the previous result.' },
        include_media: { type: 'boolean', description: 'Read available original attachments (default true). Set false for structure and text only.' },
        audio_file: { type: 'boolean', description: 'Fetch the selected voice component as a file, even if a transcript exists.' },
        conv_kind: { type: 'string', enum: ['group', 'private'] },
        conv_id: { type: 'string', description: 'Specify the QQ conversation (full UMO or unique group name) when reading outside the current conversation.' },
      },
      required: ['message_id', 'path'],
    },
  },
  {
    name: 'astrbot_react_message',
    description:
      'Add a QQ emoji reaction (emoji_like) to a specific message #id in an authorized QQ conversation without sending a text bubble.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message_id: { type: 'string', description: 'Target platform message ID, without #.' },
        emoji_id: { type: 'string', description: 'Numeric QQ face/emoji ID (e.g. "76" for thumbs-up, "66" for heart).' },
        conv_id: { type: 'string', description: 'Optional target UMO or unique group name when outside that conversation.' },
      },
      required: ['message_id', 'emoji_id'],
    },
  },
  {
    name: 'astrbot_recall_message',
    description:
      'Recall a message sent by Coo herself through this bridge within the last 2 minutes. Cannot recall other people’s messages.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message_id: { type: 'string', description: 'Optional platform message ID to recall; defaults to the last message Coo sent in that conversation.' },
        conv_id: { type: 'string', description: 'Optional target UMO or unique group name; defaults to the current conversation.' },
      },
      required: [],
    },
  },
];

/** `astrbot_call_tool` 的静态声明；describe 与实例共用这一份。 */
export const CALL_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'astrbot_call_tool',
  description:
    'Call one of the AstrBot tools enabled for this bridge, by name and with its own arguments. ' +
    'The list of available tools is in your environment prompt (astrbot.tools); if it looks stale, ' +
    'call astrbot_status. There are two identity paths: in a QQ turn the tool runs with the ' +
    'identity of the person whose message started this turn, so admin-only tools are refused ' +
    'when a group member is talking. In a Coo conversation turn, it runs as the configured ' +
    'AstrBot owner only after the bridge validates the connection token and the selected instance grant. Execution-class tools ' +
    'require explicit authorization, an administrator identity, and an authorized connection. ' +
    'When a tool fails or is refused, say so honestly and do not ' +
    'pretend it succeeded.',
  tags: ['act'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: {
        type: 'string',
        description: 'Tool name exactly as listed in astrbot.tools.',
      },
      instance_id: { type: 'string', description: 'Authorized AstrBot instance for desktop tools. Required when multiple instances grant access.' },
      args: {
        type: 'object',
        description: 'Arguments for that tool, following its own parameter description.',
        additionalProperties: true,
      },
    },
    required: ['name'],
  },
};

export class AstrbotWorld implements World {
  readonly id = 'astrbot';

  private opts: AstrbotWorldOptions;
  private host?: WorldHost;
  private driver?: BridgeDriver;
  private connected = false;
  private connectedAddress = '';
  private currentHistoryScope?: string;
  private switching = false;
  private admitting = 0;
  private admissionKey?: string | null;
  private readonly incoming: Array<{ message: BridgeMessage; key: string | null; done: (accepted: boolean) => void;
    timer: ReturnType<typeof setTimeout> }> = [];
  private conversationGeneration = 0;
  private readonly pendingQq = new Set<number>();
  private settledQqCursor = 0;
  private toolMode: BridgeMode;
  private toolsMounted = false;
  private refreshingTools = false;
  private toolRefreshError?: string;
  /** 见过的会话，按出现顺序；给环境提示词和状态工具用。 */
  private readonly convs = new Map<string, Conv>();
  /** 最后一条消息所在的会话；工具不指定会话时用它。 */
  private lastConv?: Conv;
  /** 会话 -> 可发图授权；绑定到给权限的那条消息，轮次结束即失效。 */
  private readonly shotGrants = new Map<string, { until: number; msgId: string }>();
  /** 发送时间戳，用于每分钟上限。 */
  /** 桥那边启用的工具；只在环境提示词里列出来，不注册成原生工具。 */
  private toolList: ToolInfo[] = [];
  /** 是否已经收到过第一份清单（区分「连上」和「清单变了」）。 */
  private toolsSeen = false;
  /** 这一轮真正投递出去的最后一条人话消息 id；工具调用用它说明「谁在说话」。 */
  private turnMsgId = '';
  /** 这一轮有没有投递过 QQ 事件；由 onEventsSettled 置位，onTurnEnded 清掉。 */
  private turnChannel?: 'qq';
  /** 同一批里出现多个 QQ 会话（比如私聊 + 群）：隐式发送会猜错，必须显式指定。 */
  private turnMultiConv = false;
  /** 最近见过的消息 id → 会话；reply_to 用它解析目标。 */
  private knownMsgConv = new Map<string, Conv | null>();
  /** 置位时刻；作为 onTurnEnded 万一没来时的兜底。 */
  private turnChannelAt = 0;
  private turnStartedAt = 0;
  /** 这一轮最后投递的 QQ 会话；状态工具用。 */
  private turnConv?: Conv;
  private turnIsAdminPrivate = false;
  /** 最近一条真正的人话消息；状态工具用来说清「最近一条从哪来」。 */
  private lastInbound?: { conv: Conv; sender: string; ts: string };

  constructor(opts: AstrbotWorldOptions) {
    this.opts = opts;
    this.toolMode = opts.mountToolMode ?? 'safe';
  }

  /**
   * 只报值，文案一律来自 ENV_PROMPT.md。
   * 前缀重建时会被反复调用，因此这里只读内存、不做 I/O。
   */
  envPromptVars(): Record<string, string> {
    const cfg = this.opts.cfg;

    const connection = !cfg.enabled
      ? '这个 World 当前是关闭的。'
      : this.connected
        ? '桥已连上。'
        : '桥未连上：消息收不到，也发不出去。';

    const safe = this.driver?.mode !== 'full';
    const scope = safe
      ? '仅接入已授权的主人私聊。只能回复本轮私聊和读取该私聊资料。'
      : '唤醒由 AstrBot 决定。每个实例有自己的会话范围和投递方式，发送与工具权限由 AstrBot 校验。';

    const owner = '发言者的身份以当前实例的原生消息为准。';
    // This prefix is shared. Scoped conversation and tool data come from the status tool.
    const tools = safe ? '当前没有完整模式的工具。' : '完整模式下用 astrbot_status 查询当前身份可用的工具。';

    return {
      'astrbot.connection': connection,
      'astrbot.scope': scope,
      'astrbot.self': '',
      'astrbot.owner': owner,
      'astrbot.conversations': '',
      'astrbot.lastConversation': '',
      'astrbot.tools': tools,
    };
  }

  tools(): ToolDef[] {
    const chat = [this.sendMessageTool(), this.historyTool(), this.readComponentTool()];
    if (this.driver) this.toolsMounted = true;
    const mode = this.opts.restart ? this.toolMode : this.driver?.mode;
    return mode === 'full' ? [...chat, this.statusTool(), this.reactMessageTool(), this.recallMessageTool(), this.callToolDef()] : chat;
  }

  private platformState() {
    return {
      version: EXTENSION_VERSION,
      enabled: this.opts.cfg.enabled !== false,
      connected: this.connected,
      platformRoutes: this.connected ? this.driver?.platformRoutes ?? null : null,
      ...(this.connected && this.driver?.health ? { health: this.driver.health, processing: this.queueBusy || !!this.turnChannel } : {}),
    };
  }

  /** 「连接」面板的只读状态；只报 World 自己知道的事，不替 AstrBot 报策略。 */
  private connectionState(): Record<string, unknown> {
    const cfg = this.opts.cfg;
    return {
      ...this.platformState(),
      mode: this.driver?.mode,
      modeKnown: !!this.driver?.modeRevision,
      instancePolicies: this.driver?.instancePolicies === true,
      modeSynced: this.connected && !!this.driver?.modeRevision,
      queuedReceiptSupported: this.connected && this.driver?.pendingDelivery === true,
      bridgeHistoryIdentified: this.connected && !!this.driver?.historyId,
      switching: this.switching || this.refreshingTools,
      modeApprovalPending: this.driver?.modeApprovalPending === true,
      connectionError: this.toolRefreshError ?? this.driver?.connectionError,
      ownerBound: this.driver?.ownerBound === true,
      wsUrl: cfg.wsUrl && !bridgeAddressError(cfg.wsUrl.trim()) ? cfg.wsUrl : '',
      activeWsUrl: this.connected ? this.connectedAddress : '',
      tokenSet: !!cfg.token,
      includeTime: cfg.includeTime !== false,
      channelHint: cfg.channelHint !== false,
      ownerTools: this.connected && this.driver?.ownerTools === true,
      desktopSend: this.connected && this.driver?.desktopSend === true,
      reconnectBaseMs: cfg.reconnectBaseMs ?? 1000,
      reconnectMaxMs: cfg.reconnectMaxMs ?? 30_000,
      self: this.driver?.self ?? null,
      owners: this.driver?.ownerIds.length ?? 0,
      tts: this.driver?.tts ?? { ready: false },
      tools: this.driver?.tools.length ?? 0,
      conversations: this.convs.size,
    };
  }

  webUi(): WorldWebUiDecl {
    return {
      config: [ASTRBOT_CONFIG_GROUP],
      panels: [
        {
          id: 'connection',
          title: '连接',
          description: '设置桥接地址、访问令牌和重连参数，查看连接状态。',
        },
        {
          id: 'platforms',
          title: '平台实例',
          description: '查看 AstrBot 上报的实例、接入模式和主人私聊绑定状态。',
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel === 'platforms' && method === 'state') return this.platformState();
        if (panel === 'connection') {
          if (method === 'probe') {
            if (!this.connected || !this.driver?.probe) throw new Error('当前桥不可用');
            return { elapsedMs: await this.driver.probe() };
          }
          if (method === 'state') return this.connectionState();
          if (method === 'save-connection') {
            const draft = args[0] as Record<string, unknown> | undefined;
            if (!draft || !this.opts.saveConnection) throw new Error('当前部署无法保存连接设置');
            const cfg = this.opts.cfg;
            const visibleUrl = bridgeEndpoint(cfg.wsUrl) ? cfg.wsUrl : '';
            if (draft.expectedUrl !== visibleUrl || draft.expectedTokenSet !== !!cfg.token) throw new Error('连接设置已经变化，请刷新后再保存');
            if (typeof draft.wsUrl !== 'string' || typeof draft.includeTime !== 'boolean' || typeof draft.channelHint !== 'boolean'
              || draft.token !== undefined && typeof draft.token !== 'string'
              || !Number.isInteger(draft.reconnectBaseMs) || !Number.isInteger(draft.reconnectMaxMs)) throw new Error('连接设置格式无效');
            const address = draft.wsUrl.trim();
            const endpoint = bridgeEndpoint(address);
            const canReuse = endpoint === bridgeEndpoint(cfg.wsUrl) && (cfg.tokenAddress === undefined || cfg.tokenAddress === endpoint);
            const token = typeof draft.token === 'string' ? draft.token.trim() : canReuse ? cfg.token : '';
            const issue = (address ? bridgeAddressError(address) : undefined) ?? bridgeCredentialError(address, token);
            if (issue) throw new Error(issue);
            const base = draft.reconnectBaseMs as number;
            const max = draft.reconnectMaxMs as number;
            if (base < 200 || base > 60_000 || max < 1000 || max > 600_000 || base > max) throw new Error('重连间隔超出范围');
            this.opts.saveConnection({ wsUrl: address, token, tokenAddress: endpoint,
              includeTime: draft.includeTime, channelHint: draft.channelHint, reconnectBaseMs: base, reconnectMaxMs: max });
            return { saved: true };
          }
          if (method === 'save-bridge-token') {
            if (typeof args[0] !== 'string') throw new Error('桥接令牌格式无效');
            if (!this.opts.storeBridgeToken) throw new Error('当前部署无法保存桥接令牌');
            const token = args[0].trim();
            const error = bridgeCredentialError('', token);
            if (error) throw new Error(error);
            this.opts.storeBridgeToken(token);
            return { saved: true };
          }
          if (method === 'reconnect') {
            if (this.opts.cfg.enabled === false || !this.opts.restart) throw new Error('AstrBot World 当前未启用');
            if (this.refreshingTools || this.switching || this.queueBusy || this.turnChannel) throw new Error('请等当前 QQ 处理结束后重连');
            await this.opts.restart();
            return { restarted: true };
          }
          if (method === 'switch-mode') {
            const mode = args[0];
            if ((mode !== 'full' && mode !== 'safe') || args[1] !== true) throw new Error('请先确认切换模式');
            await this.switchMode(mode);
            return this.connectionState();
          }
        }
        throw new Error(`没有这个方法：${panel}.${method}`);
      },
      promptDocs: [
        {
          key: 'worlds.astrbot.envPrompt',
          title: 'AstrBot · 环境提示词',
          description: '说明 AstrBot 的各个实例如何接入对话、唤醒和回复。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'astrbot.connection', description: '桥的连接状态。' },
            { name: 'astrbot.scope', description: '会话接入和权限的管理方式。' },
            { name: 'astrbot.self', description: '桥自报的 bot 名字，未连接时为空。' },
            { name: 'astrbot.owner', description: '桥上报的 AstrBot 管理员名单。' },
            { name: 'astrbot.conversations', description: '本次对话里见过的 AstrBot 会话。' },
            { name: 'astrbot.lastConversation', description: '最后一条消息所在的会话。' },
            { name: 'astrbot.tools', description: '桥那边启用的工具清单，没有时说明为空。' },
          ],
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.toolMode = this.opts.mountToolMode ?? 'safe';
    this.toolsMounted = false;
    this.refreshingTools = false;
    this.toolRefreshError = undefined;
    const cfg = this.opts.cfg;
    if (cfg.token && cfg.tokenAddress === undefined && bridgeEndpoint(cfg.wsUrl) && this.opts.saveConnection) {
      try { this.opts.saveConnection({ tokenAddress: bridgeEndpoint(cfg.wsUrl) }); }
      catch { host.log.warn('未能保存桥接令牌的地址绑定'); }
    }

    const driver =
      this.opts.driver ??
      new AstrbotBridgeDriver({
        wsUrl: cfg.wsUrl,
        token: cfg.tokenAddress === undefined || cfg.tokenAddress === bridgeEndpoint(cfg.wsUrl) ? cfg.token : '',
        getCapabilities: () => ({
          images: this.acceptsImages(host), message_segments: true, component_media: true,
          component_audio: true, component_files: true, message_delivery_ack: true, message_delivery_queue: true,
          multi_platform: true, instance_policies: true,
        }),
        requireModeSync: true,
        acceptMode: mode => this.acceptModeForMountedTools(mode),
        reconnectBaseMs: cfg.reconnectBaseMs,
        reconnectMaxMs: cfg.reconnectMaxMs,
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
        log: host.log,
      });
    this.driver = driver;
    this.connectedAddress = cfg.wsUrl;
    this.connected = driver.connected;

    driver.onState((connected) => {
      if (this.driver !== driver) return;
      if (!connected) this.invalidateQueue();
      else if (driver.modeRevision && this.connectedAddress && !bridgeAddressError(this.connectedAddress)) {
        this.updateHistoryScope(driver);
      }
      this.connected = connected;
      void this.pushState(connected);
    });
    driver.onMessage((msg) => {
      if (driver.modeRevision && !msg.notice) {
        if (!this.connected || this.switching
          || this.admitting + this.pendingQq.size + this.incoming.length >= MAX_PENDING_QQ_MESSAGES
          || (driver.mode === 'safe' && msg.conv.kind !== 'private')) return false;
        return this.enqueueMessage(msg, driver.pendingDelivery === true);
      }
      if (driver.mode !== 'safe') void this.onBridgeMessage(msg);
      return false;
    });
    // 桥会带上它记得的会话（含重启前恢复的），主动发送要靠这份清单。
    driver.onReady?.((convs) => {
      if (this.driver !== driver) return;
      if (!this.opts.driver || driver.modeRevision) this.updateHistoryScope(driver);
      for (const conv of convs) {
        if (conv.kind !== 'group' && conv.kind !== 'private') continue;
        if (!conv.id || !conv.umo) continue;
        this.rememberConv(conv);
      }
    });
    // 桥在握手后、以及配置变了都会重推这份清单。
    this.toolList = driver.tools;
    this.toolsSeen = false;
    driver.onTools((tools) => {
      if (driver.mode === 'safe' || !driver.connected) return;
      const before = this.toolList.map((t) => t.name).join(',');
      const first = !this.toolsSeen;
      this.toolList = tools;
      const after = tools.map((t) => t.name).join(',');
      host.log.info('可用工具清单更新', { count: tools.length });
      // 提示词是连接时的快照；第一次拿到清单（且非空）或清单变了，都推一条通知带进上下文。
      if ((first && tools.length > 0) || (!first && before !== after)) {
        const names = tools.length ? tools.map((t) => t.name).join('、') : '（空）';
        void host
          .pushEvent(
            {
              type: 'astrbot.notice',
              ts: nowIso(this.opts.timezone),
              source: this.id,
              origin: 'external',
              text: `[AstrBot] 可用工具：${names}`,
              senderKey: this.id,
              meta: { kind: 'tools' },
            },
            { deliver: false },
          )
          .catch((err: unknown) => {
            host.log.warn('工具清单通知投递失败', { error: String(err) });
          });
      }
      this.toolsSeen = true;
    });
    driver.onNotice((notice) => {
      if (driver.mode === 'safe') return;
      void host
        .pushEvent({
          type: 'astrbot.notice',
          ts: notice.ts ?? nowIso(this.opts.timezone),
          source: this.id,
          origin: 'external',
          text: `[AstrBot 通知] ${notice.text}`,
          senderKey: this.id,
          meta: notice.kind ? { kind: notice.kind } : undefined,
        }, { trigger: 'piggyback' })
        .catch((err: unknown) => {
          host.log.warn('通知事件投递失败', { error: String(err) });
        });
    });

    // Coo 会等 World.start 完成才启动本机会话。握手和重连由驱动在后台完成。
    void Promise.resolve().then(() => {
      if (this.driver === driver) return driver.start();
    }).catch(() => {
      if (this.driver === driver) host.log.warn('连接 AstrBot 桥失败');
    });
  }

  private updateHistoryScope(driver: BridgeDriver): void {
    const endpoint = bridgeEndpoint(this.connectedAddress);
    if (!endpoint) return;
    const scope = createHash('sha256').update(JSON.stringify([endpoint, driver.historyId ?? null])).digest('hex');
    if (this.currentHistoryScope && scope !== this.currentHistoryScope) {
      this.convs.clear();
      this.knownMsgConv.clear();
      this.lastConv = undefined;
      this.lastInbound = undefined;
    }
    this.currentHistoryScope = scope;
  }

  private acceptModeForMountedTools(mode: BridgeMode): boolean {
    const restart = this.opts.restart;
    if (!this.toolsMounted || !restart) {
      this.toolMode = mode;
      return true;
    }
    if (this.toolMode === mode) return true;
    if (!this.refreshingTools) {
      this.refreshingTools = true;
      this.toolRefreshError = undefined;
      const driver = this.driver;
      // 原版 Coo 在 World 挂载时重建主会话的工具表，保留已聊过的内容。
      void Promise.resolve().then(() => {
        if (this.driver === driver) return restart(mode);
      }).catch(() => {
        if (this.driver === driver) this.toolRefreshError = 'Coo 未能刷新桥接工具，请重新连接后再试。';
      }).finally(() => {
        if (this.driver === driver) this.refreshingTools = false;
      });
    }
    return false;
  }

  private async switchMode(mode: BridgeMode): Promise<void> {
    const driver = this.driver;
    if (driver?.instancePolicies) throw new Error("请在 AstrBot 的「实例接入」中切换实例模式");
    if (!driver?.changeMode || this.switching) throw new Error('桥未连接或正在切换');
    this.switching = true;
    try {
      if (this.queueBusy || this.turnChannel) throw new Error('Coo 正在处理 QQ 消息，请等这一轮结束');
      await driver.changeMode(mode);
      if (!driver.modeApprovalPending) this.invalidateQueue();
    } finally {
      this.switching = false;
      this.drainIncoming();
    }
  }

  private invalidateQueue(): void {
    const hadQqTurn = this.turnChannel === 'qq';
    this.conversationGeneration++;
    for (const item of this.incoming.splice(0)) {
      clearTimeout(item.timer);
      item.done(false);
    }
    this.admitting = 0;
    this.admissionKey = undefined;
    this.clearTurn();
    if (hadQqTurn) this.turnChannel = 'qq'; // Until idle, deny desktop fallback for the invalidated QQ turn.
    this.shotGrants.clear();
    for (const cursor of this.pendingQq) {
      void this.host?.withdrawPending?.(cursor).catch(() => {});
    }
    this.pendingQq.clear();
  }

  private get queueBusy(): boolean {
    return this.admissionKey !== undefined || this.incoming.length > 0;
  }

  private chatTrigger(message: BridgeMessage): 'debounce' | 'preempt' {
    return this.driver?.instancePolicies && this.driver.modeRevision && (message.conv.umo || message.umo)
      && !message.umoInvalid && !message.convMismatch && message.deliveryTrigger === 'preempt'
      ? 'preempt' : 'debounce';
  }

  private enqueueMessage(message: BridgeMessage, pendingDelivery: boolean): Promise<boolean> {
    const umo = (message.conv.umo || message.umo)?.trim();
    const sender = message.sender?.id?.trim();
    const key = this.driver?.instancePolicies && umo && sender && !message.umoInvalid && !message.convMismatch
      ? JSON.stringify([this.driver.modeRevision, umo, sender, this.chatTrigger(message)])
      : null;
    return new Promise(done => {
      const timer = setTimeout(() => {
        const at = this.incoming.findIndex(item => item.done === done);
        if (at >= 0) this.incoming.splice(at, 1);
        done(false);
        this.drainIncoming();
      }, pendingDelivery ? PENDING_MESSAGE_TIMEOUT_MS : 1500);
      this.incoming.push({ message, key, done, timer });
      this.drainIncoming();
    });
  }

  private drainIncoming(): void {
    if (this.switching || !this.connected) return;
    if (this.admitting === 0 && this.pendingQq.size === 0 && this.turnChannel !== 'qq') this.admissionKey = undefined;

    // Feed fragments from the same sender and conversation to Core's native
    // batching while preserving existing isolation between bridge replies.
    while (this.incoming.length > 0) {
      const next = this.incoming[0]!;
      if (this.admissionKey !== undefined && (this.admissionKey === null || this.admissionKey !== next.key)) return;
      if (this.admissionKey === undefined && this.turnChannel === 'qq') return;
      this.incoming.shift();
      clearTimeout(next.timer);
      this.admissionKey = next.key;
      const generation = this.conversationGeneration;
      this.admitting++;
      void this.onBridgeMessage(next.message).then(
        queued => next.done(queued === true),
        error => {
          next.done(false);
          this.host?.log.warn('AstrBot 消息处理失败', { error: String(error) });
        },
      ).finally(() => {
        if (generation !== this.conversationGeneration) return;
        this.admitting--;
        this.drainIncoming();
      });
    }
  }

  async stop(): Promise<void> {
    const driver = this.driver;
    this.driver = undefined;
    this.connected = false;
    this.invalidateQueue();
    if (driver) await driver.stop();
  }

  /**
   * Core 只通知本 World 自己产生的事件。本包只据此判断“这一轮有没有 QQ 人话”：
   * 有，才允许用 QQ 出口；纯 QQ 通知（撤回/入群/戳一戳）不能建立轮次。
   *
   * 其他来源的输入不出现在这个回调里，本包也不去猜：本地对话由各自的 World
   * 处理，QQ 出口只服务本包自己收到的消息。
   */
  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    for (const event of events) {
      if (Number.isSafeInteger(event.cursor)) {
        this.pendingQq.delete(event.cursor);
        this.settledQqCursor = Math.max(this.settledQqCursor, event.cursor);
      }
    }
    if (outcome !== 'delivered') {
      this.drainIncoming();
      return;
    }

    const qq = events.filter(e => e.source === this.id && e.origin === 'external'
      && e.type === 'astrbot.message');
    const human = qq.filter((e) => {
      const meta = e.meta as { notice?: boolean } | undefined;
      return meta?.notice !== true;
    });
    if (human.length === 0) return;
    if (human.some(e => e.meta?.bridgeGeneration !== undefined && e.meta.bridgeGeneration !== this.conversationGeneration)) {
      this.clearTurn();
      this.turnChannel = 'qq';
      this.turnMultiConv = true;
      return;
    }

    // 只有「人话」跨会话才算歧义；通知不该把回复目标带到别的群。
    const convKeys = new Set(
      human
        .map((e) => {
          const conv = convOfEvent(e);
          return conv ? conv.umo || `${conv.kind}:${conv.id}` : '';
        })
        .filter((key) => key !== ''),
    );
    const previousConv = this.turnChannel === 'qq' && this.turnConv;
    if (previousConv) convKeys.add(this.convKey(previousConv));
    this.turnMultiConv ||= convKeys.size > 1;

    const lastHuman = human[human.length - 1]!;
    const first = this.turnChannel !== 'qq';
    this.turnChannel = 'qq';
    this.turnChannelAt = Date.now();
    this.turnStartedAt = this.turnChannelAt;
    // 会话、消息 id、时间都只从人话取；通知不能当发送目标或工具身份。
    this.turnConv = convOfEvent(lastHuman);
    this.turnMsgId = String(lastHuman.meta?.message_id ?? '');
    const meta = lastHuman.meta as { isAdminPrivate?: boolean } | undefined;
    this.turnIsAdminPrivate = Boolean(
      this.turnConv?.kind === 'private' &&
      (typeof meta?.isAdminPrivate === 'boolean' ? meta.isAdminPrivate : false),
    );

    if (first) {
      const c = this.turnConv;
      this.host?.log.info('本轮 AstrBot 会话', {
        channel: c?.channel ?? 'qq',
        conv: c ? `${c.kind}:${c.id}` : 'unknown',
        events: human.length,
      });
    }
  }

  /** 清掉 QQ 轮次的全部状态；stop / 轮次结束都走这里。 */
  private clearTurn(): void {
    this.turnChannel = undefined;
    this.turnConv = undefined;
    this.turnIsAdminPrivate = false;
    this.turnMsgId = '';
    this.turnMultiConv = false;
    this.turnChannelAt = 0;
    this.turnStartedAt = 0;
  }

  /** 一轮结束：下一次只有非 QQ 输入时，QQ 出口就该关上。 */
  onTurnEnded(): void {
    this.clearTurn();
    queueMicrotask(() => this.drainIncoming());
  }

  /** 运行阶段回到 idle 时也清掉 QQ 轮次，避免下一轮复用上一轮的 QQ 出口。 */
  onRunPhase(phase: RunPhase): void {
    if (phase.state !== 'idle') return;
    this.clearTurn();
    queueMicrotask(() => this.drainIncoming());
  }

  /** 这一轮是不是 QQ 轮次；onTurnEnded 万一没来，短 TTL 后自动失效。 */
  private qqTurnActive(): boolean {
    if (this.turnChannel !== 'qq') return false;
    return Date.now() - this.turnChannelAt < QQ_TURN_TTL_MS;
  }

  private ownerActor(driver: BridgeDriver): ToolActor | undefined {
    return driver.mode === 'full' && driver.ownerTools === true ? { kind: 'desktop' } : undefined;
  }

  /** 这一轮建立过 QQ 轮次但已经超过安全 TTL。 */
  private turnExpired(): boolean {
    if (this.turnChannel !== 'qq') return false;
    return Date.now() - this.turnChannelAt >= QQ_TURN_TTL_MS;
  }

  /**
   * 工具/发送开始时若这一轮仍然有效，就把 TTL 起点推到现在。
   * 过期轮次不会被复活。
   */

  private canCrossConversationInTurn(): boolean {
    return this.qqTurnActive() && this.turnIsAdminPrivate && this.modeFor(this.turnConv) === 'full';
  }

  private touchTurn(): void {
    if (this.qqTurnActive()) this.turnChannelAt = Date.now();
  }

  /** 当前端点的模型能不能直接读图；读不了就让桥只发文字描述。 */
  private acceptsImages(host: WorldHost): boolean {
    try {
      return host.modelFacts.accepts('image/jpeg') || host.modelFacts.accepts('image/png');
    } catch {
      return false;
    }
  }

  private attachStoredQuoteImages(host: WorldHost, msg: BridgeMessage, blobs: BlobInput[]): void {
    if (!msg.quoteImageHistory || !this.acceptsImages(host)) return;
    const reused = new Map<string, number>();
    for (const part of msg.segments ?? []) {
      if (part.type !== 'reply' || !part.fields.id || part.fields.id === msg.id) continue;
      const children = part.children ?? [];
      const imageParts = children.filter((child) => child.type === 'image');
      if (imageParts.some((child) => imageAttachmentIndex(child) !== undefined)) continue;
      const original = findMessage(host.store, msg.conv, part.fields.id);
      if (original && convOfEvent(original)?.umo !== msg.conv.umo) continue;
      const archived = directSavedImages(original).filter((blob) => host.blob(blob.handle));
      for (const [slot, blob] of archived.entries()) {
        let index = reused.get(blob.handle);
        if (index === undefined) {
          if (blobs.length >= INBOUND_IMAGE_LIMIT) break;
          index = blobs.length;
          blobs.push({ handle: blob.handle, fallbackText: '[QQ 引用图片]' });
          reused.set(blob.handle, index);
        }
        const image = imageParts.length === archived.length ? imageParts[slot] : undefined;
        const fields = { attachment: String(index), text: '[图片：引用原图]', media_state: 'attached' };
        if (image) Object.assign(image.fields, fields);
        else children.push({ type: 'image', fields });
      }
      if (children.length) part.children = children;
    }
  }

  /** 桥送来一条消息：按配置的范围决定要不要投递，投递时把事实写清楚。 */
  private async onBridgeMessage(msg: BridgeMessage): Promise<boolean | undefined> {
    const host = this.host;
    if (!host) return;
    if (!this.opts.cfg.enabled) return;

    if (!msg.conv.umo && msg.umo) msg.conv.umo = msg.umo;
    const channel = msg.channel ?? msg.conv.channel ?? 'qq';
    if (channel !== 'qq') {
      if (!msg.conv.umo || msg.umoInvalid || msg.convMismatch) return false;
      msg.conv.channel = channel;
    }
    if (this.currentHistoryScope) msg.conv.historyScope = this.currentHistoryScope;
    if (msg.convMismatch) {
      this.host?.log.warn('AstrBot 帧 UMO 与 conv 不一致，已按 UMO 处理', {
        umo: msg.umo,
        conv: msg.conv,
      });
    }
    this.rememberConv(msg.conv);
    if (msg.id) {
      const key = String(msg.id);
      const current = this.knownMsgConv.get(key);
      this.knownMsgConv.set(key, current === null || (current && this.convKey(current) !== this.convKey(msg.conv)) ? null : msg.conv);
      while (this.knownMsgConv.size > 200) {
        const oldest = this.knownMsgConv.keys().next().value;
        if (oldest === undefined) break;
        this.knownMsgConv.delete(oldest);
      }
    }
    const isPrivate = msg.conv.kind === 'private';
    const isNotice = msg.notice === true;
    // 管理员（= 主人）说话才给发图授权；别人一说话就撤销，不给顶替的机会。
    // 通知不是人说的话，不能拿它撤销授权。
    if (!isNotice) {
      if (msg.canScreenshot) {
        this.grantScreenshot(msg.conv, msg.id);
      } else {
        this.shotGrants.delete(this.convKey(msg.conv));
      }
    }

    const blobs = imageBlobs(msg.images);
    if (!isNotice) this.attachStoredQuoteImages(host, msg, blobs);

    const body = (msg.segments?.length ? renderSegmentLine(msg.segments) : '').trim() || msg.text.trim();
    // 桥会把非文字消息转成占位文字；真空的丢掉。
    if (!body) return;

    const mentioned = !isNotice && msg.mentioned === true;

    // 只有真的投递出去的人话才更新「默认会话」和「最近收到」。
    // 通知、以及被 mode 过滤掉的群消息不能改默认回复目标。
    if (!isNotice) {
      this.lastConv = msg.conv;
      this.lastInbound = {
        conv: msg.conv,
        sender: msg.sender?.name?.trim() || msg.sender?.id || '某人',
        ts: msg.ts ?? nowIso(this.opts.timezone),
      };
    }

    const senderName = msg.sender?.name?.trim() || '某人';
    const senderId = (msg.sender?.id ?? '').trim();
    const cachedName = this.convs.get(this.convKey(msg.conv))?.name;
    const convName = msg.conv.name || cachedName || msg.conv.id;
    // 主人与管理员分开：owner 是「谁属于这个 bot」，role=admin 只是工具权限。
    const isOwner = msg.owner === true;
    // 渠道放在行首，和 qq-final 的【QQ群 …】对齐：不用读上下文就知道这条从哪来。
    const tags: string[] = [];
    const service = this.channelName(channel);
    if (senderId) tags.push(`${service}:${senderId}`);
    if (isOwner && !isNotice) tags.push('主人');
    if (mentioned) tags.push('@你');
    const clock = this.opts.cfg.includeTime === false ? '' : hhmm(msg.ts);
    const label = channel === 'qq' ? (isPrivate ? 'QQ私聊' : 'QQ群 ' + convName)
      : service + (isPrivate ? ' 私聊' : (channel === 'discord' ? ' 频道 ' : ' 群或频道 ') + convName);
    const head = `【${label}${clock ? ` ${clock}` : ''}】`;
    const idPart = msg.id ? `#${msg.id} ` : '';
    const senderTag = tags.length ? `(${tags.join(', ')})` : '';
    // 通知类没有「谁在说话」，只记一条事实；撤回时补上被撤回的原文。
    let noticeBody = body;
    if (isNotice && msg.ref) {
      const recalled = this.findMessageBody(host, msg.conv, msg.ref);
      if (recalled) noticeBody = `${body}（原文：${recalled}）`;
    }
    const channelHint =
      !isNotice && this.opts.cfg.channelHint !== false
        ? `\n（回复这条 ${service} 消息用 astrbot_send_message）`
        : '';
    const line = isNotice
      ? `${head}${noticeBody}`
      : `${head}${idPart}${senderName}${senderTag}：${body}${channelHint}`;

    const generation = this.conversationGeneration;
    const input: QqEvent = {
          type: 'astrbot.message',
          ts: msg.ts ?? nowIso(this.opts.timezone),
          source: this.id,
          origin: 'external',
          text: line,
          senderKey: this.driver?.instancePolicies
              ? JSON.stringify([msg.conv.umo?.split(':', 1)[0], senderId || senderName])
              : channel !== 'qq'
                ? (msg.conv.umo?.split(':', 1)[0] || channel) + ':' + (senderId || senderName)
                : msg.sender?.id ?? senderName,
          ...(blobs.length > 0 ? { blobs } : {}),
          meta: {
            channel,
            ...(senderId ? { platformSenderId: senderId } : {}),
            bridgeGeneration: generation,
            ...(msg.conv.historyScope ? { bridgeHistoryScope: msg.conv.historyScope } : {}),
            ...(msg.conv.umo || msg.umo ? { umo: msg.conv.umo ?? msg.umo } : {}),
            conv: {
              ...(msg.conv.umo || msg.umo ? { umo: msg.conv.umo ?? msg.umo } : {}),
              kind: msg.conv.kind,
              id: msg.conv.id,
              name: msg.conv.name,
            },
            message_id: msg.id,
            ...(isNotice ? {} : { body }),
            mentioned,
            owner: isOwner,
            isAdminPrivate: msg.isAdminPrivate === true,
            notice: isNotice,
            ...(msg.imageErrors ? { image_errors: msg.imageErrors } : {}),
            ...(msg.segments?.length ? { segments: msg.segments } : {}),
          },
        };

    const trigger = isNotice ? 'piggyback' : this.chatTrigger(msg);
    return await host.pushEvent(
        input,
        { trigger },
      ).then(async (event) => {
        if (isNotice || event.contextDelivery === 'archive-only') return false;
        if (event.cursor > this.settledQqCursor) {
          if (generation !== this.conversationGeneration) {
            await host.withdrawPending?.(event.cursor);
            return false;
          }
          this.pendingQq.add(event.cursor);
        }
        return true;
      })
      .catch((err: unknown) => {
        host.log.warn('消息事件投递失败', { error: String(err) });
        return false;
      });
  }

  /** 在最近的事件里找某条消息的正文，用来给撤回补原文。 */
  private findMessageBody(host: WorldHost, conv: Conv, ref: string): string {
    const recent = host.store.range({ source: this.id, origin: 'external', limit: 300 });
    for (let i = recent.length - 1; i >= 0; i--) {
      const event = recent[i];
      if (!event || event.type !== 'astrbot.message') continue;
      const c = convOfEvent(event);
      if (!c) continue;
      if (conv.historyScope !== undefined && c.historyScope !== conv.historyScope) continue;
      const same = c.umo && conv.umo ? c.umo === conv.umo : c.kind === conv.kind && c.id === conv.id;
      if (!same) continue;
      if (String(event.meta?.message_id ?? '') !== ref) continue;
      const body = event.meta?.body;
      if (typeof body === 'string' && body) {
        return body.length > 60 ? `${body.slice(0, 60)}…` : body;
      }
    }
    return '';
  }

  /** 会话在 World 内部的唯一键：优先 UMO，旧帧退回 kind:id。 */
  private convKey(conv: Conv): string {
    return conv.umo?.trim() || `${conv.kind}:${conv.id}`;
  }

  /** 记住见过的会话，上限 50 条，避免长期运行后无限增长。 */
  private rememberConv(conv: Conv): void {
    const key = this.convKey(conv);
    if (this.convs.has(key)) {
      // 重新插入以维持「最近」顺序
      this.convs.delete(key);
    }
    this.convs.set(key, conv);
    while (this.convs.size > 50) {
      const oldest = this.convs.keys().next();
      if (oldest.done) break;
      this.convs.delete(oldest.value);
    }
  }

  private async pushState(connected: boolean): Promise<void> {
    const host = this.host;
    if (!host) return;
    await host
      .pushEvent({
        type: connected ? 'astrbot.connected' : 'astrbot.disconnected',
        ts: nowIso(this.opts.timezone),
        source: this.id,
        origin: 'internal',
        text: connected
          ? '与 AstrBot 的桥已连上，已获授权的平台实例可以收发消息。'
          : '与 AstrBot 的桥断开了，正在重连。',
        senderKey: this.id,
      }, { deliver: false })
      .catch((err: unknown) => {
        host.log.warn('连接状态事件投递失败', { error: String(err) });
      });
  }

  private callToolDef(): ToolDef {
    return {
      ...CALL_TOOL_DECL,
      handler: async (raw, ctx) => {
        if (this.switching || this.modeFor(this.qqTurnActive() ? this.turnConv : undefined) === 'safe' || this.turnMultiConv || (this.queueBusy && !this.qqTurnActive())) {
          return { text: '当前模式或消息范围不允许调用通用 AstrBot 工具。', failed: true };
        }
        const name = typeof raw.name === 'string' ? raw.name.trim() : '';
        if (!name) return { text: '没有给工具名。', failed: true };
        const args =
          raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args)
            ? (raw.args as Record<string, unknown>)
            : {};
        const driver = this.driver;
        if (!driver || !driver.connected) {
          return { text: '与 AstrBot 桥的连接未建立，工具没有执行。', failed: true };
        }
        // QQ 轮次用触发这一轮的人话消息；Coo 对话轮次用 AstrBot 授权的主人身份。
        // 过期的 QQ 轮次直接拒绝，不借上一条 QQ 消息，也不回退 owner。
        let turn = '';
        let actor: ToolActor | undefined;
        const instance = typeof raw.instance_id === 'string' ? raw.instance_id.trim() : '';
        const startedActive = this.qqTurnActive();
        if (startedActive) {
          if (!this.turnMsgId) {
            return {
              text: '这一轮没有可执行工具的人话消息（只有 QQ 通知），工具没有执行。',
              failed: true,
            };
          }
          if (instance && instance !== this.turnConv?.umo?.split(':', 1)[0]) {
            return { text: '平台轮次只可使用当前机器人实例的工具身份。', failed: true };
          }
          // 长工具链靠这里续期；调用返回后再补一次，见下方。
          this.touchTurn();
          turn = this.turnMsgId;
        } else if (this.turnExpired()) {
          return {
            text: '本轮 QQ 消息已过期，不能借主人身份，工具没有执行；等 QQ 那边有人说话再试。',
            failed: true,
          };
        } else {
          actor = this.ownerActor(driver);
          if (!actor) {
            return { text: '请在 AstrBot 管理页授权对应实例的桌面主人工具。', failed: true };
          }
        }
        const target = startedActive ? undefined : instance || undefined;
        if (target && !driver.platformRoutes?.some(route => route.id === target && route.desktopOwner === true)) {
          return { text: '没有已授权的桌面执行实例，请在 AstrBot 中核对该实例的主人工具权限。', failed: true };
        }
        const generation = this.conversationGeneration;
        const res = await driver.callTool(name, args, turn, actor, this.turnConv?.umo, target);
        if (res.ok && (generation !== this.conversationGeneration || driver !== this.driver || ctx.signal?.aborted)) {
          return { text: '工具已回执，原调用的桥接上下文已失效。', failed: true };
        }
        // 调用开始时还 active：工具耗时再长也不把它误判成过期（过期轮次不复活）。
        if (startedActive) this.turnChannelAt = Date.now();
        if (res.uncertain) return { text: `工具 ${name} 的结果未确认，可能已执行，请先核对结果。`, failed: true };
        if (!res.ok) {
          // T-004：桥把中文说明放 note、稳定错误码放 error；优先说人话，code 附在括号里。
          const note = res.note;
          const reason = note || res.error || '未知原因';
          const code = note && res.error && res.error !== note ? `（${res.error}）` : '';
          return { text: `工具 ${name} 没有执行：${reason}${code}`, failed: true };
        }
        const qqMaterial = name === 'cortico_read_message_component';
        const media = qqMaterial && args.include_media !== false;
        const blobs = media ? componentBlobs(res) : [];
        const text = (media ? componentResultText(res, this.host) : res.result)?.trim() || `工具 ${name} 执行完了，没有返回文字。`;
        return this.externalRead(ctx, text, this.turnConv, blobs, qqMaterial ? 'qq' : 'astrbot-tool');
      },
    };
  }

  private sendMessageTool(): ToolDef {
    return {
      ...ASTRBOT_TOOL_DECLS[0],
      handler: async (args, ctx) => {
        if (this.switching || this.turnMultiConv || (this.queueBusy && !this.qqTurnActive())) {
          return { text: this.turnMultiConv ? '本轮包含多个 QQ 会话，请按原会话重试。' : '本轮没有可用的 QQ 发送授权。', failed: true };
        }
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        const handle = typeof args.image === 'string' ? args.image.trim() : '';
        const voice = args.voice === true;
        let faces: number[] = [];
        if (args.faces !== undefined && args.faces !== null) {
          if (!Array.isArray(args.faces) || args.faces.length > 5 || args.faces.some(f => typeof f !== 'number' || !Number.isInteger(f) || f < 0 || f > 1000)) {
            return { text: 'faces 必须是最多 5 个 0–1000 的 QQ 表情 ID 整数数组，未发送。', failed: true };
          }
          faces = [...args.faces];
        }
        if (!text && !handle && faces.length === 0) return { text: '没有正文也没有图片（或原生表情），未发送。', failed: true };
        if (voice && !text) return { text: '语音需要正文，未发送。', failed: true };
        if (voice && (handle || faces.length > 0)) return { text: '语音不能与图片或原生表情放在同一条消息，未发送。', failed: true };

        // 目标：QQ 轮次可以省略，回触发会话；其他轮次必须显式指定。
        const explicitTarget = (args.conv_id != null && args.conv_id !== '')
          || (typeof args.reply_to === 'string' && args.reply_to.trim() !== '');

        // 渠道校验：
        // - QQ 轮次：可以隐式回触发会话；
        // - 非 QQ 轮次：只有配置了主人 QQ，且目标是桥见过的会话，才允许主动发送。
        const qqTurn = this.qqTurnActive();
        const safe = this.modeFor(qqTurn ? this.turnConv : undefined) === 'safe';
        if (safe && (!qqTurn || this.turnConv?.kind !== 'private' || handle)) {
          return { text: '安全模式只允许向当前主人私聊回复文字或语音。', failed: true };
        }
        if (!qqTurn) {
          if (this.turnExpired()) {
            return {
              text: '本轮 QQ 消息已过期，QQ 出口已关闭；等 QQ 那边有人说话再回。',
              failed: true,
            };
          }
          if (!explicitTarget) {
            return {
              text: '这一轮不是 QQ 消息。要主动发 QQ，必须用 conv_id 或 reply_to 指定目标会话。',
              failed: true,
            };
          }

        }

        const driver = this.driver;
        if (!driver || !driver.connected) {
          return { text: '与 AstrBot 桥的连接未建立，消息没有发出。', failed: true };
        }
        if (!qqTurn && !driver.desktopSend) {
          return { text: '请在 AstrBot 管理页授权桌面主动发送和目标会话。', failed: true };
        }

        // 发送必须是桥见过的会话：没有 UMO 的显式目标先拒绝，别让桥回误导性的 missing_umo。
        const crossAllowed = this.canCrossConversationInTurn();
        const picked = this.pickConv(args, { requireUmo: true, bound: qqTurn && !crossAllowed ? this.turnConv : undefined, fallbackConv: qqTurn ? this.turnConv : undefined });
        if (picked.error) {
          this.host?.log.warn('QQ 出口被拒：会话参数不合法或桥没见过该会话', { error: picked.error });
          return { text: picked.error, failed: true };
        }
        const conv = picked.conv;
        if (!conv) {
          return {
            text: !qqTurn
              ? '主动发送必须指定目标会话：用 conv_id（群号或 QQ 号）或 reply_to。'
              : this.turnMultiConv
                ? '这一轮有多个 QQ 会话（私聊和群）。请用 conv_id 或 reply_to 指定回哪个，不要猜。'
                : '还不知道发到哪个会话：没有指定 conv_id，也还没有收到过消息。',
            failed: true,
          };
        }

        const route = driver.platformRoutes?.find(route => route.id === conv.umo?.split(':', 1)[0]);
        if (route?.replyTextOnly && (voice || handle || faces.length > 0 || Array.isArray(args.at) && args.at.length > 0)) {
          return { text: '该实例支持原会话文字回复。请发文字。', failed: true };
        }
        if (conv.channel && conv.channel !== 'qq' && Array.isArray(args.at) && args.at.includes('all')) {
          return { text: '该平台只允许点名具体成员。', failed: true };
        }
        const at = parseMentions(args.at, this.opts.cfg.allowAtAll === true, !conv.channel || conv.channel === 'qq');
        if (!at.ok) return { text: at.reason, failed: true };
        if (voice && at.list.length > 0) {
          return { text: '语音和 @ 不能是同一条消息，未发送。', failed: true };
        }
        // @ 只在群里有效；私聊里忽略并说明，不因此整条失败。
        const mention = conv.kind === 'group' ? at.list : [];
        const atNote = conv.kind !== 'group' && at.list.length > 0 ? '（私聊里 @ 不生效，已忽略）' : '';

        let image: OutgoingImage | undefined;
        if (handle) {
          const blob = this.host?.blob(handle) ?? null;
          if (!blob) return { text: '找不到附件，或这份附件已经被清理。', failed: true };
          if (!blob.mime.startsWith('image/')) return { text: '附件不是图片。', failed: true };
          const grantConv = qqTurn && this.turnConv ? this.turnConv : conv;
          const allowCrossSticker = !qqTurn || crossAllowed;
          const isObservedChatSticker = this.modeFor(conv) === 'full' && Boolean(
            this.host?.store.range({ source: this.id, origin: 'external', limit: 1000 }).some(event => {
              const source = convOfEvent(event);
              const sameOrCross = allowCrossSticker || source?.umo === conv.umo;
              return sameOrCross
                && source?.historyScope === this.currentHistoryScope
                && event.blobs?.some(b => b.handle === handle && b.mime.startsWith('image/'));
            })
          );
          if (!isObservedChatSticker) {
            if (!this.mayScreenshot(grantConv)) {
              return {
                text: '这条消息没有桌面截图发图权限：请先调 pet_cua_screenshot 拿到本轮截图，或使用本会话已收到的表情包图片。',
                failed: true,
              };
            }
            const turn = this.turnMsgId;
            const generation = this.conversationGeneration;
            if (!(await this.opts.verifyScreenshot?.(handle, ctx, this.turnStartedAt))) {
              return { text: '请使用本会话已收到的表情包图片，或先调用 pet_cua_screenshot 并用本轮截图回执。', failed: true };
            }
            if (generation !== this.conversationGeneration || turn !== this.turnMsgId || !this.mayScreenshot(grantConv)
              || driver !== this.driver || ctx.signal?.aborted) {
              return { text: '图像授权已失效。', failed: true };
            }
          }
          if (blob.bytes.byteLength > MAX_IMAGE_BYTES) {
            return {
              text: `图片太大（${Math.round(blob.bytes.byteLength / 1024)}KB），没有发出。`,
              failed: true,
            };
          }
          image = {
            mime: blob.mime,
            base64: Buffer.from(blob.bytes).toString('base64'),
            ...(isObservedChatSticker && !this.mayScreenshot(grantConv) ? { source: 'chat_sticker' as const } : {}),
          };
        }

        const replyTo = typeof args.reply_to === 'string' && args.reply_to !== '' ? args.reply_to : undefined;
        this.touchTurn();
        const actor: ToolActor | undefined = qqTurn ? undefined : { kind: 'desktop' };
        const isCrossTurn = qqTurn && this.turnConv?.umo && conv.umo && this.turnConv.umo !== conv.umo;
        const result = await driver.send(conv, text, replyTo, image, voice, mention, {
          turn: qqTurn ? this.turnMsgId : '',
          actor,
          ...(isCrossTurn ? { originUmo: this.turnConv?.umo } : {}),
          ...(faces.length > 0 ? { faces } : {}),
        });
        // 发送本身耗时不该把这一轮挤到过期；开始时就 active 才续期。
        if (qqTurn) this.turnChannelAt = Date.now();
        const where = conv.kind === 'group'
          ? `${conv.channel === 'discord' ? '频道' : '群'}「${conv.name ?? conv.id}」`
          : '私聊';
        if (!result.ok) {
          // T-004：桥把中文说明放 note、稳定错误码放 error；优先说人话，code 附在括号里。
          const reason = result.note || result.error || '未知原因';
          const code = result.note && result.error && result.error !== result.note ? `（${result.error}）` : '';
          const lead = result.uncertain ? '没有确认发出' : '没有发出';
          const hint = result.uncertain
            ? '；这条可能已经发出，先确认再决定要不要重试，不要直接重发'
            : '';
          return { text: `${lead}：${reason}${code}${hint}`, failed: true };
        }
        const what = result.voice
          ? image
            ? '已把语音和图片发到'
            : '已用语音发到'
          : image
            ? '已把图片发到'
            : '已发到';
        const note = result.note ? `（${result.note}）` : '';
        const atPart = mention.length > 0
          ? `，@了 ${mention.includes('all') ? '全体成员' : `${mention.length} 人`}`
          : '';
        return { text: `${what}${where}${atPart}。${note}${atNote}` };
      },
    };
  }

  /**
   * 工具参数里的会话；发送只认当前轮，历史允许回退 lastConv。
   * `conv_id` 接受字符串或数字（数字不能转成字符串丢掉精度）；其他类型明确失败。
   * `requireUmo` 只给发送用：显式目标必须是桥见过的、带 UMO 的会话。
   * 返回错误而不是抛错，两个调用点的失败文案不同。
   */
  private pickConv(
    args: Record<string, unknown>,
    opts: { requireUmo?: boolean; bound?: Conv; fallbackConv?: Conv } = {},
  ): { conv?: Conv; error?: string } {
    const idArg = args.conv_id;
    let id = '';
    if (typeof idArg === 'string') {
      id = idArg.trim();
    } else if (typeof idArg === 'number') {
      if (!Number.isSafeInteger(idArg)) return { error: '长数字会话 ID 请用字符串填写。' };
      id = String(idArg);
    } else if (idArg !== undefined && idArg !== null) {
      return { error: 'conv_id 必须是字符串或数字，未发送。' };
    }

    const bound = opts.bound;
    if (bound) {
      if (opts.requireUmo && !bound.umo) return { error: '桥还没见过这个会话（没有 UMO）。' };
      if (id && id !== bound.id && id !== bound.umo || args.conv_kind && args.conv_kind !== bound.kind) {
        return { error: '只能操作当前 ' + this.channelName(bound.channel) + ' 会话。' };
      }
      return { conv: bound };
    }

    if (id !== '') {
      const kindArg = args.conv_kind;
      if (
        kindArg !== undefined &&
        kindArg !== null &&
        kindArg !== '' &&
        kindArg !== 'group' &&
        kindArg !== 'private'
      ) {
        return { error: `conv_kind 只能是 group 或 private，收到 ${String(kindArg)}，未发送。` };
      }
      const known = [...this.convs.values()].filter(c => c.umo && (c.id === id || c.umo === id) && (!kindArg || c.kind === kindArg));
      if (known.length === 1) return { conv: known[0] };
      if (known.length > 1) return { error: '多个平台有同一会话号，请指定完整 UMO。' };
      const byName = [...this.convs.values()].filter(c => c.umo && c.name && c.name.trim() === id && (!kindArg || c.kind === kindArg));
      if (byName.length === 1) return { conv: byName[0] };
      if (byName.length > 1) {
        return { error: `有多个同名会话「${id}」，请改用完整 UMO：${byName.map(c => c.umo).join('、')}` };
      }
      return { error: '桥还没见过这个会话（没有 UMO），先让这个会话发一条消息' };
    }

    const replyTo = args.reply_to;
    if (typeof replyTo === 'string' && replyTo.trim() !== '') {
      const key = replyTo.trim().replace(/^#/, '');
      const hit = this.knownMsgConv.get(key);
      if (hit) return { conv: hit };
    }
    if (opts.fallbackConv) return { conv: opts.fallbackConv };
    return {};
  }

  /** 记下「这个会话、这条消息可以发图到什么时候」；顺手清掉过期项。 */
  private grantScreenshot(conv: Conv, msgId: string): void {
    if (!msgId) return;
    const now = Date.now();
    for (const [key, grant] of this.shotGrants) {
      if (grant.until <= now) this.shotGrants.delete(key);
    }
    this.shotGrants.set(this.convKey(conv), {
      until: now + SCREENSHOT_GRANT_MS,
      msgId,
    });
  }

  /**
   * 这一轮能不能发图：必须是当前 QQ 轮次、必须是授权所在的会话，
   * 而且授权要来自这一轮最后一条人话。桌宠轮次和只收到通知的轮次都不行。
   */
  private mayScreenshot(conv: Conv): boolean {
    if (!this.qqTurnActive()) return false;
    if (!this.turnConv) return false;
    const same =
      this.turnConv.umo && conv.umo
        ? this.turnConv.umo === conv.umo
        : this.turnConv.kind === conv.kind && this.turnConv.id === conv.id;
    if (!same) return false;
    if (!this.turnMsgId) return false;
    const grant = this.shotGrants.get(this.convKey(conv));
    return !!grant && grant.until > Date.now() && grant.msgId === this.turnMsgId;
  }

  private modeFor(conv?: Conv): BridgeMode | undefined {
    const instance = conv?.umo?.split(':', 1)[0];
    if (instance && this.driver?.instancePolicies) {
      return this.driver.platformRoutes?.find(route => route.id === instance && route.enabled)?.mode ?? 'safe';
    }
    return this.driver?.mode;
  }

  private channelName(channel?: string): string {
    if (!channel || channel === 'qq') return 'QQ';
    if (channel === 'discord') return 'Discord';
    if (channel === 'wecom_ai_bot') return '企业微信';
    return this.driver?.platformRoutes?.find(route => route.channel === channel)?.adapterType || channel;
  }

  private readTarget(args: Record<string, unknown>): { conv?: Conv; error?: string } {
    if (this.switching || this.turnMultiConv || this.turnExpired() || (this.queueBusy && !this.qqTurnActive())
      || (this.modeFor(this.qqTurnActive() ? this.turnConv : undefined) === 'safe' && (!this.qqTurnActive() || this.turnConv?.kind !== 'private'))) {
      return { error: '无法确认本轮的 AstrBot 读取授权。' };
    }
    const crossAllowed = this.canCrossConversationInTurn();
    const picked = this.pickConv(args, {
      bound: this.qqTurnActive() && !crossAllowed ? this.turnConv : undefined,
      fallbackConv: this.qqTurnActive() ? this.turnConv : this.lastConv,
    });
    if (!picked.conv || !this.currentHistoryScope) return picked;
    return { conv: { ...picked.conv, historyScope: this.currentHistoryScope } };
  }

  private async authorizeRead(conv: Conv): Promise<boolean> {
    const driver = this.driver;
    if (!driver?.connected || !this.connected) return false;
    // A connected driver without a revision denotes an explicitly injected legacy/test driver.
    if (!driver.modeRevision) return !this.currentHistoryScope && driver === this.opts.driver;
    if (!conv.umo) return false;
    const turn = this.qqTurnActive() ? this.turnMsgId : '';
    const revision = driver.modeRevision;
    const generation = this.conversationGeneration;
    const actor = turn ? undefined : this.ownerActor(driver);
    if (!turn && !actor) return false;
    const isCross = Boolean(turn && this.turnConv?.umo && this.turnConv.umo !== conv.umo && this.canCrossConversationInTurn());
    const reply = await driver.callTool(
      'cortico_authorize_history', { umo: conv.umo }, turn, actor,
      turn ? conv.umo : undefined, undefined, isCross ? this.turnConv?.umo : undefined,
    );
    return reply.ok && this.connected && driver === this.driver && driver.modeRevision === revision
      && generation === this.conversationGeneration && !this.switching
      && (!turn || (this.qqTurnActive() && this.turnMsgId === turn && (this.turnConv?.umo === conv.umo || isCross)));
  }

  private async externalRead(
    ctx: ToolCallContext, text: string, conv?: Conv, blobs: BlobInput[] = [],
    kind: 'qq' | 'astrbot-tool' = 'qq',
  ) {
    const data: QqEvent = {
      source: this.id, origin: 'external', type: 'astrbot.read_result',
      ts: nowIso(this.opts.timezone), text, blobs,
      meta: conv ? { umo: conv.umo, ...(conv.channel ? { channel: conv.channel } : {}) } : undefined,
    };
    const service = this.channelName(conv?.channel);
    if (this.host && ctx.queueExternalEvents && (kind === 'qq' || this.driver?.modeRevision)) {
      const record = await this.host.pushEvent(data, { deliver: false });
      ctx.queueExternalEvents([record]);
      return `已读取，内容见随本次调用返回的 ${service} 外部资料。`;
    }
    const header = service === 'QQ' ? QQ_EXTERNAL_DATA_HEADER : '【AstrBot 桥 · ' + service + ' 外部资料】';
    const reply = kind === 'qq' ? `${header}\n${text}` : `【AstrBot 桥 · 工具外部资料】\n${text}`;
    return blobs.length ? { text: reply, blobs } : reply;
  }

  private historyTool(): ToolDef {
    return {
      ...ASTRBOT_TOOL_DECLS[2],
      handler: async (args, ctx) => {
        const host = this.host;
        if (!host) return { text: '这个 World 还没启动，读不到历史。', failed: true };

        const picked = this.readTarget(args);
        if (picked.error) {
          return { text: picked.error, failed: true };
        }
        const conv = picked.conv;
        if (!conv) {
          return { text: '没有当前 AstrBot 会话，请显式指定目标。', failed: true };
        }
        if (!await this.authorizeRead(conv)) return { text: '该会话未获读取授权。', failed: true };

        const limit = clampInt(args.limit, 20, 1, 100);
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : '';
        const sender = typeof args.sender === 'string' ? args.sender.trim() : '';
        const context = clampInt(args.context, 2, 0, 10);

        const text = keyword
          ? renderSearch(host.store, conv, keyword, limit, context, sender || undefined)
          : renderLatest(host.store, conv, limit, sender || undefined);

        const where = conv.kind === 'group'
          ? `${conv.channel === 'discord' ? '频道' : '群'}「${conv.name ?? conv.id}」`
          : '私聊';
        return this.externalRead(ctx, text || `${where}里没有找到符合条件的消息。`, conv);
      },
    };
  }

  private readComponentTool(): ToolDef {
    return {
      ...ASTRBOT_TOOL_DECLS[3],
      handler: async (args, ctx) => {
        const host = this.host;
        if (!host) return { text: 'QQ 消息库尚未就绪。', failed: true };
        const id = typeof args.message_id === 'string' ? args.message_id.trim().replace(/^#/, '') : '';
        const path = args.path;
        if (!id || !Array.isArray(path) || path.length < 1 || path.length > 6 ||
            path.some((index) => !Number.isInteger(index) || index < 1 || index > 120)) {
          return { text: '请提供消息号和有效的组件位置。', failed: true };
        }
        const { conv, error } = this.readTarget(args);
        if (!conv) return { text: error || '请指定这条消息所在的 AstrBot 会话。', failed: true };
        const crossAllowed = this.canCrossConversationInTurn();
        if (this.qqTurnActive() && (!this.turnConv || this.turnMultiConv ||
            (!crossAllowed && (this.turnConv.umo && conv.umo ? this.turnConv.umo !== conv.umo :
              this.turnConv.kind !== conv.kind || this.turnConv.id !== conv.id)))) {
          return { text: '只可查看当前会话中的组件。', failed: true };
        }
        if (!await this.authorizeRead(conv)) return { text: '该会话未获读取授权。', failed: true };
        const rootEvent = findMessage(host.store, conv, id);
        if (!rootEvent) return { text: '这个会话没有这条消息的记录。', failed: true };
        let event = rootEvent;
        let sourceId = id;
        let sourceDepth = 0;
        let parts = parseSegments(event.meta?.segments);
        if (!parts.length) return { text: '这条历史消息只有旧版正文。', failed: true };

        let part: MessageSegment | undefined;
        let cachedImages: BlobInput[] = [];
        const offset = clampInt(args.offset, 0, 0, 120);
        const includeMedia = args.include_media !== false;
        const wantsAudio = includeMedia && args.audio_file === true;
        for (const [depth, index] of path.entries()) {
          part = parts[index - 1];
          if (!part) return { text: '该位置没有可查看的组件。', failed: true };
          const selected = depth === path.length - 1;
          const quotedId = part.type === 'reply' && part.fields.id !== sourceId ? part.fields.id : undefined;
          const quoted = quotedId && !part.children?.length ? findMessage(host.store, conv, quotedId) : undefined;
          const quotedEvent = quoted && convOfEvent(quoted)?.umo === conv.umo ? quoted : undefined;
          const archived = parseSegments(quotedEvent?.meta?.segments);
          if (!selected && quotedEvent && archived.length) {
            event = quotedEvent;
            sourceId = quotedId!;
            sourceDepth = depth + 1;
            parts = archived;
            continue;
          }
          const children = archived.length ? archived : part.children ?? [];
          const page = children.slice(offset, offset + COMPONENT_PAGE_SIZE);
          if (selected && includeMedia) {
            let images = part.type === 'image' ? savedComponentImages(part, event.blobs)
              : page.flatMap(child => savedComponentImages(child, (quotedEvent ?? event).blobs));
            if (!images.length && offset === 0 && part.type === 'reply') {
              const original = quotedEvent ?? (quotedId && findMessage(host.store, conv, quotedId));
              if (original && convOfEvent(original)?.umo === conv.umo) images = directSavedImages(original);
            }
            const handles = new Set(images.filter(blob => host.blob(blob.handle)).map(blob => blob.handle));
            cachedImages = [...handles].slice(0, COMPONENT_CACHED_IMAGE_LIMIT)
              .map(handle => ({ handle, fallbackText: '[平台图片]' }));
          }
          const archivedCandidate = quotedEvent && selected && includeMedia ? page.findIndex(hasDeferredComponent) : -1;
          const missingCachedImage = part.type === 'image' && imageAttachmentIndex(part) !== undefined && cachedImages.length === 0;
          const fetchSelected = selected && includeMedia &&
            ((!quotedEvent && page.some(hasDeferredComponent)) || (wantsAudio && part.type === 'record') || missingCachedImage);
          if (needsBridge(part, includeMedia) || fetchSelected || archivedCandidate >= 0) {
            const driver = this.driver;
            if (!driver?.connected) return { text: '桥未连接。', failed: true };
            const turn = this.qqTurnActive() ? this.turnMsgId : '';
            const revision = driver.modeRevision;
            const generation = this.conversationGeneration;
            const actor = turn ? undefined : this.ownerActor(driver);
            if (!turn && !actor) return { text: '读取组件需要明确授权。', failed: true };
            const isCross = Boolean(turn && this.turnConv?.umo && this.turnConv.umo !== conv.umo && crossAllowed);
            const requestId = archivedCandidate >= 0 ? quotedId! : sourceId;
            const requestPath = archivedCandidate >= 0 ? [offset + archivedCandidate + 1] : path.slice(sourceDepth);
            const request = { message_id: requestId, path: requestPath, offset: archivedCandidate >= 0 ? 0 : offset,
              include_media: includeMedia,
              ...(wantsAudio ? { audio_file: true } : {}), ...(revision ? { umo: conv.umo } : {}) };
            const result = await driver.callTool(
              'cortico_read_message_component',
              request,
              turn,
              actor,
              turn ? conv.umo : undefined,
              undefined,
              isCross ? this.turnConv?.umo : undefined,
            );
            const activeTurn = !turn || (this.qqTurnActive() && this.turnMsgId === turn && (this.turnConv?.umo === conv.umo || isCross));
            if (!result.ok || driver !== this.driver || driver.modeRevision !== revision ||
                generation !== this.conversationGeneration || ctx.signal?.aborted || this.switching || !activeTurn) {
              return { text: result.note || result.error || '读取授权已失效。', failed: true };
            }
            const blobs = includeMedia ? componentBlobs(result) : [];
            blobs.push(...cachedImages.slice(0, Math.max(0, COMPONENT_CACHED_IMAGE_LIMIT - blobs.length)));
            const details = [includeMedia ? componentResultText(result, host) : (result.result ?? '')];
            if (requestId !== id) {
              details.unshift(`读的是同一会话中引用的原消息 #${requestId}，本回执路径对应这条原消息。`);
            }
            if (includeMedia && !blobs.length) {
              details.push('本次未附上媒体原件。若回执列出了子组件路径，可继续读取对应组件。');
            }
            const text = details.filter(Boolean).join('\n');
            return this.externalRead(ctx, text, conv, blobs);
          }
          parts = children;
        }
        if (!part) return { text: '该位置没有可查看的组件。', failed: true };
        const details = [describeSegment(part)];
        if (part.type === 'reply' && part.fields.id && !part.fields.text && parts.length === 0) {
          const original = findMessage(host.store, conv, part.fields.id);
          const body = original?.meta?.body;
          details.push(typeof body === 'string' && body ? `原消息：${body.slice(0, 3000)}` : '原消息未出现在已记录的会话中。');
        }
        if (parts.length) {
          const end = Math.min(offset + COMPONENT_PAGE_SIZE, parts.length);
          for (let i = offset; i < end; i++) {
            const child = parts[i]!;
            const ref = [...path, i + 1].join('.');
            details.push(`${ref} ${describeSegment(child).slice(0, 380)}`);
          }
          if (offset >= parts.length) details.push('已读到本次可获取内容的末尾。');
          if (end < parts.length) details.push(`下一页 offset=${end}`);
        }
        return this.externalRead(ctx, details.join('\n'), conv, cachedImages);
      },
    };
  }


  private reactMessageTool(): ToolDef {
    return {
      ...ASTRBOT_TOOL_DECLS[4],
      handler: async (args) => {
        if (this.switching) return { text: '正在切换连接，请稍后再试。', failed: true };
        if (this.turnMultiConv) return { text: '本轮收到多个会话消息，无法自动确认目标会话。', failed: true };
        const qqTurn = this.qqTurnActive();
        if (this.queueBusy && !qqTurn) return { text: '当前有待处理的平台消息，请稍后再试。', failed: true };
        if (this.turnExpired()) return { text: '这一轮的会话已过期，无法执行操作。', failed: true };
        if (qqTurn && !this.turnMsgId) return { text: '缺少触发消息标识，无法执行操作。', failed: true };
        const driver = this.driver;
        if (!driver?.connected) return { text: '与 AstrBot 桥的连接未建立。', failed: true };
        const msgId = typeof args.message_id === 'string' ? args.message_id.trim().replace(/^#/, '') : '';
        const emojiId = typeof args.emoji_id === 'string' ? args.emoji_id.trim() : '';
        if (!msgId || !/^\d+$/.test(emojiId)) return { text: '请提供有效的消息号和数字表情 ID。', failed: true };
        const cross = this.canCrossConversationInTurn();
        const picked = this.pickConv(args, {
          requireUmo: true,
          bound: qqTurn && !cross ? this.turnConv : undefined,
          fallbackConv: qqTurn ? this.turnConv : undefined,
        });
        if (!picked.conv?.umo) return { text: picked.error || '请指定目标 QQ 会话。', failed: true };
        if (this.modeFor(qqTurn ? this.turnConv : picked.conv) === 'safe' || this.modeFor(picked.conv) === 'safe') {
          return { text: '安全模式下不允许贴表情。', failed: true };
        }
        const turn = qqTurn ? this.turnMsgId : '';
        const actor = qqTurn ? undefined : this.ownerActor(driver);
        if (!turn && !actor) return { text: '当前轮次未获贴表情授权。', failed: true };
        const isCross = Boolean(turn && this.turnConv?.umo && this.turnConv.umo !== picked.conv.umo);
        this.touchTurn();
        const res = await driver.callTool(
          'cortico_react_message',
          { umo: picked.conv.umo, message_id: msgId, emoji_id: emojiId },
          turn, actor, picked.conv.umo, undefined, isCross ? this.turnConv?.umo : undefined,
        );
        if (qqTurn) this.turnChannelAt = Date.now();
        if (!res.ok) return { text: `贴表情失败：${res.note || res.error || '未知原因'}`, failed: true };
        return { text: res.result || `已对消息 #${msgId} 贴上表情 ${emojiId}。` };
      },
    };
  }

  private recallMessageTool(): ToolDef {
    return {
      ...ASTRBOT_TOOL_DECLS[5],
      handler: async (args) => {
        if (this.switching) return { text: '正在切换连接，请稍后再试。', failed: true };
        if (this.turnMultiConv) return { text: '本轮收到多个会话消息，无法自动确认目标会话。', failed: true };
        const qqTurn = this.qqTurnActive();
        if (this.queueBusy && !qqTurn) return { text: '当前有待处理的平台消息，请稍后再试。', failed: true };
        if (this.turnExpired()) return { text: '这一轮的会话已过期，无法执行操作。', failed: true };
        if (qqTurn && !this.turnMsgId) return { text: '缺少触发消息标识，无法执行操作。', failed: true };
        const driver = this.driver;
        if (!driver?.connected) return { text: '与 AstrBot 桥的连接未建立。', failed: true };
        const msgId = typeof args.message_id === 'string' ? args.message_id.trim().replace(/^#/, '') : '';
        const cross = this.canCrossConversationInTurn();
        const picked = this.pickConv(args, {
          requireUmo: true,
          bound: qqTurn && !cross ? this.turnConv : undefined,
          fallbackConv: qqTurn ? this.turnConv : undefined,
        });
        if (!picked.conv?.umo) return { text: picked.error || '请指定要撤回消息所在的 QQ 会话。', failed: true };
        if (this.modeFor(qqTurn ? this.turnConv : picked.conv) === 'safe' || this.modeFor(picked.conv) === 'safe') {
          return { text: '安全模式下不允许撤回消息。', failed: true };
        }
        const turn = qqTurn ? this.turnMsgId : '';
        const actor = qqTurn ? undefined : this.ownerActor(driver);
        if (!turn && !actor) return { text: '当前轮次未获撤回授权。', failed: true };
        const isCross = Boolean(turn && this.turnConv?.umo && this.turnConv.umo !== picked.conv.umo);
        this.touchTurn();
        const res = await driver.callTool(
          'cortico_recall_message',
          { umo: picked.conv.umo, ...(msgId ? { message_id: msgId } : {}) },
          turn, actor, picked.conv.umo, undefined, isCross ? this.turnConv?.umo : undefined,
        );
        if (qqTurn) this.turnChannelAt = Date.now();
        if (!res.ok) return { text: `撤回失败：${res.note || res.error || '未知原因'}`, failed: true };
        return { text: res.result || '已撤回刚才发出的消息。' };
      },
    };
  }

  private statusTool(): ToolDef {
    return {
      ...ASTRBOT_TOOL_DECLS[1],
      handler: async (_args, ctx) => {
        if (this.switching || this.turnMultiConv || this.turnExpired() || (this.queueBusy && !this.qqTurnActive())
          || this.modeFor(this.qqTurnActive() ? this.turnConv : undefined) !== 'full') {
          return { text: '当前轮次没有查看 AstrBot 状态的权限。', failed: true };
        }
        const seenLines = this.convs.size === 0
          ? ['见过的会话：无']
          : [
              '见过的会话（跨会话指定 conv_id 时请填完整 umo 或唯一群名）：',
              ...[...this.convs.values()].map(c => `- ${c.kind === 'group' ? '群' : '私聊'}「${c.name ?? c.id}」id=${c.id}${c.umo ? ` umo=${c.umo}` : ''}`),
            ];
        const active = this.qqTurnActive() ? this.turnConv : undefined;
        if (active) {
          const instance = active.umo?.split(':', 1)[0] ?? '';
          const tools = this.toolList.map(t => `- ${t.name}${t.sig ? `(${t.sig})` : ''}：${t.desc ?? ''}`);
          const name = active.name ?? active.id;
          const crossNote = this.canCrossConversationInTurn()
            ? '当前为管理员私聊轮次，可按下方 umo 或唯一群名跨群读取历史与主动发送消息。'
            : '当前为普通会话轮次，仅操作本会话。';
          return this.externalRead(ctx, [
            `当前 AstrBot 实例 ${instance} · ${active.kind === 'private' ? '私聊' : '群聊或频道'}「${name}」${active.umo ? ` (umo=${active.umo})` : ''}`,
            crossNote,
            '工具按当前发件人及 AstrBot 配置授权。',
            ...tools,
            ...(this.canCrossConversationInTurn() ? seenLines : []),
          ].join('\n'), active);
        }
        const cfg = this.opts.cfg;
        const lines: string[] = [];
        if (EXTENSION_VERSION) lines.push(`版本：${EXTENSION_VERSION}`);
        lines.push(`桥地址：${cfg.wsUrl && !bridgeAddressError(cfg.wsUrl.trim()) ? cfg.wsUrl : '（未配置或不可用）'}`);
        lines.push(`连接：${this.connected ? '已连上' : '未连上'}`);
        const channels = this.driver?.platformRoutes?.filter(route => route.enabled).map(route => this.channelName(route.channel));
        lines.push('平台：' + (channels ? [...new Set(channels)].join(' / ') || '暂无接入实例' : 'QQ') + '（经 AstrBot 桥）');

        const convName = (c: Conv): string =>
          c.channel && c.channel !== 'qq'
            ? `${this.channelName(c.channel)} ${c.kind === 'group' ? '频道' : '私聊'}「${c.name ?? c.id}」`
            : c.kind === 'group' ? `QQ群「${c.name ?? c.id}」` : `QQ私聊「${c.name ?? c.id}」`;
        if (this.lastInbound) {
          const t = hhmm(this.lastInbound.ts);
          lines.push(`最近收到：${convName(this.lastInbound.conv)} ${this.lastInbound.sender}${t ? ` ${t}` : ''}`);
        } else {
          lines.push('最近收到：还没有 AstrBot 消息');
        }
        if (this.qqTurnActive()) {
          const where = this.turnConv ? convName(this.turnConv) : 'AstrBot';
          lines.push(`这一轮：${where}，回复用 astrbot_send_message。`);
        } else {
          lines.push(
            '这一轮没有收到 AstrBot 消息。' +
              '要主动发，用 conv_id/reply_to 指定已见过的会话，' +
              '并在 AstrBot 桥插件中授权桌面主动发送及目标会话。',
          );
        }

        const tts = this.driver?.tts;
        if (!tts?.ready) {
          lines.push('语音：桥上次上报不可用（没开 TTS 或没有 provider）；实际能不能发以回执为准。');
        } else {
          lines.push(`语音：可用${tts.provider ? `（${tts.provider}）` : ''}；只在 QQ 轮次用 voice。`);
        }

        const selfName = this.driver?.self?.name;
        const selfId = this.driver?.self?.id;
        let identity = '（未收到）';
        if (selfName && selfId) identity = `${selfName} (${selfId})`;
        else if (selfName) identity = selfName;
        else if (selfId) identity = selfId;
        lines.push(`桥自报的身份：${identity}`);
        lines.push('消息范围：由 AstrBot 插件控制。');
        const desktop = this.driver?.platformRoutes?.filter(route => route.desktopOwner === true) ?? [];
        if (desktop.length) lines.push('桌面工具执行实例：' + desktop.map(route => route.id).join('、'));
        const owners = this.driver?.ownerIds ?? [];
        lines.push(`AstrBot 管理员：${owners.length ? owners.join('、') : '（未收到）'}`);
        lines.push(
          this.toolList.length
            ? `可用工具（${this.toolList.length}）：\n${this.toolList.map(t => `- ${t.name}${t.sig ? `(${t.sig})` : ''}：${t.desc ?? ''}`).join('\n')}`
            : '可用工具：桥那边一个都没启用',
        );
        lines.push(...seenLines);
        return this.externalRead(ctx, lines.join('\n'), undefined, [], 'astrbot-tool');
      },
    };
  }
}
