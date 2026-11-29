import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';
import { WakeBus } from 'cortico/core/bus.ts';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { ASTRBOT_DEFAULTS } from '../src/config.ts';
import { ASTRBOT } from '../src/definition.ts';
import type { Conv } from '../src/driver.ts';
import { AstrbotWorld, type AstrbotWorldOptions } from '../src/world.ts';
import { isScreenshotReceipt } from '../src/screenshot-receipt.ts';
import { FakeDriver, FakeHost } from './helpers/fake-bridge.ts';

const conv = { kind: 'group', id: 'fixture', umo: 'bridge:GroupMessage:fixture', channel: 'slack' } as const;
const context: ToolCallContext = { role: 'test', log: new FakeHost().log, round: 4 };
const tool = (world: AstrbotWorld, name: string) => world.tools().find(item => item.name === name)!.handler;

async function setup(address = 'wss://first.example.invalid', host = new FakeHost(), options?: Partial<AstrbotWorldOptions>) {
  const driver = new FakeDriver();
  driver.modeRevision = 'ready';
  driver.ownerTools = true;
  driver.instancePolicies = true;
  driver.platformRoutes = [{ id: 'bridge', channel: 'slack', enabled: true, ownerBound: true, desktopOwner: true, mode: 'full' }];
  const cfg = { ...ASTRBOT_DEFAULTS, enabled: true, wsUrl: address, token: 'test-bridge-token' };
  const world = new AstrbotWorld({ cfg, timezone: 'UTC', driver, saveConnection: patch => { Object.assign(cfg, patch); }, ...options });
  await world.start(host);
  driver.emitState(true);
  driver.emitReady([conv]);
  return { world, driver, host, cfg };
}

it('keeps local history tied to both the bridge and its current authorization', async () => {
  const a = await setup();
  a.driver.emitMessage({ id: 'one', conv: { ...conv }, text: 'first archive', mentioned: true });
  await expect.poll(() => a.host.events.some(event => event.type === 'astrbot.message')).toBe(true);
  const history = tool(a.world, 'astrbot_read_history');
  a.world.onEventsSettled([a.host.events.find(event => event.type === 'astrbot.message')!], 'delivered');
  expect(await history({}, context)).toContain('first archive');
  a.world.onTurnEnded();
  a.driver.modeRevision = undefined;
  a.driver.emitState(false);
  expect(await history({ conv_id: conv.umo }, context)).toMatchObject({ failed: true });
  await a.world.stop();
  const b = await setup('wss://second.example.invalid', a.host);
  expect(await tool(b.world, 'astrbot_read_history')({ conv_id: conv.umo }, context)).not.toContain('first archive');
  await b.world.stop();
});

it('keeps a stored token on its original address and saves settings together', async () => {
  const { world, cfg } = await setup();
  const invoke = world.webUi().invoke!;
  const draft = { expectedUrl: cfg.wsUrl, expectedTokenSet: true, wsUrl: 'wss://second.example.invalid',
    includeTime: false, channelHint: true, reconnectBaseMs: 1000, reconnectMaxMs: 30000 };
  await expect(invoke('connection', 'save-connection', [draft])).rejects.toThrow('须填写桥接令牌');
  expect(cfg.wsUrl).toBe('wss://first.example.invalid');
  await invoke('connection', 'save-connection', [{ ...draft, token: 'new-fixture-token' }]);
  expect(cfg.tokenAddress).toBe('wss://second.example.invalid/');
  expect(await invoke('connection', 'state', [])).toMatchObject({ activeWsUrl: 'wss://first.example.invalid', wsUrl: cfg.wsUrl });
  await world.stop();
});

