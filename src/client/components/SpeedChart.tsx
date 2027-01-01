/**
 * 模型速度小图表（详情卡与会话面板「模型速度」分栏共用）：每次调用一根 ATPS 柱，TTFT 用折线叠加（两套纵轴各自缩放）；
 * 进行中的调用由上游在图表可见时订阅（详情卡展开或会话面板分栏显示），追加为最后一列虚线虚位、实时柱与 TTFT 点（等待首个
 * token 时点随已等待时间上涨，返回后固定）。
 *
 * 最多展示最近 50 次；鼠标移到任意一列上，浮出的读数卡固定在图表所在卡片外侧（详情卡或
 * 会话面板，不压住图形）显示该次调用的完整数据：默认先试右侧，会话面板贴右停靠时用
 * tipSide='left' 先试左侧，避免读数卡溢出视口。
 *
 * 传入整会话汇总时（会话面板分栏），图例在指标名后直接跟平均值，悬停或键盘聚焦图例项显示
 * 指标含义与平均/最近/最小/最大；不传时（输入区详情卡）图例只作色标，四项读数已在卡内表格里。
 */

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { clamp } from '../../utils.ts';
import { type NS } from '../locales.ts';
import {
  buildChartGeometry,
  formatRate,
  formatTtft,
  type LiveSpeedSample,
  type MetricSummary,
  type SpeedSample,
} from '../modelSpeed.ts';

import css from './SpeedChart.module.css';
import { Tooltip } from './Tooltip.tsx';
import shared from './UsageStatsCommon.module.css';

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots';

/** 图表最多展示的调用次数；更多时只保留最近一段。 */
const MAX_CHART_SAMPLES = 50;

/** 视图尺寸（宽度与详情卡内容区一致，高度给柱和点留出呼吸）。 */
const VIEW_WIDTH = 272;
const VIEW_HEIGHT = 88;

/** 读数卡宽度，以及它和详情卡、视口边缘的距离。 */
const TIP_WIDTH = 174;
const TIP_GAP = 8;
const TIP_EDGE = 8;
/** 首次测量前的估值（真实高度约 106px），只用于纵向夹紧。 */
const TIP_HEIGHT = 108;

