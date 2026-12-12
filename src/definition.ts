import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { isScreenshotReceipt } from './screenshot-receipt.ts';
import { bridgeEndpoint, ASTRBOT_DEFAULTS, type AstrbotConfigSection } from './config.ts';
import type { BridgeMode } from './driver.ts';
import {
  ASTRBOT_TOOL_DECLS,
  AstrbotWorld,
  CALL_TOOL_DECL,
} from './world.ts';

// ctx.restart() 会复用同一份配置对象创建新 World。工具表只在此次挂载间传递，配置文件不存模式。
const remountModes = new WeakMap<AstrbotConfigSection, BridgeMode>();

export const ASTRBOT: WorldDefinition<AstrbotConfigSection> = {
  id: 'astrbot',
  label: 'AstrBot',
  defaults: () => ({ ...ASTRBOT_DEFAULTS }),
  // 只构造，不连接：装配层会为未启用的 World 也调用一次 create。
  create: (ctx) => {
    const saveConnection = (patch: Partial<AstrbotConfigSection>): void => {
      const previous = { ...ctx.cfg };
      try { ctx.persist(patch); }
      catch (error) {
        Object.assign(ctx.cfg, previous);
        if (!Object.hasOwn(previous, 'tokenAddress')) delete ctx.cfg.tokenAddress;
        throw error;
      }
    };
    return new AstrbotWorld({
      cfg: ctx.cfg,
      timezone: ctx.timezone,
      mountToolMode: remountModes.get(ctx.cfg),
      restart: async (mode) => {
        if (!mode) return ctx.restart();
        remountModes.set(ctx.cfg, mode);
        try { await ctx.restart(); }
        finally { remountModes.delete(ctx.cfg); }
      },
      storeBridgeToken: (token) => saveConnection({ token, tokenAddress: bridgeEndpoint(ctx.cfg.wsUrl) }),
      saveConnection,
      verifyScreenshot: (handle, toolContext, since) => isScreenshotReceipt(ctx.dataDir, handle, toolContext, since),
    });
  },
  describe: {
    tools: describeTools([...ASTRBOT_TOOL_DECLS, CALL_TOOL_DECL], {
      astrbot_send_message: {
        zh: '经 AstrBot 回复 QQ 或 Discord 会话。已授权的 QQ 截图使用 pet_cua_screenshot 回执的 log: 句柄。',
        en: 'Replies to a QQ or Discord conversation through AstrBot. Authorized QQ screenshots use the log: handle from a pet_cua_screenshot receipt.',
      },
      astrbot_status: {
        zh: '报告桥的连接状态、桥自报的身份与本次见过的 AstrBot 会话。',
        en: 'Reports bridge connection state, the reported bot identity and the AstrBot conversations seen this session.',
      },
      astrbot_read_history: {
        zh: '读或搜这个 bot 见过的 AstrBot 消息：某会话最近的若干条，或含关键词的那些。',
        en: 'Reads or searches the AstrBot messages this bot has seen: the latest in a conversation, or those containing a keyword.',
      },
      astrbot_read_message_component: {
        zh: '按消息号和组件路径读取引用、合并转发及可取得的附件原件。',
        en: 'Reads quotes, merged forwards and available original attachments by message ID and component path.',
      },
      astrbot_react_message: {
        zh: '给指定 QQ 消息贴表情回应（emoji_like），不产生多余文字气泡。',
        en: 'Adds a QQ emoji reaction to a specific message without sending a chat bubble.',
      },
      astrbot_recall_message: {
        zh: '撤回 Coo 自己在 2 分钟内通过本桥发出的消息。',
        en: 'Recalls a message sent by Coo through this bridge within the last 2 minutes.',
      },
      astrbot_call_tool: {
        zh: '调用 AstrBot 已授权的工具。平台轮次使用发言者身份，Coo 对话需要单独授权的主人身份。',
        en: 'Calls an authorized AstrBot tool as the platform sender or, in Coo chat, as the separately authorized owner.',
      },
    }),
    events: [
      {
        type: 'astrbot.message',
        description: {
          zh: '桥接收到的 QQ 或 Discord 消息。',
          en: 'A QQ or Discord message received through the bridge.',
        },
      },
      {
        type: 'astrbot.connected',
        description: { zh: '与 AstrBot 的桥建立连接。', en: 'The connection to the AstrBot bridge was established.' },
      },
      {
        type: 'astrbot.disconnected',
        description: { zh: '与 AstrBot 的桥断开，正在重连。', en: 'The AstrBot bridge connection dropped and is being retried.' },
      },
      {
        type: 'astrbot.notice',
        description: {
          zh: '桥转述的状态通知，例如 AstrBot 侧的 QQ 掉线。',
          en: 'A status notice relayed by the bridge, such as the QQ side going offline.',
        },
      },
      {
        type: 'astrbot.read_result',
        description: { zh: 'Coo 主动读取的外部平台资料。', en: 'External platform content explicitly fetched by Coo.' },
      },
    ],
  },
};
