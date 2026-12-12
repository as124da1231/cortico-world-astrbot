import type { WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import { autoload, bridgeHeader } from './shared.ts';
import type { PlatformState } from './types.ts';

function renderPlatforms(ctx: WebUiPanelContext, initial: PlatformState) {
  const { ui } = ctx;
  const panel = ui.h('div', 'astrbot-panel astrbot-workspace');
  const heading = bridgeHeader(ctx, '机器人实例', initial.version);
  const overview = ui.h('div', 'astrbot-directory-heading');
  const summary = ui.h('p', 'astrbot-description', '各实例共用 Coo 主对话。这里显示桥内范围，实际唤醒由 AstrBot 决定。');
  const status = ui.h('div', 'astrbot-platform-status');
  status.setAttribute('role', 'status');
  overview.append(summary, status);
  const results = ui.h('div', 'astrbot-platform-results');
  const directory = ui.h('div', 'astrbot-instance-cards');
  const unavailable = ui.placeholder('');
  const refreshError = ui.msgline('', true);
  refreshError.setAttribute('role', 'status');
  const activity = ui.h('div', 'astrbot-counters');
  const versions = ui.h('div', 'astrbot-description');
  results.append(overview, activity, directory, unavailable, versions, refreshError);

  const labels: Record<string, string> = { aiocqhttp: 'QQ', discord: 'Discord', wecom_ai_bot: '企业微信', weixin_oc: '个人微信', telegram: 'Telegram' };
  let state = initial;
  const render = (): void => {
    const routes = state.platformRoutes ?? [];
    const hasReport = state.connected && state.platformRoutes != null;
    const active = routes.filter(route => route.enabled && route.scope?.ready !== false).length;
    const h = state.health;
    activity.hidden = !h;
    activity.replaceChildren();
    versions.textContent = h ? `AstrBot ${h.core || '未知'} · 桥 ${h.plugin} · World ${state.version} · 协议 v${h.protocol} · 本次运行统计约每 20 秒同步` : '';
    if (h) {
      for (const [caption, value] of [['已接管', h.stats.accepted], ['成功发出', h.stats.sent], ['结果未知', h.stats.send_unknown + h.stats.delivery_unknown], ['发送失败', h.stats.failed]] as const) {
        const metric = ui.h('div', 'astrbot-counter');
        metric.append(ui.h('span', 'astrbot-description', caption), ui.h('strong', '', String(value)));
        if (value && (caption === '结果未知' || caption === '发送失败')) metric.classList.add('attention');
        activity.append(metric);
      }
    }
    const statusLabel = !state.enabled ? '桥接未启用' : !state.connected ? '等待连接'
      : hasReport ? active + ' / ' + routes.length + ' 已接入' : '桥接已连接';
    status.replaceChildren(ui.pill(statusLabel, active ? 'on' : 'plain'));
    directory.hidden = !routes.length;
    unavailable.hidden = !!routes.length;
    unavailable.textContent = !state.connected ? '连接后自动同步平台实例。'
      : hasReport ? 'AstrBot 暂无机器人实例。' : '当前桥版本未提供平台实例明细。';
    directory.replaceChildren(...routes.map(route => {
      const card = ui.h('article', 'astrbot-instance-card');
      const head = ui.h('div', 'astrbot-instance-card-head');
      const name = ui.h('div');
      const adapter = route.adapterType || route.channel;
      name.append(ui.h('h4', 'astrbot-instance-name', route.name || route.id),
        ui.h('p', 'astrbot-description', (labels[adapter] || adapter)
          + (route.name && route.name !== route.id ? ' · ' + route.id : '')));
      const label = route.enabled ? route.scope?.ready === false ? '待配置' : route.scope ? '范围已就绪' : '已接入' : route.astrbotEnabled === false ? '机器人已停用'
        : route.replySupported === false ? '无法原会话回复' : '待接入';
      head.append(name, ui.pill(label, route.enabled && route.scope?.ready !== false ? 'on' : 'plain'));
      const deliveryLabel = (trigger: 'debounce' | 'preempt') => trigger === 'preempt' ? '抢占未输出的回复' : '合批';
      card.append(head, ui.kv([
        ...(route.enabled && route.scope ? [{ k: '私聊范围', v: route.scope.private }, { k: '群聊范围', v: route.scope.group }, { k: '单独屏蔽', v: `${route.scope.excluded} 个会话` }] : []),
        { k: '接入模式', v: route.enabled && route.mode ? route.mode === 'full' ? '完整模式' : '安全模式' : '—' },
        { k: '主人私聊', v: route.ownerBound ? '已绑定' : route.enabled ? '未绑定' : '—' },
        ...(route.enabled && route.privateTrigger ? [{ k: '私聊投递', v: deliveryLabel(route.privateTrigger) }] : []),
        ...(route.enabled && route.mode === 'full' && route.groupTrigger
          ? [{ k: '群聊与频道投递', v: deliveryLabel(route.groupTrigger) }]
          : []),
      ]));
      if (route.replyTextOnly && route.enabled) card.append(ui.msgline('支持原会话文字回复'));
      if (route.scope?.hint) card.append(ui.msgline(`${route.scope.hint}。请在 AstrBot → 实例接入中调整。`, true));
      return card;
    }));
  };

  panel.append(heading, results);
  render();
  return {
    panel,
    update(next: PlatformState) {
      refreshError.textContent = '';
      if (next.enabled === state.enabled && next.connected === state.connected
        && JSON.stringify(next.health) === JSON.stringify(state.health)
        && JSON.stringify(next.platformRoutes) === JSON.stringify(state.platformRoutes)) return;
      state = next;
      render();
    },
    showRefreshError() {
      if (!refreshError.textContent) refreshError.textContent = '平台状态刷新失败，仍显示上次同步的结果。';
    },
  };
}

export const platformsPanel: WebUiPanel = {
  mount(ctx) {
    let view: ReturnType<typeof renderPlatforms> | undefined;
    let pending = false;
    const load = () => ctx.invoke<PlatformState>('state');
    autoload(ctx, {
      loading: '正在读取平台状态…',
      failed: '读取平台状态失败',
      load,
      render(state) {
        view = renderPlatforms(ctx, state);
        return [view.panel];
      },
    });
    ctx.interval(() => {
      if (!view || pending) return;
      pending = true;
      void load().then(
        (state) => { if (!ctx.signal.aborted) view?.update(state); },
        () => { if (!ctx.signal.aborted) view?.showRefreshError(); },
      ).finally(() => { pending = false; });
    }, 3000);
  },
};