/** 读数卡里的时间：本地时区的 MM/DD HH:mm:ss。 */
function formatCallTime(time: number): string {
  const date = new Date(time);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 图例的整会话汇总：平均值跟在指标名后，气泡里列出含义与平均/最近/最小/最大。 */
export interface SpeedChartStats {
  ttft: MetricSummary | null
  atps: MetricSummary | null
}

/** 图表的组件属性。 */
export interface SpeedChartProps {
  /** 当前会话的全部已完成调用样本（按时间顺序）。 */
  samples: readonly SpeedSample[]
  /** 进行中调用的实时样本；没有时 null，有则追加为最后一列虚位。 */
  live: LiveSpeedSample | null
  /** 本插件的翻译函数。 */
  t: TranslateNS<typeof NS>
  /** 读数卡优先展开的一侧：auto 先右后左（详情卡居中），left 先左后右（会话面板贴右停靠）。 */
  tipSide?: 'auto' | 'left'
  /** 整会话速度汇总；传入时图例显示平均值并带悬停说明，不传时图例只作色标。 */
  stats?: SpeedChartStats
}

/** 读数卡上的一行。 */
function TipRow({ kind, label, value }: { kind: 'ttft' | 'atps' | 'tokens' | 'total'; label: string; value: string }) {
  return (
    <div className={css.tipRow}>
      <span className={css.tipDot} data-kind={kind} aria-hidden />
      <span className={css.tipLabel}>{label}</span>
      <span className={css.tipValue}>{value}</span>
    </div>
  );
}

/** 读数卡的 fixed 坐标。 */
interface TipPosition {
  left: number
  top: number
}

/** 指标在整会话汇总里的一个读数；没有有效样本时为破折号。 */
function summaryValue(
  kind: 'ttft' | 'atps',
  summary: MetricSummary | null,
  pick: 'average' | 'last' | 'min' | 'max',
): string {
  if (summary === null) return '—';
  return kind === 'ttft' ? formatTtft(summary[pick]) : `${formatRate(summary[pick])} tok/s`;
}

/** 图例气泡里的一行读数。 */
function LegendTipRow({ label, value }: { label: string; value: string }) {
  return (
    <div className={shared.tipListRow}>
      <span className={shared.tipListKey}>{label}</span>
      <span className={shared.tipListVal}>{value}</span>
    </div>
  );
}

/** 图例项气泡：指标含义 + 平均/最近/最小/最大（整个会话口径）。 */
function legendTipContent(kind: 'ttft' | 'atps', stats: SpeedChartStats, t: TranslateNS<typeof NS>) {
  const summary = stats[kind];
  return (
    <div className={shared.tipPanel}>
      <div className={shared.tipHeader}>{t(kind === 'ttft' ? 'speed.chart.ttft' : 'speed.chart.atps')}</div>
      <div className={css.legendTipMeaning}>{t(kind === 'ttft' ? 'speed.help.ttft' : 'speed.help.atps')}</div>
      <div className={shared.tipList}>
        <LegendTipRow label={t('speed.panel.average')} value={summaryValue(kind, summary, 'average')} />
        <LegendTipRow label={t('speed.panel.last')} value={summaryValue(kind, summary, 'last')} />
        <LegendTipRow label={t('speed.panel.min')} value={summaryValue(kind, summary, 'min')} />
        <LegendTipRow label={t('speed.panel.max')} value={summaryValue(kind, summary, 'max')} />
      </div>
    </div>
  );
}

/** 图例的一项：色标 + 指标名；有整会话汇总时再跟平均值，并支持悬停/键盘聚焦查看说明气泡。 */
function LegendMetric({
  kind, label, stats, t,
}: {
  kind: 'ttft' | 'atps'
  label: string
  stats: SpeedChartStats | undefined
  t: TranslateNS<typeof NS>
}) {
  const item = (
    <span
      className={css.legendItem}
      data-interactive={stats === undefined ? undefined : 'true'}
      tabIndex={stats === undefined ? undefined : 0}
    >
      <span className={kind === 'ttft' ? css.swatchLine : css.swatchBar} aria-hidden />
      {label}
      {stats !== undefined && (
        <span className={css.legendAverage}>{summaryValue(kind, stats[kind], 'average')}</span>
      )}
    </span>
  );
  if (stats === undefined) return item;
  return (
    <Tooltip content={() => legendTipContent(kind, stats, t)} side="top">
      {item}
    </Tooltip>
  );
}

/** ATPS 柱 + TTFT 折线，悬停时在图表所在卡片（详情卡或会话面板）外侧显示该次调用的读数卡。 */
export function SpeedChart({ samples, live, t, tipSide = 'auto', stats }: SpeedChartProps) {
  const recent = useMemo(() => {
    const items: readonly (SpeedSample | LiveSpeedSample)[] = live === null ? samples : [...samples, live];
    return items.slice(-MAX_CHART_SAMPLES);
  }, [samples, live]);
  const liveIndex = live === null ? null : recent.length - 1;
  const liveFixed = live?.ttftFixed ?? true;
  const geometry = useMemo(
    () => buildChartGeometry(
      recent,
      VIEW_WIDTH,
      VIEW_HEIGHT,
      liveIndex === null ? null : { sample: liveIndex, ttftPending: !liveFixed },
    ),
    [recent, liveIndex, liveFixed],
  );
  const [hovered, setHovered] = useState<number | null>(null);
  const [tip, setTip] = useState<TipPosition | null>(null);
  const chartRef = useRef<SVGSVGElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const last = recent.length - 1;
  const active = hovered === null ? undefined : recent[hovered];
  const activeLive = live !== null && hovered === last;
  const ttftRising = live !== null && activeLive && !live.ttftFixed;
  const estimated = live !== null && activeLive && live.estimatedTokens;

  // 读数卡贴图表所在卡片（详情卡或会话面板）外侧：auto 先右后左（详情卡居中），
  // left 先左后右（会话面板贴右停靠，放右侧会溢出视口）；两侧都放不下时退到卡片上下方。
  useLayoutEffect(() => {
    if (hovered === null) {
      setTip(null);
      return;
    }
    const update = (): void => {
      const chart = chartRef.current;
      if (chart === null) return;
      const chartRect = chart.getBoundingClientRect();
      const panel = chart.closest('[role="dialog"], [data-session-panel]');
      const panelRect = (panel ?? chart).getBoundingClientRect();
      const height = tipRef.current?.offsetHeight ?? TIP_HEIGHT;
      const right = panelRect.right + TIP_GAP;
      const left = panelRect.left - TIP_GAP - TIP_WIDTH;
      const rightFits = right + TIP_WIDTH <= window.innerWidth - TIP_EDGE;
      const leftFits = left >= TIP_EDGE;
      let side: number | null = null;
      if (tipSide === 'left') {
        if (leftFits) side = left;
        else if (rightFits) side = right;
      } else if (rightFits) {
        side = right;
      } else if (leftFits) {
        side = left;
      }
      if (side !== null) {
        setTip({ left: side, top: clamp(chartRect.top, TIP_EDGE, window.innerHeight - height - TIP_EDGE) });
        return;
      }
      // 两侧都放不下（窗口很窄）：退到卡片正上方，上方也没位置就放正下方，横向对齐图表；
      // 上下同样越界时贴着视口夹紧，任何尺寸下读数卡都不溢出。
      const above = panelRect.top - TIP_GAP - height;
      const below = panelRect.bottom + TIP_GAP;
      let fallbackTop = chartRect.top;
      if (above >= TIP_EDGE) fallbackTop = above;
      else if (below <= window.innerHeight - height - TIP_EDGE) fallbackTop = below;
      setTip({
        left: clamp(chartRect.left, TIP_EDGE, window.innerWidth - TIP_WIDTH - TIP_EDGE),
        top: clamp(fallbackTop, TIP_EDGE, window.innerHeight - height - TIP_EDGE),
      });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [hovered, activeLive, tipSide]);

  return (
    <div className={css.wrap}>
      <div className={css.chartArea}>
        <svg
          ref={chartRef}
          className={css.chart}
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          role="img"
          aria-label={t('speed.chart.label')}
        >
          <line className={css.grid} x1={0} y1={geometry.midline} x2={VIEW_WIDTH} y2={geometry.midline} />
          <line className={css.grid} x1={0} y1={geometry.baseline} x2={VIEW_WIDTH} y2={geometry.baseline} />
          {geometry.liveSlot !== null && (
            <rect
              className={css.liveSlot}
              data-slot="true"
              aria-hidden
              x={geometry.liveSlot.x}
              y={geometry.liveSlot.y}
              width={geometry.liveSlot.width}
              height={geometry.liveSlot.height}
              rx={1.5}
            />
          )}
          {geometry.bars.map(bar => (
            <rect
              key={`bar-${recent[bar.sample]?.index ?? bar.sample}`}
              className={css.bar}
              data-bar="true"
              data-last={bar.sample === last ? 'true' : undefined}
              data-live={bar.sample === liveIndex ? 'true' : undefined}
              data-active={hovered === bar.sample ? 'true' : undefined}
              x={bar.x}
              y={bar.y}
              width={bar.width}
              height={bar.height}
              rx={1.5}
            />
          ))}
          {geometry.segments.map((points, index) => (
            <polyline key={`line-${index}`} className={css.line} points={points} />
          ))}
          {geometry.dots.map(dot => (
            <circle
              key={`dot-${recent[dot.sample]?.index ?? dot.sample}`}
              className={css.dot}
              data-last={dot.sample === last ? 'true' : undefined}
              data-live={dot.sample === liveIndex ? 'true' : undefined}
              data-pending={dot.sample === liveIndex && live !== null && !live.ttftFixed ? 'true' : undefined}
              data-active={hovered === dot.sample ? 'true' : undefined}
              cx={dot.cx}
              cy={dot.cy}
              r={recent.length > 24 ? 1.4 : 2}
            />
          ))}
          {/* 透明命中区放在最上层：细柱也能稳定悬停，且不干扰图形本身的绘制。 */}
          {geometry.hits.map(hit => (
            <rect
              key={`hit-${recent[hit.sample]?.index ?? hit.sample}`}
              className={css.hit}
              data-hit="true"
              x={hit.x}
              y={0}
              width={hit.width}
              height={VIEW_HEIGHT}
              onPointerEnter={() => { setHovered(hit.sample); }}
              onPointerLeave={() => { setHovered(null); }}
            />
          ))}
        </svg>
      </div>
      <div className={css.legend}>
        <span className={css.legendItems}>
          <LegendMetric kind="ttft" label={t('speed.chart.ttft')} stats={stats} t={t} />
          <LegendMetric kind="atps" label={t('speed.chart.atps')} stats={stats} t={t} />
        </span>
        {samples.length + (live === null ? 0 : 1) > MAX_CHART_SAMPLES && (
          <span className={css.recent}>{t('speed.chart.recent', { count: MAX_CHART_SAMPLES })}</span>
        )}
      </div>
      {active !== undefined && createPortal(
        <div
          ref={tipRef}
          className={css.tooltip}
          data-tip="true"
          style={{
            left: (tip ?? { left: 0, top: 0 }).left,
            top: (tip ?? { left: 0, top: 0 }).top,
            visibility: tip === null ? 'hidden' : 'visible',
          }}
        >
          <div className={css.tipTitle}>
            <span>{t('speed.readout.call', { index: active.index })}</span>
            {activeLive
              ? <span className={css.tipLive}>{t('speed.readout.live')}</span>
              : <span className={css.tipTime}>{formatCallTime(active.time)}</span>}
          </div>
          <TipRow
            kind="ttft"
            label={t('speed.readout.ttft')}
            value={active.ttftMs === null ? '—' : `${ttftRising ? '≈ ' : ''}${formatTtft(active.ttftMs)}`}
          />
          <TipRow
            kind="atps"
            label={t('speed.readout.atps')}
            value={active.atps === null ? '—' : `${estimated ? '≈ ' : ''}${formatRate(active.atps)} tok/s`}
          />
          <TipRow
            kind="tokens"
            label={t('speed.readout.tokens')}
            value={active.outputTokens === null ? '—' : `${estimated ? '≈ ' : ''}${active.outputTokens.toLocaleString()}`}
          />
          <TipRow
            kind="total"
            label={activeLive ? t('speed.readout.elapsed') : t('speed.readout.total')}
            value={active.totalMs === null ? '—' : formatTtft(active.totalMs)}
          />
          {activeLive && <div className={css.tipNote}>{t('speed.readout.liveNote')}</div>}
        </div>,
        document.body,
      )}
    </div>
  );
}
