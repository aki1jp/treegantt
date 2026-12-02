import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import type { Task } from '../../types/task';
import { useTaskStore } from '../../store/taskStore';
import { filterTasks } from '../../utils/sort';
import {
  calcGanttRange, calcLightningPoints,
  ganttTotalWidth, ZOOM_CONFIG, calcCriticalPath, buildCollapsedCriticalParents,
  buildMultiLevelHeaders, dateToX, getUniqueAssignees,
  calcParentSpanMap, assignMilestoneLanes, isMilestoneXVisible, measureMilestoneLabel,
} from '../../utils/ganttCalc';
import { buildTree, buildChildCountMap, flattenTree, buildRowNumberMap, calcAllEffectiveProgress, includeAncestors, resolveVisibleId } from '../../utils/taskTree';
import type { TreeNode } from '../../utils/taskTree';
import { milestoneColorOf } from '../../utils/taskColors';
import { mergeRefTasks } from '../../utils/refTasks';
import { useRefData } from '../../hooks/useRefData';
import { useProjectTaskData } from '../../hooks/useProjectTaskData';
import { calcVisibleRange, resolveAnchorRow, isAnchorMoved } from '../../utils/virtualRange';
import { useDowLabels } from '../../i18n/dow';
import { useTranslation } from '../../i18n/useTranslation';
import { ResourceView } from './ResourceView';
import { DependencyArrow } from './DependencyArrow';
import { TaskContextMenus, type DepCtxMenu } from './TaskContextMenus';
import { GanttTimelineHeader } from './GanttTimelineHeader';
import { GanttSvgBody } from './GanttSvgBody';
import { useRowDnd } from './useRowDnd';
import { useBarDrag } from './useBarDrag';
import { useLinkDrag } from './useLinkDrag';
import { WbsPanel } from './WbsPanel';
import { HEADER_ROW_H, WBS_COL_LABEL_KEYS } from './ganttChartConstants';
import { WBS_COL_DEFS, clampWbsColWidth, wbsColWidth, leadingWidth, type WbsColSizes, type WbsColWidths } from '../../utils/wbsLayout';

// バー移動/リサイズ/作成ドラッグ・依存リンクドラッグの状態は useBarDrag/useLinkDrag に分離（D4）。
// CREATE_DRAG_THRESHOLD_PX は既存の import 元（テスト等）互換のためここから再エクスポートする。
export { CREATE_DRAG_THRESHOLD_PX } from './useBarDrag';


// ── 階層展開ヘルパー ──────────────────────────────────
function collectCollapsedByDepth(nodes: TreeNode[], targetDepth: number, acc: Set<string>): void {
  for (const node of nodes) {
    if (node.depth >= targetDepth && node.children.length > 0) acc.add(node.task.id);
    collectCollapsedByDepth(node.children, targetDepth, acc);
  }
}

// ── メインコンポーネント ──────────────────────────────
interface Props {
  /** 現在のプロジェクトID。変化時にスクロールを先頭へリセットする（プロジェクト切替で先頭表示）。 */
  projectId?: string;
  onEditTask: (task: Task) => void;
  onDeleteTask: (id: string) => void;
  onInlineUpdate: (id: string, patch: Partial<Task>) => void;
  /** 親タスクのバードラッグで配下の日付を一括シフトする（§9.4） */
  onShiftSubtree?: (id: string, days: number) => void;
  onQuickAdd: (title: string) => Promise<void>;
  onAddSubTask: (parentId: string) => void;
  onAddSubMilestone?: (parentId: string) => void;
  /** クロスプロジェクト参照（§5.8）: 右クリックメニュー「🔗 参照を追加」（parentId は使わない） */
  onAddRef?: () => void;
  onReorder: (orders: { id: string; order: number; parentId?: string | null }[]) => Promise<void>;
  onCopyInsert: (source: Task, parentId: string | null, afterTaskId: string | null, beforeTaskId?: string | null) => Promise<void>;
  /** リソースビュー稼働率の実効キャパ（分/稼働日） */
  capacityMinutesPerDay?: number;
  /** リソースビュー稼働率の実効稼働日（0=日…6=土） */
  workingDays?: number[];
  /**
   * クロスプロジェクト参照（§5.8）: 後続（ドロップ先）が参照タスクのときの専用更新経路。
   * onInlineUpdate（useTasks.updateTask）は楽観的更新で `tasks` スロットを汚染するため使えない。
   */
  onUpdateExternalDeps?: (id: string, patch: Partial<Task>) => void;
  /** 参照先プロジェクトへジャンプする（コンテキストメニュー「参照先プロジェクトを開く」） */
  onOpenRefProject?: (projectId: string) => void;
  /** 参照を解除する（コンテキストメニュー「参照を解除」） */
  onRemoveRef?: (refTaskId: string) => void;
  /** 参照を再読み込みする（コンテキストメニュー「参照を再読み込み」） */
  onRefreshRefs?: () => void;
}

/** scrollTop の位置で一番上に見えている行のアンカー（行 ID と行内のずれ, §8.8） */
function anchorAt(
  rows: readonly { task: { id: string } }[], scrollTop: number, rowHeight: number,
): { id: string; offset: number } | null {
  if (rowHeight <= 0) return null;
  const idx = Math.max(0, Math.floor(scrollTop / rowHeight));
  const row = rows[idx];
  return row ? { id: row.task.id, offset: scrollTop - idx * rowHeight } : null;
}

