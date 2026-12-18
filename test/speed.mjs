/**
 * 模型速度纯逻辑单测：事件折叠、统计口径、格式化、图表几何、增量存储、阶段判定与历史分页。
 * 运行 `node --experimental-strip-types test/speed.mjs`（类型剥离，直接 import 源码 TS）。
 */

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import {
  buildChartGeometry,
  createSpeedStore,
  drainOlderHistory,
  firstTokenTimeOf,
  formatRate,
  formatTtft,
  LIVE_SPEED_INTERVAL_MS,
  PhaseTracker,
  SpeedFold,
  summarizeEvents,
  summarizeSamples,
} from '../src/client/modelSpeed.ts';

/** durable step/start 条目。 */
function step(turn, stepNo, time) {
  return { type: 'event', event: { type: 'step/start', time, data: { turn, step: stepNo } } };
}

/** durable assistant/message 条目；first 为首 token 时间，缺省时不产生 token。 */
function message({ turn = 1, step = 1, time, first, output, stream }) {
  const records = stream ?? (first === undefined
    ? [{ type: 'chunk', time, chunk: { type: 'text-delta', index: 0, text: '' } }]
    : [{ type: 'chunk', time: first, chunk: { type: 'text-delta', index: 0, text: 'x' } }]);
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      time,
      data: {
        turn,
        step,
        message: { role: 'assistant', content: [], source: { kind: 'model' } },
        stream: records,
        usage: output === undefined ? undefined : { inputTokens: 10, outputTokens: output },
      },
    },
  };
}

/** durable assistant/attempt 条目（失败/重试尝试的 stream）。 */
function attempt({ turn = 1, step = 1, first, time }) {
  return {
    type: 'event',
    event: {
      type: 'assistant/attempt',
      time,
      data: {
        turn,
        step,
        stream: [{ type: 'chunk', time: first, chunk: { type: 'text-delta', index: 0, text: 'x' } }],
      },
    },
  };
}

/** 客户端即时出现的 live chunk 条目（应被忽略）。 */
function liveChunk(time) {
  return {
    type: 'transient',
    event: {
      type: 'assistant/live-chunk',
      time,
      seq: 99,
      data: { attemptId: 'a', turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'x' } },
    },
  };
}

/** 指定 turn/step/attempt 与 chunk 的 live chunk 条目。 */
function liveEvent({ turn = 1, step: stepNo = 1, time, chunk, attemptId = 'a' }) {
  return {
    type: 'transient',
    event: {
      type: 'assistant/live-chunk',
      time,
      seq: 99,
      data: { attemptId, turn, step: stepNo, chunk },
    },
  };
}

/** durable step/end 条目。 */
function stepEnd(turn, stepNo, time) {
  return { type: 'event', event: { type: 'step/end', time, data: { turn, step: stepNo } } };
}

/** 可推送窗口变化与会话 running 的内存事件源，供实时虚位用例驱动。 */
function speedSource(entries = [], { running = true } = {}) {
  let snapshot = { entries, hasMore: false, revision: 0, change: { kind: 'replace', entries: [] } };
  const listeners = new Set();
  const source = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  let sessionSnapshot = { running };
  const sessionListeners = new Set();
  const session = {
    getSnapshot: () => sessionSnapshot,
    subscribe(listener) { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; },
  };
  const setEntries = (next, change) => {
    snapshot = { entries: next, hasMore: false, revision: snapshot.revision + 1, change };
    for (const listener of [...listeners]) listener();
  };
  return {
    source,
    session,
    append(entry) {
      setEntries([...snapshot.entries, entry], { kind: 'append', entries: [entry] });
    },
    prepend(page) {
      setEntries([...page, ...snapshot.entries], { kind: 'prepend', entries: page });
    },
    replace(next) {
      setEntries(next, { kind: 'replace', entries: next });
    },
    settle(attemptId, entry) {
      const remaining = snapshot.entries.filter(candidate => (
        candidate.type !== 'transient' || candidate.event.data.attemptId !== attemptId
      ));
      if (entry !== undefined) remaining.push(entry);
      setEntries(remaining, {
        kind: 'settle-assistant',
        attemptId,
        ...(entry === undefined ? {} : { entry }),
      });
    },
    setRunning(value) {
      sessionSnapshot = { running: value };
      for (const listener of [...sessionListeners]) listener();
    },
  };
}