it('keeps per-instance tool identity and scoped status on the same connection', async () => {
  const { world, driver, host } = await setup();
  driver.platformRoutes!.push({ id: 'safe', channel: 'qq', enabled: true, ownerBound: true, mode: 'safe' });
  await tool(world, 'astrbot_call_tool')({ name: 'test', instance_id: 'bridge' }, context);
  expect(driver.toolCalls.at(-1)?.instance).toBe('bridge');
  driver.emitMessage({ id: 'owner', conv: { id: 'owner', kind: 'private', umo: 'safe:FriendMessage:owner' }, text: 'test', owner: true });
  await expect.poll(() => host.events.some(event => event.type === 'astrbot.message')).toBe(true);
  world.onEventsSettled([host.events.find(event => event.type === 'astrbot.message')!], 'delivered');
  expect(await tool(world, 'astrbot_status')({}, context)).toMatchObject({ failed: true });
  expect(world.envPromptVars()['astrbot.conversations']).toBe('');
  await world.stop();
});

it('sends native nonnumeric mentions and refuses an unrelated stored image', async () => {
  const { world, driver, host } = await setup();
  const blob = 'mem:unrelated-image';
  host.blobs.set(blob, { bytes: Buffer.from([1, 2, 3]), mime: 'image/png' });
  driver.emitMessage({ id: 'one', conv: { ...conv }, text: 'test', canScreenshot: true });
  await expect.poll(() => host.events.some(event => event.type === 'astrbot.message')).toBe(true);
  world.onEventsSettled([host.events.find(event => event.type === 'astrbot.message')!], 'delivered');
  expect(await tool(world, 'astrbot_send_message')({ image: blob }, context)).toMatchObject({ failed: true });
  await tool(world, 'astrbot_send_message')({ text: 'test', at: ['U_FIXTURE'] }, context);
  expect(driver.sent).toHaveLength(1);
  expect(driver.sent[0]?.at).toEqual(['U_FIXTURE']);
  await world.stop();
});