export function GanttChart({
  projectId, onEditTask, onDeleteTask, onInlineUpdate, onShiftSubtree, onQuickAdd, onAddSubTask, onAddSubMilestone, onAddRef, onReorder, onCopyInsert,
  capacityMinutesPerDay, workingDays,
  onUpdateExternalDeps, onOpenRefProject, onRemoveRef, onRefreshRefs,
}: Props) {
  const {
    filterStatus, filterAssignee, filterPriority, filterColor, filterOverdue, filterSearch,
    zoomLevel, ganttStartDate, ganttPeriod,
    showLightningLine, showWeekend, showCriticalPath, showResourceView, showTodayLine, showMilestones, showChildCountBadge, milestoneHighlightColor, uiFontSize, uiRowHeight, ganttHeaderLevels, depArrowStyle,
    wbsPanelOpen, wbsHiddenCols,
    resourceViewHeight, setResourceViewHeight,
    setWbsPanelOpen, setWbsHiddenCols,
  } = useTaskStore();
  // クロスプロジェクト参照（§5.8）: 読み出しはストア直読みでなくこのフック経由に一本化する
  // （持ち主 refOwnerProjectId が projectId と不一致なら空を返す＝最終防衛線）
  const { refTasks, refProjects } = useRefData(projectId);
  // タスク本体も持ち主照合を通す（切替中の旧プロジェクトのタスクが参照扱いで描画されるのを防ぐ）
  const { tasks } = useProjectTaskData(projectId);

  const { t } = useTranslation();
  // 列見出しラベルは辞書から t() で引く（GanttChart/WbsPanel 共通の WBS_COL_LABEL_KEYS 経由, §9.11）
  const LEFT_COLS = WBS_COL_DEFS.map(c => ({ ...c, label: t(WBS_COL_LABEL_KEYS[c.key]) }));

  // クロスプロジェクト参照（§5.8）: 参照タスク＋合成グループ行を現プロジェクトのタスクに合成する。
  // displayTasks は filterTasks/includeAncestors の入力として使い、ツリー描画・依存矢印に反映する。
  // calcCriticalPath / ResourceView / 担当者候補は現プロジェクトのみ（`tasks`）を入力のまま保つ（§5.8 明記）。
  const displayTasks = useMemo(
    () => mergeRefTasks(tasks, refTasks, refProjects),
    [tasks, refTasks, refProjects],
  );

  // No. 列（表示専用の通し番号, §9.2）: 全展開・フィルタなしの displayTasks 基準で固定する。
  // filterStatus 等の他の状態には依存させず、フィルタ/折りたたみで詰め直さない。
  const rowNumberMap = useMemo(() => buildRowNumberMap(displayTasks), [displayTasks]);

  // マイルストーン行・本体の菱形は常に表示する。`showMilestones`（「マイル」トグル）は
  // ヘッダーのマイルストーン表示（◆マーカー行・日付セル強調・列ハイライト帯＝milestoneItems）のみ制御する。
  const sorted = useMemo(
    () => filterTasks(displayTasks, filterStatus, filterAssignee, filterPriority, filterSearch, filterColor, filterOverdue),
    [displayTasks, filterStatus, filterAssignee, filterPriority, filterSearch, filterColor, filterOverdue],
  );
  // 現プロジェクトのみの絞り込み結果（クリティカルパス・リソースビュー用, §5.8）
  const sortedOwn = useMemo(
    () => filterTasks(tasks, filterStatus, filterAssignee, filterPriority, filterSearch, filterColor, filterOverdue),
    [tasks, filterStatus, filterAssignee, filterPriority, filterSearch, filterColor, filterOverdue],
  );
  // tasks が変わっても内容が同じなら前回の配列参照を維持する
  // （全行に渡る props のため、参照が変わると React.memo が全行で無効化される）
  const assigneeOptionsRaw = useMemo(() => getUniqueAssignees(tasks), [tasks]);
  const assigneeOptionsRef = useRef(assigneeOptionsRaw);
  if (
    assigneeOptionsRaw.length !== assigneeOptionsRef.current.length ||
    assigneeOptionsRaw.some((a, i) => a !== assigneeOptionsRef.current[i])
  ) {
    assigneeOptionsRef.current = assigneeOptionsRaw;
  }
  const assigneeOptions = assigneeOptionsRef.current;

  // 列幅（タイトル・担当者はドラッグでリサイズ可）
  // store に置いてプロジェクト切替（アンマウント）をまたいで維持する（永続化・全プロジェクト共通, §7.1）
  const colWidths = useTaskStore(s => s.wbsColWidths);
  const setColWidths = useTaskStore(s => s.setWbsColWidths);
  const [colResize, setColResize] = useState<{ key: string; startX: number; startWidth: number } | null>(null);
  const colResizeRef = useRef<typeof colResize>(null);
  useEffect(() => { colResizeRef.current = colResize; }, [colResize]);

  // フォントサイズに連動した日付列幅 (YYYY-MM-DD の10文字が収まる幅)
  const dateColWidth = 80 + (uiFontSize - 11) * 5; // 11px→80, 13px→90, 15px→100

  // WBS 列サイズ（列定義からの導出の単一の真実源, §9.2）。ヘッダー・行・クイック
  // 追加行・LEFT_TOTAL・行 D&D の位置計算はすべてこの sizes を経由する。
  const sizes: WbsColSizes = { colWidths, dateColWidth };

  const visibleLeftCols = LEFT_COLS.filter(c => !wbsHiddenCols.includes(c.key));
  const LEFT_TOTAL = wbsPanelOpen
    ? visibleLeftCols.reduce((s, c) => s + wbsColWidth(c.key, sizes), 0)
    : leadingWidth(visibleLeftCols, sizes);
  // WBS パネル左端から title 列までの実測オフセット（既定 72px）。行 D&D のインデント
  // 判定・ドロップラインの位置計算に使う（列の表示 ON/OFF・リサイズに追従させる）。
  const titleLeadingWidth = leadingWidth(visibleLeftCols, sizes);

  const handleColMouseMove = useCallback((e: MouseEvent) => {
    const cr = colResizeRef.current;
    if (!cr) return;
    const key = cr.key as keyof WbsColWidths;
    const next = clampWbsColWidth(key, cr.startWidth + e.clientX - cr.startX, window.innerWidth);
    // 上限・下限に張り付いて値が変わらないときは同じ参照を返し、購読側の再描画を起こさない
    setColWidths(prev => (prev[key] === next ? prev : { ...prev, [key]: next }));
  }, [setColWidths]);

  const handleColMouseUp = useCallback(() => setColResize(null), []);

  useEffect(() => {
    if (!colResize) return;
    window.addEventListener('mousemove', handleColMouseMove);
    window.addEventListener('mouseup', handleColMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleColMouseMove);
      window.removeEventListener('mouseup', handleColMouseUp);
    };
  }, [colResize, handleColMouseMove, handleColMouseUp]);

  const [collapsed, setCollapsed] = useState(new Set<string>());
  // フィルタ一致タスク＋ツリー構造保持のための表示専用祖先（§9.3）。折りたたみ状態には依存しない
  // 「概念上のツリー全ノード」であり、resolveVisibleId の親チェーン遡り（§8.5）は折りたたみで
  // 隠れているノードも辿る必要があるため、taskById もここから構築する（flatRows からは作らない）。
  const treeTasks = useMemo(() => includeAncestors(sorted, displayTasks), [sorted, displayTasks]);
  const { roots, childCount: treeChildCount } = useMemo(() => buildTree(treeTasks), [treeTasks]);
  // 親判定（子を持つか）はフィルタ前の全タスク基準（§9.3）。ツリー構造・表示行は上のフィルタ後ベースのまま。
  const childCount = useMemo(() => buildChildCountMap(displayTasks), [displayTasks]);
  // 全タスクでは子を持つが表示中の子が 0 件の親 → 直接の子の件数（§9.3）
  const hiddenChildCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const [id, n] of childCount) if ((treeChildCount.get(id) ?? 0) === 0 && n > 0) m.set(id, n);
    return m;
  }, [childCount, treeChildCount]);
  const flatRows = useMemo(() => flattenTree(roots, collapsed), [roots, collapsed]);

  const collapseAll    = () => setCollapsed(new Set(treeChildCount.keys()));
  const expandAll      = () => setCollapsed(new Set());
  const expandToDepth  = (depth: number) => {
    const acc = new Set<string>();
    collectCollapsedByDepth(roots, depth, acc);
    setCollapsed(acc);
  };

  const start  = ganttStartDate || undefined;
  const period = ganttPeriod    || undefined;
  // range の min/max は Date オブジェクトで全 GanttBar に渡るため、
  // 値（時刻）が同じなら前回の参照を維持して React.memo の無効化を防ぐ
  const rangeRaw = useMemo(
    () => calcGanttRange(start, period, zoomLevel),
    [start, period, zoomLevel],
  );
  const rangeRef = useRef(rangeRaw);
  if (
    rangeRaw.min.getTime() !== rangeRef.current.min.getTime() ||
    rangeRaw.max.getTime() !== rangeRef.current.max.getTime()
  ) {
    rangeRef.current = rangeRaw;
  }
  const { min, max } = rangeRef.current;
  const totalWidth = useMemo(
    () => ganttTotalWidth(zoomLevel, start, period),
    [zoomLevel, start, period],
  );
  const dowLabels = useDowLabels();
  const headerRows = useMemo(
    () => buildMultiLevelHeaders(min, max, zoomLevel, ganttHeaderLevels, dowLabels),
    [min, max, zoomLevel, ganttHeaderLevels, dowLabels],
  );

  const taskIndex = useMemo(() => new Map(flatRows.map(({ task }, i) => [task.id, i])), [flatRows]);
  // sorted（フィルタ結果）だけから作ると、フィルタで一致しないがツリー構造保持のため表示される
  // 祖先（includeAncestors）が抜け落ち、resolveVisibleId が解決した ID がここに存在しない事態に
  // なる（§8.5）。treeTasks は折りたたみに依存しないため、折りたたみで隠れた祖先チェーンの遡りにも使える。
  const taskById  = useMemo(() => new Map(treeTasks.map(t => [t.id, t])), [treeTasks]);
  const totalHeight = (flatRows.length + 1) * uiRowHeight;

  const { dayWidth } = ZOOM_CONFIG[zoomLevel];

  // 土日列
  const weekendXs = useMemo(() => {
    const xs: number[] = [];
    if (!showWeekend) return xs;
    let curTime = min.getTime();
    const endTime = max.getTime();
    while (curTime < endTime) {
      const dow = new Date(curTime).getDay();
      if (dow === 0 || dow === 6) {
        xs.push(Math.round((curTime - min.getTime()) / 86400000) * dayWidth);
      }
      curTime += 86400000;
    }
    return xs;
  }, [showWeekend, min, max, dayWidth]);

  // ヘッダーのマイルストーン表示（◆マーカー行・日付セル強調・列ハイライト帯）。
  // 「マイル」トグル（showMilestones）が OFF のときは空にして一式を非表示にする。
  const milestoneItems = useMemo(() => !showMilestones ? [] : assignMilestoneLanes(
    sorted
      .filter(t => t.isMilestone && !!t.startDate)
      .map(t => ({
        x: dateToX(t.startDate!, min, zoomLevel),
        title: t.title,
        color: milestoneColorOf(t.titleColor, milestoneHighlightColor),
      }))
      // 開始日変更・表示期間で描画範囲外（見切れ）になったものは多段から除外する。
      .filter(m => isMilestoneXVisible(m.x, dayWidth, totalWidth)),
    (title) => measureMilestoneLabel(title, 11),
  ), [sorted, min, zoomLevel, showMilestones, milestoneHighlightColor, dayWidth, totalWidth]);
  const milestoneXSet = useMemo(() => new Set(milestoneItems.map(m => m.x)), [milestoneItems]);
  // 日付セル強調用に x→色（個別優先）を引けるようにする。同一 x に複数ある場合は後勝ち。
  const milestoneColorByX = useMemo(
    () => new Map(milestoneItems.map(m => [m.x, m.color])),
    [milestoneItems],
  );
  const milestoneLaneH = 20;
  const milestoneLaneCount = milestoneItems.length > 0
    ? Math.max(...milestoneItems.map(m => m.lane)) + 1
    : 0;
  const milestoneHeaderH = milestoneLaneCount > 0 ? milestoneLaneCount * milestoneLaneH : 0;
  const totalHeaderH = headerRows.length * HEADER_ROW_H + milestoneHeaderH + 2;

  // 親タスクの進捗・表示スパン事前計算（O(N) 1パス版）
  // フィルタ前の全タスク基準（§9.3）: 非表示の子も集計に含める。
  const progressMap   = useMemo(() => calcAllEffectiveProgress(displayTasks), [displayTasks]);
  const parentSpanMap = useMemo(() => calcParentSpanMap(displayTasks), [displayTasks]);

  // 実効日付ヘルパー: 親タスク（子を持つ）は表示スパン（parentSpanMap）、葉は生値を返す。
  // ガントバー・依存矢印・コネクタドット等の座標を親サマリーバーの描画位置と一致させる。
  const effStartDate = useCallback((t: Task): string | null =>
    (childCount.get(t.id) ?? 0) > 0 ? (parentSpanMap.get(t.id)?.startDate ?? t.startDate) : t.startDate,
    [childCount, parentSpanMap]);
  const effEndDate = useCallback((t: Task): string | null =>
    (childCount.get(t.id) ?? 0) > 0 ? (parentSpanMap.get(t.id)?.endDate ?? t.endDate) : t.endDate,
    [childCount, parentSpanMap]);

  // イナズマライン
  const lightningPoints = useMemo(() => calcLightningPoints(
    flatRows.map(r => ({
      task: r.task,
      effectiveProgress: progressMap.get(r.task.id) ?? 0,
      hasChildren: (childCount.get(r.task.id) ?? 0) > 0,
      // 表示中の子が無い親（子が全てフィルタで非表示）は、子が頂点を描かないので折りたたみ時と同様に親自身で頂点を持つ
      isCollapsed: collapsed.has(r.task.id) || hiddenChildCount.has(r.task.id),
      effectiveStart: effStartDate(r.task),
      effectiveEnd:   effEndDate(r.task),
    })),
    min,
    zoomLevel,
    uiRowHeight,
  ), [flatRows, progressMap, childCount, hiddenChildCount, collapsed, effStartDate, effEndDate, min, zoomLevel, uiRowHeight]);

  // クリティカルパス（現プロジェクトのみ, §5.8）
  const criticalSet = useMemo(
    () => (showCriticalPath ? calcCriticalPath(sortedOwn) : new Set<string>()),
    [showCriticalPath, sortedOwn],
  );
  const collapsedCriticalParents = useMemo(
    () => (showCriticalPath
      ? buildCollapsedCriticalParents(sorted, criticalSet, collapsed)
      : new Set<string>()),
    [showCriticalPath, sorted, criticalSet, collapsed],
  );


  // バー移動/リサイズ/作成ドラッグ・依存リンクドラッグの状態は useBarDrag/useLinkDrag に分離（下記）。
  const [barCtxMenu, setBarCtxMenu] = useState<{ x: number; y: number; taskId: string } | null>(null);
  const [rowCtxMenu, setRowCtxMenu] = useState<{ x: number; y: number; taskId: string } | null>(null);
  const [titleHeaderCtxMenu, setTitleHeaderCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [depCtxMenu, setDepCtxMenu] = useState<DepCtxMenu | null>(null);

  // ── 行 D&D（ソートなし時の並び替え） ─────────────────
  const {
    wbsPanelRef, rowDragId, rowDropIdx, rowDropDepth, rowDropTarget,
    copiedTask, setCopiedTask,
    clearDrop, handleRowDragStart, handleRowDragOver, handleRowDrop,
  } = useRowDnd({ flatRows, allTasks: displayTasks, onReorder, onCopyInsert, currentProjectId: projectId, titleLeadingWidth });

  const svgRef = useRef<SVGSVGElement>(null);
  const wbsBodyRef      = useRef<HTMLDivElement>(null);
  const ganttPanelRef   = useRef<HTMLDivElement>(null);
  const ganttHeaderRef  = useRef<HTMLDivElement>(null);
  const workloadScrollRef = useRef<HTMLDivElement>(null);

  // flatRows / taskById / childCount の最新値を ref に保持（安定コールバックの stale closure 防止）
  const flatRowsRef   = useRef(flatRows);
  const taskByIdRef   = useRef(taskById);
  const childCountRef = useRef(childCount);
  const parentSpanMapRef = useRef(parentSpanMap);
  useEffect(() => { flatRowsRef.current     = flatRows;     }, [flatRows]);
  useEffect(() => { taskByIdRef.current     = taskById;     }, [taskById]);
  useEffect(() => { childCountRef.current   = childCount;   }, [childCount]);
  useEffect(() => { parentSpanMapRef.current = parentSpanMap; }, [parentSpanMap]);

  // ── 依存リンクドラッグ（コネクタドット→別バーへドロップ） ──
  const {
    linkDragState, linkDragStateRef, hoveredBarId, setHoveredBarId,
    startLinkDrag, cancelLinkDrag,
  } = useLinkDrag({
    svgRef, uiRowHeight, flatRowsRef, taskByIdRef, childCountRef, parentSpanMapRef,
    onInlineUpdate, onUpdateExternalDeps, currentProjectId: projectId,
  });

  // ── バー移動・左右リサイズ・作成ドラッグ ──
  const {
    dragState, dragPreview, dragStateRef, suppressClickRef,
    handleBarMoveStart, handleBarResizeLeftStart, handleBarResizeRightStart,
    startCreateDrag, cancelDrag,
  } = useBarDrag({ dayWidth, min, onInlineUpdate, onShiftSubtree, parentSpanMapRef, childCountRef, taskByIdRef, linkDragStateRef, ganttPanelRef, currentProjectId: projectId });

  // App から渡るコールバックは再レンダリングごとに再生成されるため、
  // 最新値 ref + 安定 useCallback に変換して React.memo 行コンポーネントへ渡す
  const onEditTaskRef     = useRef(onEditTask);
  const onInlineUpdateRef = useRef(onInlineUpdate);
  useEffect(() => {
    onEditTaskRef.current     = onEditTask;
    onInlineUpdateRef.current = onInlineUpdate;
  });
  const handleInlineUpdate = useCallback(
    (id: string, patch: Partial<Task>) => onInlineUpdateRef.current(id, patch),
    [],
  );
  const handleRowContextMenu = useCallback((x: number, y: number, taskId: string) => {
    setRowCtxMenu({ x, y, taskId });
    setBarCtxMenu(null);
  }, []);
  const handleBarClick = useCallback((task: Task) => {
    if (!dragStateRef.current && !linkDragStateRef.current && !suppressClickRef.current) onEditTaskRef.current(task);
  }, [dragStateRef, linkDragStateRef, suppressClickRef]);

  // ガントパネルの水平スクロールバー高さを検出してWBSスクロール同期ズレを防止
  const [hScrollbarH, setHScrollbarH] = useState(0);
  useEffect(() => {
    const el = ganttPanelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setHScrollbarH(el.offsetHeight - el.clientHeight);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ガントヘッダーの実際の高さを計測して WBS ヘッダーに同期
  const [ganttHeaderH, setGanttHeaderH] = useState(0);
  useEffect(() => {
    const el = ganttHeaderRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setGanttHeaderH(el.offsetHeight);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ── 行仮想化（v2.64）: スクロール位置とビューポート高さを state 化 ──
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(800); // ResizeObserver 非対応環境のフォールバック
  const pendingScrollTopRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  // 先頭行アンカー（§8.8）: ユーザーのスクロール時に一番上の行 ID と行内のずれを記録する
  const anchorRef = useRef<{ id: string; offset: number } | null>(null);
  // アンカー復元でプログラム的に設定した scrollTop（その scroll イベントではアンカーを更新しない）
  const programmaticScrollTopRef = useRef<number | null>(null);

  useEffect(() => {
    const el = ganttPanelRef.current;
    if (!el) return;
    const update = () => setViewportH(el.clientHeight || 800);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // プロジェクト切替時はスクロールを先頭へ戻す。新しいプロジェクトを先頭から表示し、
  // 旧プロジェクトの過大な scrollTop が残って可視範囲が空＝白画面になるのも防ぐ。
  useEffect(() => {
    if (ganttPanelRef.current) ganttPanelRef.current.scrollTop = 0;
    if (wbsBodyRef.current)    wbsBodyRef.current.scrollTop = 0;
    pendingScrollTopRef.current = 0;
    anchorRef.current = null;
    setScrollTop(0);
  }, [projectId]);

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    if (wbsBodyRef.current) wbsBodyRef.current.scrollTop = e.currentTarget.scrollTop;
    // アンカーはユーザーのスクロールでのみ更新する（復元による scroll イベントは除外, §8.8）
    const programmatic = programmaticScrollTopRef.current;
    programmaticScrollTopRef.current = null;
    if (programmatic === null || Math.abs(e.currentTarget.scrollTop - programmatic) >= 1) {
      // 表示行 0 件（内容縮小で 0 にクランプ）では先頭行が無いのでアンカーを保持する
      const anchor = anchorAt(flatRows, e.currentTarget.scrollTop, uiRowHeight);
      if (anchor) anchorRef.current = anchor;
    }
    if (workloadScrollRef.current) workloadScrollRef.current.scrollLeft = e.currentTarget.scrollLeft;
    // 可視範囲更新は rAF でスロットル（非対応環境は即時反映）
    pendingScrollTopRef.current = e.currentTarget.scrollTop;
    if (typeof requestAnimationFrame !== 'function') {
      setScrollTop(pendingScrollTopRef.current);
    } else if (scrollRafRef.current === null) {
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        setScrollTop(pendingScrollTopRef.current);
      });
    }
  }

  // 表示行が変わったら（フィルタ・折りたたみ・WebSocket 反映など）一番上の行を維持する（§8.8）。
  // 描画前（layout effect）にスクロール位置を合わせ、行が入れ替わるちらつきを出さない。
  const prevFlatRowsRef = useRef(flatRows);
  const prevRowHeightRef = useRef(uiRowHeight);
  const prevAnchorProjectIdRef = useRef(projectId);
  useLayoutEffect(() => {
    const prev = prevFlatRowsRef.current;
    const prevRowHeight = prevRowHeightRef.current;
    prevFlatRowsRef.current = flatRows;
    prevRowHeightRef.current = uiRowHeight;
    if (prev === flatRows && prevRowHeight === uiRowHeight) return;
    // プロジェクト切替は先頭リセット（上の effect）を優先する。
    // 切替後に最初に表示行が変わった時点で判定し、アンカーを破棄して 1 回だけ復元を見送る。
    if (prevAnchorProjectIdRef.current !== projectId) {
      prevAnchorProjectIdRef.current = projectId;
      anchorRef.current = null;
      return;
    }
    const recorded = anchorRef.current ?? anchorAt(prev, pendingScrollTopRef.current, prevRowHeight);
    const panel = ganttPanelRef.current;
    if (!recorded || !panel) return;
    const rowIds = flatRows.map(r => r.task.id);
    const prevRowIds = prev.map(r => r.task.id);
    // アンカー行そのものが移動（D&D 等）したら追従せず、ピクセル位置を維持してアンカーを取り直す
    if (isAnchorMoved(recorded.id, prevRowIds, rowIds)) {
      anchorRef.current = anchorAt(flatRows, panel.scrollTop, uiRowHeight) ?? recorded;
      return;
    }
    // 行高が変わったら行内のずれを比で換算する
    const anchor = prevRowHeight === uiRowHeight || prevRowHeight <= 0
      ? recorded
      : { id: recorded.id, offset: Math.floor(recorded.offset * uiRowHeight / prevRowHeight) };
    const resolved = resolveAnchorRow(anchor.id, rowIds, rowNumberMap, prevRowIds);
    if (!resolved) return;
    // 代替行に合わせてもアンカーは書き換えない（元の行が再表示されたら元の行に戻す）
    anchorRef.current = anchor;
    const target = resolved.index * uiRowHeight + (resolved.exact ? anchor.offset : 0);
    // 同じ位置なら代入しない（慣性スクロールを止めないため）
    if (Math.abs(panel.scrollTop - target) < 1) return;
    panel.scrollTop = target;
    const actual = panel.scrollTop; // ブラウザのクランプ後の実値
    programmaticScrollTopRef.current = actual;
    if (wbsBodyRef.current) wbsBodyRef.current.scrollTop = actual;
    pendingScrollTopRef.current = actual;
    setScrollTop(actual);
  }, [flatRows, projectId, rowNumberMap, uiRowHeight]);

  const { start: vStart, end: vEnd } = useMemo(
    () => calcVisibleRange(scrollTop, viewportH, uiRowHeight, flatRows.length),
    [scrollTop, viewportH, uiRowHeight, flatRows.length],
  );

  // 依存関係矢印（折りたたみ時は可視祖先へリダイレクト・可視範囲と交差するもののみ描画）
  const dependencyArrows = useMemo(() => {
    const seen = new Set<string>();
    return sorted.flatMap(task =>
      task.predecessors.flatMap(predId => {
        const fromId = resolveVisibleId(predId, taskIndex, taskById);
        const toId   = resolveVisibleId(task.id, taskIndex, taskById);
        if (!fromId || !toId || fromId === toId) return [];
        const key = `${fromId}->${toId}`;
        if (seen.has(key)) return [];
        seen.add(key);
        const fromIdx = taskIndex.get(fromId)!;
        const toIdx   = taskIndex.get(toId)!;
        if (Math.max(fromIdx, toIdx) < vStart || Math.min(fromIdx, toIdx) >= vEnd) return [];
        const fromTask = taskById.get(fromId)!;
        const toTask   = taskById.get(toId)!;
        // 端点が親（子を持つ）の場合は親バーと同じ表示スパン（parentSpanMap）で端点を計算する
        return [
          <DependencyArrow key={key}
            fromTask={fromTask} toTask={toTask} minDate={min}
            fromEndDate={effEndDate(fromTask)} toStartDate={effStartDate(toTask)}
            zoom={zoomLevel} taskIndex={taskIndex} rowHeight={uiRowHeight}
            isCritical={criticalSet.has(fromId) && criticalSet.has(toId)}
            style={depArrowStyle} />,
        ];
      })
    );
  }, [sorted, taskIndex, taskById, effStartDate, effEndDate, min, zoomLevel, uiRowHeight, criticalSet, depArrowStyle, vStart, vEnd]);

  // WBSパネル上のホイール操作をガントパネルに転送（WBSはoverflow:hiddenのため）
  function handleWbsWheel(e: React.WheelEvent<HTMLDivElement>) {
    if (ganttPanelRef.current) {
      ganttPanelRef.current.scrollTop  += e.deltaY;
      ganttPanelRef.current.scrollLeft += e.deltaX;
    }
  }

  // SVG へのネイティブ contextmenu リスナー（React 合成イベントは SVG で不安定なため）
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    function handleContextMenu(e: MouseEvent) {
      e.preventDefault();
      // 依存矢印の右クリック判定を先に行う
      const depEl = (e.target as Element).closest('[data-dep-from]');
      if (depEl) {
        const fromId = depEl.getAttribute('data-dep-from')!;
        const toId   = depEl.getAttribute('data-dep-to')!;
        setDepCtxMenu({ x: e.clientX, y: e.clientY, fromTaskId: fromId, toTaskId: toId });
        setBarCtxMenu(null);
        setRowCtxMenu(null);
        return;
      }
      const el = (e.target as Element).closest('[data-task-id]');
      if (!el) return;
      const taskId = el.getAttribute('data-task-id');
      if (taskId) { setBarCtxMenu({ x: e.clientX, y: e.clientY, taskId }); setRowCtxMenu(null); }
    }
    svg.addEventListener('contextmenu', handleContextMenu);
    return () => svg.removeEventListener('contextmenu', handleContextMenu);
  }, []);

  // どちらかのコンテキストメニューが開いている間、mousedown で両方を閉じる
  useEffect(() => {
    if (!barCtxMenu && !rowCtxMenu) return;
    const close = () => { setBarCtxMenu(null); setRowCtxMenu(null); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [barCtxMenu, rowCtxMenu]);

  useEffect(() => {
    if (!depCtxMenu) return;
    const close = () => setDepCtxMenu(null);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [depCtxMenu]);

  useEffect(() => {
    if (!titleHeaderCtxMenu) return;
    const close = () => setTitleHeaderCtxMenu(null);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [titleHeaderCtxMenu]);

  // Escape キーでバー移動/リサイズ・リンクドラッグ双方をキャンセル（各フックの cancel* に委譲）
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        cancelDrag();
        cancelLinkDrag();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancelDrag, cancelLinkDrag]);

  const toggleCollapse = useCallback((id: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const canStartLink = !!hoveredBarId && !linkDragState && !dragState;

  return (
    <div style={{
      flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden',
      cursor: dragState ? 'grabbing' : colResize ? 'col-resize' : 'default',
    }}>

    {/* ── メインエリア（WBS + ガント）── */}
    <div data-testid="gantt-chart-body" style={{ flex: 1, display: 'flex', overflow: 'hidden', minHeight: 120 }}>

      {/* ── WBS 左パネル（スクロールバーなし） ── */}
      <WbsPanel
        currentProjectId={projectId}
        wbsPanelOpen={wbsPanelOpen}
        colResizing={!!colResize}
        setWbsPanelOpen={setWbsPanelOpen}
        leftTotal={LEFT_TOTAL}
        visibleLeftCols={visibleLeftCols}
        titleLeadingWidth={titleLeadingWidth}
        colWidths={colWidths}
        setColResize={setColResize}
        dateColWidth={dateColWidth}
        ganttHeaderH={ganttHeaderH}
        totalHeaderH={totalHeaderH}
        wbsHiddenCols={wbsHiddenCols}
        setWbsHiddenCols={setWbsHiddenCols}
        childCount={childCount}
        hiddenChildCount={hiddenChildCount}
        showChildCountBadge={showChildCountBadge}
        collapseAll={collapseAll}
        expandToDepth={expandToDepth}
        expandAll={expandAll}
        setTitleHeaderCtxMenu={setTitleHeaderCtxMenu}
        handleWbsWheel={handleWbsWheel}
        wbsPanelRef={wbsPanelRef}
        wbsBodyRef={wbsBodyRef}
        vStart={vStart}
        vEnd={vEnd}
        uiRowHeight={uiRowHeight}
        uiFontSize={uiFontSize}
        flatRows={flatRows}
        rowNumberMap={rowNumberMap}
        collapsed={collapsed}
        progressMap={progressMap}
        parentSpanMap={parentSpanMap}
        assigneeOptions={assigneeOptions}
        toggleCollapse={toggleCollapse}
        handleInlineUpdate={handleInlineUpdate}
        handleRowContextMenu={handleRowContextMenu}
        rowDragId={rowDragId}
        rowDropIdx={rowDropIdx}
        rowDropDepth={rowDropDepth}
        rowDropTarget={rowDropTarget}
        handleRowDragStart={handleRowDragStart}
        handleRowDragOver={handleRowDragOver}
        handleRowDrop={handleRowDrop}
        clearDrop={clearDrop}
        onQuickAdd={onQuickAdd}
        hScrollbarH={hScrollbarH}
      />

      {/* ── ガント右パネル（横スクロールバーあり） ── */}
      <div data-testid="gantt-panel" ref={ganttPanelRef} tabIndex={0} aria-label={t('ganttChart.panelAriaLabel')}
        style={{ flex: 1, overflow: 'auto' }} onScroll={handleScroll}>
        <div style={{ width: totalWidth }}>

          {/* ガントヘッダー（マルチレベル・sticky） */}
          <GanttTimelineHeader
            ganttHeaderRef={ganttHeaderRef}
            headerRows={headerRows}
            totalWidth={totalWidth}
            milestoneXSet={milestoneXSet}
            milestoneColorByX={milestoneColorByX}
            milestoneHighlightColor={milestoneHighlightColor}
            milestoneItems={milestoneItems}
            milestoneHeaderH={milestoneHeaderH}
            milestoneLaneH={milestoneLaneH}
            dayWidth={dayWidth}
          />

          {/* ガント SVG */}
          <GanttSvgBody
            svgRef={svgRef}
            totalWidth={totalWidth}
            totalHeight={totalHeight}
            uiRowHeight={uiRowHeight}
            min={min}
            zoomLevel={zoomLevel}
            dayWidth={dayWidth}
            currentProjectId={projectId}
            flatRows={flatRows}
            vStart={vStart}
            vEnd={vEnd}
            childCount={childCount}
            collapsed={collapsed}
            progressMap={progressMap}
            parentSpanMap={parentSpanMap}
            taskById={taskById}
            taskIndex={taskIndex}
            effStartDate={effStartDate}
            effEndDate={effEndDate}
            criticalSet={criticalSet}
            collapsedCriticalParents={collapsedCriticalParents}
            weekendXs={weekendXs}
            milestoneItems={milestoneItems}
            milestoneHighlightColor={milestoneHighlightColor}
            showTodayLine={showTodayLine}
            showLightningLine={showLightningLine}
            lightningPoints={lightningPoints}
            dependencyArrows={dependencyArrows}
            dragState={dragState}
            dragPreview={dragPreview}
            linkDragState={linkDragState}
            canStartLink={canStartLink}
            hoveredBarId={hoveredBarId}
            setHoveredBarId={setHoveredBarId}
            startCreateDrag={startCreateDrag}
            startLinkDrag={startLinkDrag}
            handleBarMoveStart={handleBarMoveStart}
            handleBarResizeLeftStart={handleBarResizeLeftStart}
            handleBarResizeRightStart={handleBarResizeRightStart}
            handleBarClick={handleBarClick}
          />
        </div>
      </div>

      {/* 右クリックメニュー群（バー/行/依存矢印/タイトル列見出し） */}
      <TaskContextMenus
        barCtxMenu={barCtxMenu}
        rowCtxMenu={rowCtxMenu}
        depCtxMenu={depCtxMenu}
        titleHeaderCtxMenu={titleHeaderCtxMenu}
        closeBarCtxMenu={() => setBarCtxMenu(null)}
        closeRowCtxMenu={() => setRowCtxMenu(null)}
        closeDepCtxMenu={() => setDepCtxMenu(null)}
        closeTitleHeaderCtxMenu={() => setTitleHeaderCtxMenu(null)}
        taskById={taskById}
        tasks={tasks}
        copiedTask={copiedTask}
        setCopiedTask={setCopiedTask}
        onEditTask={onEditTask}
        onDeleteTask={onDeleteTask}
        onInlineUpdate={onInlineUpdate}
        onAddSubTask={onAddSubTask}
        onAddSubMilestone={onAddSubMilestone}
        onAddRef={onAddRef}
        onCopyInsert={onCopyInsert}
        collapseAll={collapseAll}
        expandToDepth={expandToDepth}
        expandAll={expandAll}
        currentProjectId={projectId}
        onOpenRefProject={onOpenRefProject}
        onRemoveRef={onRemoveRef}
        onRefreshRefs={onRefreshRefs}
      />

    </div>{/* メインエリア終了 */}

    {/* ── 担当者別スイムレーン（リソースビュー）── */}
    {showResourceView && (
      <ResourceView
        tasks={sortedOwn}
        min={min}
        zoomLevel={zoomLevel}
        totalWidth={totalWidth}
        labelWidth={LEFT_TOTAL}
        scrollRef={workloadScrollRef}
        onEditTask={onEditTask}
        capacityMinutesPerDay={capacityMinutesPerDay}
        workingDays={workingDays}
        height={resourceViewHeight}
        onHeightChange={setResourceViewHeight}
      />
    )}
    </div>
  );
}