describe('summarizeEvents', () => {
  it('逐次折算 TTFT/ATPS，TTFT 等权平均、ATPS 加权平均', () => {
    const summary = summarizeEvents([
      step(1, 1, 1_000),
      message({ time: 2_100, first: 1_100, output: 50 }),
      step(1, 2, 3_000),
      message({ turn: 1, step: 2, time: 4_200, first: 3_200, output: 25 }),
      step(1, 3, 5_000),
      message({ turn: 1, step: 3, time: 5_800, first: 5_300, output: 10 }),
    ]);
    assert.equal(summary.calls, 3);
    assert.deepEqual(summary.samples.map((sample) => sample.ttftMs), [100, 200, 300]);
    assert.deepEqual(summary.ttft, { average: 200, last: 300, min: 100, max: 300 });
    // ATPS 用整次调用总用时：50/1.1 + 25/1.2 + 10/0.8，加权后 85/3.1s
    assert.deepEqual(summary.samples.map((sample) => sample.totalMs), [1_100, 1_200, 800]);
    assert.deepEqual(summary.samples.map((sample) => sample.atps), [50 / 1.1, 25 / 1.2, 10 / 0.8]);
    assert.deepEqual(summary.atps, { average: 85 / 3.1, last: 10 / 0.8, min: 10 / 0.8, max: 50 / 1.1 });
  });

  it('缺少 step/start 或 usage 时记为不可测量', () => {
    const summary = summarizeEvents([
      message({ time: 1_000, first: 900, output: 30 }), // 无 step/start
      step(1, 2, 2_000),
      message({ turn: 1, step: 2, time: 2_500, first: 2_300 }), // 无 usage
      step(1, 3, 3_000),
      message({ turn: 1, step: 3, time: 3_500, first: 3_500, output: 30 }), // 解码 0
      step(1, 4, 4_000),
      message({ turn: 1, step: 4, time: 5_000, first: 4_200, output: 40 }),
    ]);
    assert.equal(summary.calls, 4);
    assert.deepEqual(summary.samples.map((sample) => sample.ttftMs), [null, 300, 500, 200]);
    assert.deepEqual(summary.ttft, { average: 1_000 / 3, last: 200, min: 200, max: 500 });
    // 没有 step/start 或 usage 时 ATPS 不可测量；首 token 与消息同时刻但总用时有效时仍可测。
    assert.deepEqual(summary.samples.map((sample) => sample.atps), [null, null, 60, 40]);
    assert.deepEqual(summary.atps, { average: 70 / 1.5, last: 40, min: 40, max: 60 });
  });

  it('重试步用第一次 attempt 的首 token 计算 TTFT（与 dsh 口径一致）', () => {
    const summary = summarizeEvents([
      step(1, 1, 1_000),
      attempt({ first: 1_200, time: 1_300 }),
      message({ time: 2_200, first: 1_500, output: 20 }),
    ]);
    assert.equal(summary.calls, 1);
    assert.equal(summary.samples[0].ttftMs, 200);
    // ATPS 从 step/start 算到消息结束（含重试等待）：20 tokens / 1.2s
    assert.equal(summary.samples[0].totalMs, 1_200);
    assert.equal(summary.samples[0].atps, 20 / 1.2);
  });

  it('忽略 transient live chunk，空窗口返回空汇总', () => {
    assert.deepEqual(summarizeEvents([]), { samples: [], calls: 0, ttft: null, atps: null });
    const summary = summarizeEvents([step(1, 1, 0), liveChunk(50), message({ time: 1_000, first: 100, output: 10 })]);
    assert.equal(summary.calls, 1);
  });
});