it('requires a current desktop screenshot result with the exact attachment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'astrbot-receipt-'));
  try {
    const run = 'r-20261128-010203-abcd';
    const runs = join(dir, 'runs');
    const stamp = new Date().toISOString();
    const handle = 'log:fixture.jpg';
    await mkdir(join(runs, run), { recursive: true });
    await writeFile(join(runs, 'index.jsonl'), JSON.stringify({ run, pid: process.pid, startedAt: stamp }) + '\n');
    await writeFile(join(runs, run, 'toolcalls.jsonl'), JSON.stringify({ run, role: context.role, tool: 'pet_cua_screenshot', mod: 'desktop-pet', ts: stamp, durMs: 0, blobs: 1, round: 3, call: 'fixture' }) + '\n');
    await writeFile(join(runs, run, 'transcript.jsonl'), JSON.stringify({ run, kind: 'item', item: { type: 'function_call_output', status: 'completed', call_id: 'fixture' }, context: { blobs: [{ handle, mime: 'image/jpeg' }] } }) + '\n');
    expect(await isScreenshotReceipt(dir, handle, context, Date.parse(stamp) - 100)).toBe(true);
    expect(await isScreenshotReceipt(dir, handle, context, Date.parse(stamp) + 1)).toBe(false);
    expect(await isScreenshotReceipt(dir, 'log:other.jpg', context, Date.parse(stamp) - 100)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('marks a tool timeout as an uncertain result without advising a retry', async () => {
  const { world, driver } = await setup();
  driver.toolResult = { ok: false, uncertain: true, error: 'timeout' };
  const outcome = await tool(world, 'astrbot_call_tool')({ name: 'write_fixture', instance_id: 'bridge' }, context);
  expect(outcome).toMatchObject({ failed: true, text: expect.stringContaining('可能已执行') });
  await world.stop();
});

it('mounts offline, then refreshes the tool table once per change of bridge mode', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('missing fixture port');
  const host = new FakeHost();
  const mounts: string[][] = [];
  let helloReceived = false;
  let mode = 'full';
  let revision = 'full-offer';
  server.on('connection', socket => socket.on('message', bytes => {
    const frame = JSON.parse(String(bytes));
    if (frame.t === 'hello') {
      if (helloReceived) socket.send(JSON.stringify({ t: 'ready', v: 3, mode, modeRevision: revision }));
      helloReceived = true;
    }
    if (frame.t === 'mode-accept') {
      socket.send(JSON.stringify({ t: 'mode-status', mode, modeRevision: revision, active: true }));
    }
  }));
  const cfg = { ...ASTRBOT_DEFAULTS, enabled: true, wsUrl: `ws://127.0.0.1:${address.port}` };
  const ctx = {
    id: 'astrbot', cfg, timezone: 'UTC',
    restart: async () => {
      await world.stop();
      world = ASTRBOT.create(ctx) as AstrbotWorld;
      await mount();
    },
  } as Parameters<typeof ASTRBOT.create>[0];
  let world = ASTRBOT.create(ctx) as AstrbotWorld;
  const mount = async () => {
    await world.start(host);
    mounts.push(world.tools().map(tool => tool.name));
  };
  const state = () => world.webUi().invoke!('connection', 'state', []);
  const chat = ['astrbot_send_message', 'astrbot_read_history', 'astrbot_read_message_component'];
  try {
    await mount();
    expect(mounts).toEqual([chat]);
    expect(await state()).toMatchObject({ connected: false, modeSynced: false });
    await expect.poll(() => helloReceived).toBe(true);
    [...server.clients][0]!.send(JSON.stringify({ t: 'ready', v: 3, mode, modeRevision: revision }));
    await expect.poll(state).toMatchObject({ connected: true, modeSynced: true, mode: 'full' });
    expect(mounts).toEqual([chat, [...chat, 'astrbot_status', 'astrbot_call_tool']]);

    mode = 'safe';
    revision = 'safe-offer';
    [...server.clients][0]!.send(JSON.stringify({ t: 'ready', v: 3, mode, modeRevision: revision }));
    await expect.poll(state).toMatchObject({ connected: true, modeSynced: true, mode: 'safe' });
    expect(mounts).toEqual([chat, [...chat, 'astrbot_status', 'astrbot_call_tool'], chat]);
    expect(host.pushOpts.length).toBeGreaterThan(0);
    expect(host.pushOpts.every(options => options?.deliver === false)).toBe(true);
  } finally {
    await world.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('only confirms a message after the Core accepts it and advances past an archive-only event', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('missing fixture port');
  const host = new FakeHost();
  let hidden = true;
  let imageModel = false;
  host.modelFacts.accepts = () => imageModel;
  const media: boolean[] = [];
  const existingPush = host.pushEvent.bind(host);
  host.pushEvent = async (event, opts) => {
    const result = await existingPush(event, opts);
    if (event.type === 'astrbot.message' && hidden) result.contextDelivery = 'archive-only';
    return result;
  };
  const statuses: Array<Record<string, unknown>> = [];
  server.on('connection', socket => socket.on('message', bytes => {
    const frame = JSON.parse(String(bytes));
    if (frame.t === 'hello') socket.send(JSON.stringify({ t: 'ready', v: 3, mode: 'full', modeRevision: 'fixture', pendingDelivery: true }));
    if (frame.t === 'mode-accept') socket.send(JSON.stringify({ t: 'mode-status', mode: 'full', modeRevision: 'fixture', active: true }));
    if (frame.t === 'msg-ack') statuses.push(frame);
    if (frame.t === 'media-capabilities') media.push(frame.images);
  }));
  const world = new AstrbotWorld({ cfg: { ...ASTRBOT_DEFAULTS, enabled: true, wsUrl: `ws://127.0.0.1:${address.port}` }, timezone: 'UTC' });
  try {
    await world.start(host);
    await expect.poll(() => world.webUi().invoke!('connection', 'state', []))
      .toMatchObject({ connected: true, modeSynced: true });
    const socket = [...server.clients][0]!;
    const send = (id: string) => socket.send(JSON.stringify({ t: 'msg', modeRevision: 'fixture', deliveryId: id.repeat(32),
      id, text: 'fixture', mentioned: true, conv, umo: conv.umo, deliveryTrigger: 'preempt' }));
    send('1');
    await expect.poll(() => statuses.map(status => status.accepted)).toEqual([undefined, false]);
    hidden = false;
    send('2');
    await expect.poll(() => statuses.map(status => status.accepted)).toEqual([undefined, false, undefined, true]);
    expect(host.pushOpts[0]?.deliver).toBe(false);
    expect(host.pushOpts[1]).toEqual({ trigger: 'debounce' });
    imageModel = true;
    socket.send(JSON.stringify({ t: 'tick' }));
    await expect.poll(() => media).toEqual([true]);
  } finally {
    await world.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each(['debounce', 'preempt'] as const)('feeds the same sender’s fragments into native %s and stages other reply identities', async trigger => {
  const host = new FakeHost();
  const bus = new WakeBus({ quietGapMs: 15, minBatchAgeMs: 0, maxBatchAgeMs: 50, maxBatchSize: 100 });
  const preemptions: string[] = [];
  bus.setPreemptHandler(kind => preemptions.push(kind));
  const storeEvent = host.pushEvent.bind(host);
  host.pushEvent = async (event, options) => {
    const saved = await storeEvent(event, options);
    if (options?.deliver !== false) bus.push({ event: saved }, options);
    return saved;
  };
  const { world, driver } = await setup(undefined, host);
  driver.pendingDelivery = true;
  const other = { ...conv, umo: 'bridge2:GroupMessage:fixture' };
  driver.platformRoutes = [
    ...driver.platformRoutes!,
    { id: 'bridge2', channel: 'slack', enabled: true, ownerBound: true, mode: 'full' },
  ];
  const otherTrigger = trigger === 'debounce' ? 'preempt' : 'debounce';
  const event = (id: string, conversation: Conv = conv, sender = 'same-user', deliveryTrigger = trigger) => ({
    id, conv: { ...conversation }, text: id, sender: { id: sender }, deliveryTrigger,
  });
  const messages = () => host.events.filter(x => x.type === 'astrbot.message');
  const ids = () => messages().map(x => x.meta?.message_id);
  const triggers = () => host.events.flatMap((x, i) => x.type === 'astrbot.message' ? [host.pushOpts[i]?.trigger] : []);
  const deliver = async () => {
    const events = (await bus.nextBatch()).flatMap(item => item.event ? [item.event] : []);
    world.onEventsSettled(events, 'delivered');
    return events.map(x => x.meta?.message_id);
  };
  try {
    driver.emitMessage(event('part-one'));
    driver.emitMessage(event('part-two'));
    await expect.poll(ids).toEqual(['part-one', 'part-two']);
    expect(triggers()).toEqual([trigger, trigger]);

    expect(await deliver()).toEqual(['part-one', 'part-two']);
    driver.emitMessage(event('late-fragment'));
    driver.emitMessage(event('different-sender', conv, 'other-user'));
    driver.emitMessage(event('second-instance', other, 'same-user', otherTrigger));
    await expect.poll(ids).toEqual(['part-one', 'part-two', 'late-fragment']);
    expect(triggers()).toEqual([trigger, trigger, trigger]);
    expect(await deliver()).toEqual(['late-fragment']);
    expect(preemptions).toEqual(trigger === 'preempt' ? ['preempt', 'preempt', 'preempt'] : []);

    await world.tools().find(t => t.name === 'astrbot_send_message')!.handler({ text: 'first reply' }, context);
    expect(driver.sent.at(-1)?.conv.umo).toBe(conv.umo);
    world.onTurnEnded();
    await expect.poll(ids).toHaveLength(4);
    expect(ids().at(-1)).toBe('different-sender');
    expect(await deliver()).toEqual(['different-sender']);
    world.onTurnEnded();

    await expect.poll(ids).toHaveLength(5);
    expect(ids().at(-1)).toBe('second-instance');
    expect(triggers().at(-1)).toBe(otherTrigger);
    expect(await deliver()).toEqual(['second-instance']);
    await world.tools().find(t => t.name === 'astrbot_send_message')!.handler({ text: 'second reply' }, context);
    expect(driver.sent.at(-1)?.conv.umo).toBe(other.umo);
  } finally {
    await world.stop();
  }
});