describe('firstTokenTimeOf', () => {
  it('识别 raw delta 与打包 delta run 的第一个非空片段', () => {
    assert.equal(firstTokenTimeOf([
      { type: 'chunk', time: 100, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
      { type: 'chunk', time: 120, chunk: { type: 'text-delta', index: 0, text: '' } },
      { type: 'chunk', time: 130, chunk: { type: 'text-delta', index: 0, text: 'a' } },
    ]), 130);
    assert.equal(firstTokenTimeOf([
      { type: 'text-chunks', time0: 1_000, index: 0, dt: [10, 20], texts: ['', 'a', 'b'] },
    ]), 1_010);
    assert.equal(firstTokenTimeOf([
      { type: 'tool-call-chunks', time0: 2_000, index: 0, dt: [], id: 'call', name: 'bash', args: [''] },
    ]), 2_000);
    assert.equal(firstTokenTimeOf([]), null);
  });
});

describe('SpeedFold / createSpeedStore', () => {
  it('增量 append 只在调用完成时通知，step/start 与 live chunk 不通知', () => {
    let snapshot = {
      entries: [step(1, 1, 0), message({ time: 1_000, first: 100, output: 10 })],
      hasMore: false,
      revision: 0,
      change: { kind: 'replace', entries: [] },
    };
    const listeners = new Set();
    const source = {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const publish = (entries, change) => {
      snapshot = { entries: [...snapshot.entries, ...entries], hasMore: false, revision: snapshot.revision + 1, change };
      for (const listener of listeners) listener();
    };
    const handle = createSpeedStore(source);
    const seen = [];
    handle.store.subscribe(() => seen.push(handle.store.getSnapshot().calls));
    assert.equal(handle.store.getSnapshot().calls, 1);

    publish([step(1, 2, 2_000)], { kind: 'append', entries: [step(1, 2, 2_000)] });
    assert.deepEqual(seen, [], 'step/start 不应触发通知');
    publish([liveChunk(2_500)], { kind: 'append', entries: [liveChunk(2_500)] });
    assert.deepEqual(seen, [], 'live chunk 不应触发通知');
    const before = handle.store.getSnapshot();
    const done = message({ turn: 1, step: 2, time: 3_000, first: 2_200, output: 20 });
    publish([done], { kind: 'append', entries: [done] });
    assert.deepEqual(seen, [2], '调用完成应通知一次');
    assert.equal(handle.store.getSnapshot().calls, 2);
    // 旧快照的 samples 不能被后续 append 污染（否则图表 useMemo 会冻结）。
    assert.equal(before.samples.length, 1);
    assert.notEqual(before.samples, handle.store.getSnapshot().samples);

    handle.dispose();
  });

  it('settle-assistant 携带 durable message 时才计入调用', () => {
    const start = step(1, 1, 0);
    let snapshot = { entries: [start], hasMore: false, revision: 0, change: { kind: 'replace', entries: [] } };
    const listeners = new Set();
    const source = {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const handle = createSpeedStore(source);
    const done = message({ time: 1_000, first: 100, output: 10 });
    snapshot = {
      entries: [start, done],
      hasMore: false,
      revision: 1,
      change: { kind: 'settle-assistant', attemptId: 'a', entry: done },
    };
    for (const listener of listeners) listener();
    assert.equal(handle.store.getSnapshot().calls, 1);
    assert.equal(handle.store.getSnapshot().ttft.last, 100);
    handle.dispose();
  });

  it('reset 用完整窗口重建（处理前插历史与窗口替换）', () => {
    const fold = new SpeedFold([step(1, 1, 0), message({ time: 1_000, first: 100, output: 10 })]);
    assert.equal(fold.current.calls, 1);
    fold.reset([
      step(1, 1, 0),
      message({ time: 1_000, first: 100, output: 10 }),
      step(1, 2, 2_000),
      message({ turn: 1, step: 2, time: 3_000, first: 2_100, output: 20 }),
    ]);
    assert.equal(fold.current.calls, 2);
    assert.equal(fold.current.ttft.last, 100);
    assert.equal(fold.current.atps.last, 20 / 1);
  });
});

describe('格式化', () => {
  it('TTFT 按毫秒/秒切换精度', () => {
    assert.equal(formatTtft(0), '0ms');
    assert.equal(formatTtft(849.6), '850ms');
    assert.equal(formatTtft(1_000), '1.00s');
    assert.equal(formatTtft(12_340), '12.3s');
    assert.equal(formatTtft(Number.POSITIVE_INFINITY), '—');
  });

  it('tok/s 在 100 以上取整', () => {
    assert.equal(formatRate(8.44), '8.4');
    assert.equal(formatRate(42.25), '42.3');
    assert.equal(formatRate(127.8), '128');
    assert.equal(formatRate(Number.NaN), '—');
  });

  it('summarizeSamples 对空样本返回 null 指标', () => {
    assert.deepEqual(summarizeSamples([]), { samples: [], calls: 0, ttft: null, atps: null });
  });

  it('输出快照的 samples 是副本，不受源数组后续变更影响', () => {
    const source = [{ index: 1, time: 1, ttftMs: 100, atps: 8, outputTokens: 10, totalMs: 1_250 }];
    const summary = summarizeSamples(source);
    source.push({ index: 2, time: 2, ttftMs: 200, atps: 16, outputTokens: 20, totalMs: 1_250 });
    assert.equal(summary.samples.length, 1);
    assert.equal(summary.calls, 1);
  });
});

describe('PhaseTracker', () => {
  it('生成中 / 工具调用中 / 空闲随 running 与工具结果切换', () => {
    const tracker = new PhaseTracker();
    assert.equal(tracker.phase(false), 'idle');
    tracker.apply({ type: 'step/start', time: 1, data: { turn: 1, step: 1 } });
    assert.equal(tracker.phase(true), 'generating');
    assert.equal(tracker.phase(false), 'idle');
    tracker.apply({
      type: 'tool/call',
      time: 2,
      data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{}' },
    });
    assert.equal(tracker.phase(true), 'tools');
    tracker.apply({
      type: 'tool/result',
      time: 3,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: [] } },
    });
    assert.equal(tracker.phase(true), 'generating');
  });

  it('上下文压缩进行中与完成后', () => {
    const tracker = new PhaseTracker();
    tracker.apply({ type: 'compaction/start', time: 1, data: {} });
    assert.equal(tracker.phase(true), 'compacting');
    assert.equal(tracker.phase(false), 'idle');
    tracker.apply({ type: 'compaction/end', time: 2, data: {} });
    assert.equal(tracker.phase(false), 'compacted');
    assert.equal(tracker.phase(true), 'compacted');
    tracker.apply({ type: 'step/start', time: 3, data: { turn: 1, step: 1 } });
    assert.equal(tracker.phase(true), 'generating');
    assert.equal(tracker.phase(false), 'idle');
  });
});

describe('buildChartGeometry', () => {
  const samples = [0, 1, 2, 3].map((index) => ({
    index: index + 1,
    time: index,
    ttftMs: index === 1 ? null : 100 * (index + 1),
    atps: index === 3 ? null : 5 * (index + 1),
    outputTokens: 10,
    totalMs: 1_400,
  }));

  it('只给有效值画柱/点，TTFT 断点处断开折线', () => {
    const geometry = buildChartGeometry(samples, 272, 88);
    assert.equal(geometry.bars.length, 3);
    assert.equal(geometry.dots.length, 3);
    assert.equal(geometry.segments.length, 1);
    assert.equal(geometry.hits.length, 4);
    assert.equal(geometry.hits[0].width, geometry.hits[1].width);
    assert.ok(geometry.baseline > 0 && geometry.baseline < 88);
    assert.ok(geometry.midline > 0 && geometry.midline < geometry.baseline);
    for (const bar of geometry.bars) {
      assert.ok(bar.x >= 0 && bar.x + bar.width <= 272);
      assert.ok(bar.y >= 0 && bar.y + bar.height <= geometry.baseline + 0.01);
      assert.ok(bar.width >= 2);
    }
  });

  it('空样本与非法尺寸返回空几何', () => {
    const empty = { bars: [], segments: [], dots: [], hits: [], liveSlot: null, baseline: 0, midline: 0 };
    assert.deepEqual(buildChartGeometry([], 272, 88), empty);
    assert.deepEqual(buildChartGeometry(samples, 0, 88), empty);
  });

  it('进行中样本追加最后一列并输出整列虚位', () => {
    const live = {
      index: 5, time: 4, ttftMs: 200, atps: null, outputTokens: null, totalMs: 800, ttftFixed: false, estimatedTokens: false,
    };
    const items = [...samples, live];
    const geometry = buildChartGeometry(items, 272, 88, { sample: items.length - 1, ttftPending: true });
    assert.ok(geometry.liveSlot !== null);
    assert.equal(geometry.liveSlot.sample, 4);
    assert.equal(geometry.liveSlot.height, geometry.baseline - 7);
    assert.ok(geometry.liveSlot.x >= 0 && geometry.liveSlot.x + geometry.liveSlot.width <= 272);
    assert.equal(geometry.bars.length, 3, '尚无 ATPS 时只有虚位没有柱');
    assert.equal(geometry.dots.length, 4, '等待首个 token 时也画上涨中的 TTFT 点');
    assert.equal(geometry.dots.at(-1).sample, 4);
    assert.equal(buildChartGeometry(samples, 272, 88).liveSlot, null);
    const withValues = buildChartGeometry(
      [{ ...live, ttftMs: 120, atps: 7, ttftFixed: true }],
      272,
      88,
      { sample: 0, ttftPending: false },
    );
    assert.equal(withValues.bars.length, 1);
    assert.equal(withValues.dots.length, 1);
    assert.equal(withValues.liveSlot.sample, 0);
  });

  it('等待期 TTFT 点从 0 一直往上走，首 token 后固定且等待期不推高纵轴上界', () => {
    const live = (ttftMs, ttftFixed = false) => ({
      index: 1,
      time: 0,
      ttftMs,
      atps: null,
      outputTokens: null,
      totalMs: ttftMs,
      ttftFixed,
      estimatedTokens: false,
    });
    const pending = ttftMs => buildChartGeometry([live(ttftMs)], 272, 88, { sample: 0, ttftPending: true });
    const at0 = pending(0);
    const at1000 = pending(1_000);
    const at2500 = pending(2_500);
    const at5000 = pending(5_000);
    assert.equal(at0.dots[0].cy, at0.baseline, '0ms 时点在基线上');
    assert.ok(at1000.dots[0].cy < at0.dots[0].cy);
    assert.ok(at2500.dots[0].cy < at1000.dots[0].cy);
    assert.ok(at5000.dots[0].cy < at2500.dots[0].cy, '等待期纵轴不追着点走，点持续上升');
    assert.equal(pending(5_400).dots[0].cy, 7, '超出默认量程后夹在绘图区顶边，不出图');
    assert.equal(pending(6_000).dots[0].cy, 7);

    const fixed = buildChartGeometry([live(1_200, true)], 272, 88, { sample: 0, ttftPending: false });
    const settled = buildChartGeometry([live(1_200)], 272, 88);
    assert.ok(fixed.dots[0].cy > 7);
    assert.equal(fixed.dots[0].cy, settled.dots[0].cy, '固定、完成使用同一纵轴与位置');

    const done = { index: 1, time: 0, ttftMs: 500, atps: null, outputTokens: null, totalMs: 500 };
    const withDone = buildChartGeometry([done, live(400)], 272, 88, { sample: 1, ttftPending: true });
    const withoutLive = buildChartGeometry([done, live(400)], 272, 88);
    assert.equal(withDone.dots[0].cy, withoutLive.dots[0].cy, '已完成点在等待期位置不变');
  });
});


describe('speed：历史分页读完', () => {
  /** 造一个按页返回条目的会话面；页为每页新增的条目数。 */
  function historySession(pages, { open = 'open', noProgress = false } = {}) {
    let loaded = 0;
    let calls = 0;
    let pageIndex = 0;
    let hasMore = pages.length > 0;
    const session = {
      getSnapshot: () => ({ openState: open, hasMore, loadingOlder: false }),
      async loadOlder() {
        calls += 1;
        if (noProgress) return;
        const page = pages[pageIndex];
        if (page === undefined) { hasMore = false; return; }
        pageIndex += 1;
        loaded += page;
        hasMore = pageIndex < pages.length;
      },
    };
    return { session, loaded: () => loaded, calls: () => calls };
  }

  it('逐页读到 hasMore 为 false', async () => {
    const fake = historySession([2, 3, 4]);
    await drainOlderHistory(fake.session, fake.loaded, () => false);
    assert.equal(fake.loaded(), 9);
    assert.equal(fake.calls(), 3);
  });

  it('取消后不再继续加载', async () => {
    const fake = historySession([2, 3, 4]);
    await drainOlderHistory(fake.session, fake.loaded, () => fake.calls() >= 1);
    assert.equal(fake.loaded(), 2);
    assert.equal(fake.calls(), 1);
  });

  it('会话未打开时不加载', async () => {
    const fake = historySession([2, 3], { open: 'loading' });
    await drainOlderHistory(fake.session, fake.loaded, () => false);
    assert.equal(fake.calls(), 0);
  });

  it('一页没有进展时退出，避免空转', async () => {
    const fake = historySession([2, 3], { noProgress: true });
    await drainOlderHistory(fake.session, fake.loaded, () => false);
    assert.equal(fake.calls(), 1);
  });
});

describe('speed：进行中调用的实时虚位', () => {
  it('仅展开订阅时产出虚位；等待中 TTFT 从 0 随节拍上涨，首 token 后固定，输出与 usage 更新', () => {
    mock.timers.enable({ apis: ['Date', 'setInterval'] });
    mock.timers.setTime(1_700_000_000_000);
    const start = Date.now();
    const src = speedSource([]);
    const handle = createSpeedStore(src.source, src.session);
    try {
      assert.equal(handle.liveStore.getSnapshot(), null, '详情卡未展开（无订阅）时不产出虚位');
      const seen = [];
      const unsubscribe = handle.liveStore.subscribe(() => { seen.push(handle.liveStore.getSnapshot()); });
      try {
        src.append(step(1, 1, start));
        const placeholder = seen.at(-1);
        assert.ok(placeholder !== null, 'step/start 即出现虚位，不等 assistant/message');
        assert.equal(placeholder.index, 1);
        assert.equal(placeholder.time, start);
        assert.equal(placeholder.ttftMs, 0, '刚开始时 TTFT 点从 0 起步');
        assert.equal(placeholder.ttftFixed, false);
        assert.equal(placeholder.atps, null);
        assert.equal(placeholder.outputTokens, null);
        assert.equal(placeholder.totalMs, 0);
        assert.equal(placeholder.estimatedTokens, false);

        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        assert.equal(handle.liveStore.getSnapshot().ttftMs, 500, '等待期 TTFT 随已等待时间上涨');
        assert.equal(handle.liveStore.getSnapshot().ttftFixed, false);
        assert.equal(handle.liveStore.getSnapshot().atps, null);
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        assert.equal(handle.liveStore.getSnapshot().ttftMs, 1_000);
        assert.equal(handle.liveStore.getSnapshot().totalMs, 1_000);

        src.append(liveEvent({ time: Date.now(), chunk: { type: 'text-delta', index: 0, text: 'hello' } }));
        assert.equal(handle.liveStore.getSnapshot().ttftMs, 1_000, 'chunk 到达不立刻重渲染，等 0.5s 节拍');
        assert.equal(handle.liveStore.getSnapshot().ttftFixed, false);
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS - 1);
        assert.equal(handle.liveStore.getSnapshot().ttftFixed, false);
        mock.timers.tick(1);
        const afterFirst = handle.liveStore.getSnapshot();
        assert.equal(afterFirst.ttftMs, 1_000, '首个 token 到达后 TTFT 固定在等待值');
        assert.equal(afterFirst.ttftFixed, true);
        assert.equal(afterFirst.totalMs, 1_500);
        assert.equal(afterFirst.outputTokens, 2, '5 个字符按 4 字符 1 token 向上取整');
        assert.equal(afterFirst.estimatedTokens, true);
        assert.equal(afterFirst.atps, 2 / 1.5);
        const renders = seen.length;

        src.append(liveEvent({ time: Date.now(), chunk: { type: 'text-delta', index: 0, text: ' world!!' } }));
        assert.equal(seen.length, renders, '流式 chunk 只累加计数，不逐条通知');
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        const afterMore = handle.liveStore.getSnapshot();
        assert.equal(afterMore.ttftMs, 1_000, 'TTFT 不随后续 token 变化');
        assert.equal(afterMore.outputTokens, 4);
        assert.equal(afterMore.totalMs, 2_000);
        assert.ok(afterMore.atps > afterFirst.atps);

        src.append(liveEvent({
          time: Date.now(),
          chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 42 } },
        }));
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        const afterUsage = handle.liveStore.getSnapshot();
        assert.equal(afterUsage.outputTokens, 42);
        assert.equal(afterUsage.estimatedTokens, false);
        assert.equal(afterUsage.ttftMs, 1_000);
        assert.equal(afterUsage.ttftFixed, true);
        assert.equal(afterUsage.totalMs, 2_500);
        assert.equal(afterUsage.atps, 42 / 2.5);
      } finally {
        unsubscribe();
      }
      assert.equal(handle.liveStore.getSnapshot(), null, '收起退订即清空虚位');
    } finally {
      handle.dispose();
      mock.timers.reset();
    }
  });

  it('收起后不逐条跟踪输出，重新展开时从窗口恢复累计，且只按节拍通知', () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const start = Date.now() - 1_000;
    const src = speedSource([]);
    const handle = createSpeedStore(src.source, src.session);
    try {
      src.append(step(1, 1, start));
      src.append(liveEvent({ time: start + 200, chunk: { type: 'text-delta', index: 0, text: 'abcd' } }));
      assert.equal(handle.liveStore.getSnapshot(), null, '收起时不产出实时快照');
      let notifications = 0;
      const unsubscribe = handle.liveStore.subscribe(() => { notifications += 1; });
      try {
        const opened = handle.liveStore.getSnapshot();
        assert.ok(opened !== null, '展开即从窗口重建进行中虚位');
        assert.equal(notifications, 1);
        assert.equal(opened.ttftMs, 200, '展开前已到的首个 token 仍固定 TTFT');
        assert.equal(opened.outputTokens, 1, '展开时重放已进入窗口的 chunk');
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        assert.equal(notifications, 2, '展开时按 0.5s 节拍通知');
        src.append(liveEvent({ time: start + 400, chunk: { type: 'text-delta', index: 0, text: 'efgh' } }));
        assert.equal(notifications, 2, 'chunk 到达本身不触发通知');
      } finally {
        unsubscribe();
      }
      src.append(liveEvent({ time: start + 600, chunk: { type: 'text-delta', index: 0, text: 'ijkl' } }));
      mock.timers.tick(LIVE_SPEED_INTERVAL_MS * 4);
      assert.equal(handle.liveStore.getSnapshot(), null, '收起后不保留实时快照');
      let reopened = null;
      const stop = handle.liveStore.subscribe(() => { reopened = handle.liveStore.getSnapshot(); });
      try {
        reopened ??= handle.liveStore.getSnapshot();
        assert.ok(reopened !== null);
        assert.equal(reopened.outputTokens, 3, '重新展开时补上收起期间收到的 chunk');
        assert.equal(reopened.ttftMs, 200);
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
      } finally {
        stop();
      }
    } finally {
      handle.dispose();
      mock.timers.reset();
    }
  });

  it('会话停跑或 step/end 取消时撤掉虚位并停止定时器', () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const start = Date.now() - 500;
    const src = speedSource([]);
    const handle = createSpeedStore(src.source, src.session);
    try {
      src.append(step(1, 1, start));
      let notifications = 0;
      const unsubscribe = handle.liveStore.subscribe(() => { notifications += 1; });
      try {
        assert.ok(handle.liveStore.getSnapshot() !== null);
        src.append(liveEvent({ time: start + 100, chunk: { type: 'text-delta', index: 0, text: 'hi' } }));
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        assert.equal(handle.liveStore.getSnapshot().ttftMs, 100);
        const before = notifications;
        src.setRunning(false);
        assert.equal(handle.liveStore.getSnapshot(), null, '会话停跑隐藏虚位');
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS * 3);
        assert.equal(notifications, before + 1, '撤掉后不再有节拍通知');
        src.setRunning(true);
        assert.ok(handle.liveStore.getSnapshot() !== null, '重新运行且 step 未结束时恢复虚位');
        assert.equal(handle.liveStore.getSnapshot().ttftMs, 100);
        src.append(stepEnd(1, 1, Date.now()));
        assert.equal(handle.liveStore.getSnapshot(), null, 'step/end 取消时虚位消失');
        const afterCancel = notifications;
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS * 3);
        assert.equal(notifications, afterCancel, '取消后定时器已停');
      } finally {
        unsubscribe();
      }
    } finally {
      handle.dispose();
      mock.timers.reset();
    }
  });

  it('失败 attempt 结算后清零输出估算，TTFT 沿用 step 首个 token；完成后替换为实际样本', () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const start = Date.now() - 2_000;
    const src = speedSource([]);
    const handle = createSpeedStore(src.source, src.session);
    try {
      src.append(step(1, 1, start));
      const unsubscribe = handle.liveStore.subscribe(() => {});
      try {
        src.append(liveEvent({ time: start + 200, chunk: { type: 'text-delta', index: 0, text: 'abcd' }, attemptId: 'a' }));
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        assert.equal(handle.liveStore.getSnapshot().ttftMs, 200);
        assert.equal(handle.liveStore.getSnapshot().outputTokens, 1);

        src.settle('a', attempt({ first: start + 200, time: start + 500 }));
        const afterFailed = handle.liveStore.getSnapshot();
        assert.ok(afterFailed !== null);
        assert.equal(afterFailed.ttftMs, 200);
        assert.equal(afterFailed.outputTokens, null, '失败 attempt 的输出不再计入实时估算');
        assert.equal(afterFailed.atps, null);

        src.append(liveEvent({
          time: start + 900,
          chunk: { type: 'text-delta', index: 0, text: 'more text' },
          attemptId: 'b',
        }));
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS);
        const second = handle.liveStore.getSnapshot();
        assert.equal(second.ttftMs, 200, '第二次 attempt 的首 token 不改变 TTFT');
        assert.equal(second.outputTokens, 3, '只累计新 attempt 的 9 个字符');
        assert.equal(second.estimatedTokens, true);

        const done = message({ time: start + 1_600, first: start + 950, output: 30 });
        src.settle('b', done);
        assert.equal(handle.liveStore.getSnapshot(), null, '完成后虚位消失');
        const summary = handle.store.getSnapshot();
        assert.equal(summary.calls, 1);
        const sample = summary.samples[0];
        assert.equal(sample.ttftMs, 200, '最终口径取 durable attempt 的首 token');
        assert.equal(sample.totalMs, 1_600);
        assert.equal(sample.atps, 30 / 1.6);
        const settledAt = handle.liveStore.getSnapshot();
        mock.timers.tick(LIVE_SPEED_INTERVAL_MS * 3);
        assert.equal(handle.liveStore.getSnapshot(), settledAt, '完成后不再有节拍更新');
      } finally {
        unsubscribe();
      }
    } finally {
      handle.dispose();
      mock.timers.reset();
    }
  });

  it('历史前插保留当前累计，窗口替换按新窗口重建虚位', () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const start = Date.now() - 1_000;
    const src = speedSource([]);
    const handle = createSpeedStore(src.source, src.session);
    try {
      src.append(step(2, 1, start));
      src.append(liveEvent({
        turn: 2,
        time: start + 100,
        chunk: { type: 'text-delta', index: 0, text: 'abcd' },
      }));
      const unsubscribe = handle.liveStore.subscribe(() => {});
      try {
        assert.equal(handle.liveStore.getSnapshot().index, 1);
        assert.equal(handle.liveStore.getSnapshot().outputTokens, 1);
        src.prepend([
          step(1, 1, 0),
          message({ time: 1_000, first: 100, output: 10 }),
        ]);
        const afterPrepend = handle.liveStore.getSnapshot();
        assert.ok(afterPrepend !== null);
        assert.equal(afterPrepend.index, 2, '前插历史后编号随已完成调用数增加');
        assert.equal(afterPrepend.outputTokens, 1, '前插历史不重扫、不丢当前累计');
        assert.equal(afterPrepend.ttftMs, 100);

        src.replace([
          step(2, 1, start - 500),
          liveEvent({
            turn: 2,
            time: start - 300,
            chunk: { type: 'text-delta', index: 0, text: 'xyz' },
          }),
        ]);
        const afterReplace = handle.liveStore.getSnapshot();
        assert.ok(afterReplace !== null);
        assert.equal(afterReplace.index, 1);
        assert.equal(afterReplace.time, start - 500);
        assert.equal(afterReplace.ttftMs, 200);
        assert.equal(afterReplace.outputTokens, 1);

        src.replace([step(1, 1, 0), message({ time: 1_000, first: 100, output: 10 })]);
        assert.equal(handle.liveStore.getSnapshot(), null);
      } finally {
        unsubscribe();
      }
    } finally {
      handle.dispose();
      mock.timers.reset();
    }
  });

  it('pendingStep 跟踪：step/end、turn/end 与 assistant/message 会关闭，attempt 补首 token', () => {
    const fold = new SpeedFold([step(2, 1, 0)]);
    assert.deepEqual(fold.pendingStep, { key: '2:1', turn: 2, step: 1, startTime: 0, firstTokenTime: null });
    fold.appendEntry(attempt({ turn: 2, step: 1, first: 250, time: 300 }));
    assert.equal(fold.pendingStep.firstTokenTime, 250);
    fold.appendEntry({ type: 'event', event: { type: 'turn/end', time: 400, data: { turn: 2, reason: 'completed' } } });
    assert.equal(fold.pendingStep, null);
    fold.appendEntry(step(2, 2, 500));
    fold.appendEntry(stepEnd(2, 2, 600));
    assert.equal(fold.pendingStep, null);
    fold.appendEntry(step(2, 3, 700));
    fold.appendEntry(message({ turn: 2, step: 3, time: 900, first: 750, output: 1 }));
    assert.equal(fold.pendingStep, null);
  });
});
