// @vitest-environment jsdom
/**
 * 行数変化時の先頭行維持（スクロールアンカー, §8.8）
 *
 * フィルタ ON/OFF・折りたたみで表示行が変わっても、一番上に見えていた行を一番上に保つ。
 * jsdom はレイアウトを持たないため、「一番上の行」は ガントパネルの scrollTop / 行高 で判定する
 * （jsdom は scrollTop への代入をそのまま保持し、クランプしない）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, act } from '@testing-library/react';
import { GanttChart } from '../components/Gantt/GanttChart';
import { useTaskStore } from '../store/taskStore';
import { genLargeTasks } from './fixtures/genLargeTasks';
import type { Task } from '../types/task';

const NOOP = vi.fn();
const ROW_H = 36;

/** 平坦な n 行（Row-001-odd, Row-002-even, ...）。parent を渡すと先頭に親＋子 childCount 件を置く */
function makeTasks(n: number, withParentChildren = 0): Task[] {
  const base = genLargeTasks(n + withParentChildren + 1)[0];
  const mk = (id: string, title: string, order: number, parentId: string | null = null): Task => ({
    ...base, id, title, parentId, projectId: 'p1', order, seq: order,
    predecessors: [], isMilestone: false, startDate: '2026-01-05', endDate: '2026-01-09',
  });
  const tasks: Task[] = [];
  let order = 0;
  if (withParentChildren > 0) {
    tasks.push(mk('parent', 'Parent', ++order));
    for (let i = 1; i <= withParentChildren; i++) tasks.push(mk(`child-${i}`, `Child-${i}`, ++order, 'parent'));
  }
  for (let i = 1; i <= n; i++) {
    tasks.push(mk(`r${i}`, `Row-${String(i).padStart(3, '0')}-${i % 2 ? 'odd' : 'even'}`, ++order));
  }
  return tasks;
}

afterEach(() => { cleanup(); });

beforeEach(() => {
  localStorage.clear();
  useTaskStore.setState({
    tasks: makeTasks(100), tasksOwnerProjectId: 'p1',
    needsReload: false,
    filterStatus: '', filterAssignee: '', filterPriority: '', filterSearch: '',
    filterColor: '', filterOverdue: '',
    zoomLevel: 'week', ganttStartDate: '', ganttPeriod: '3m',
    showResourceView: false, showCriticalPath: false,
    uiFontSize: 13, uiRowHeight: ROW_H,
    wbsPanelOpen: true,
  });
});

function renderChart() {
  const r = render(
    <GanttChart
      projectId="p1"
      onEditTask={NOOP} onDeleteTask={NOOP} onInlineUpdate={NOOP}
      onQuickAdd={NOOP} onAddSubTask={NOOP} onReorder={NOOP} onCopyInsert={NOOP}
    />
  );
  return { ...r, panel: r.getByTestId('gantt-panel') as HTMLDivElement };
}

function userScroll(panel: HTMLElement, scrollTop: number) {
  fireEvent.scroll(panel, { target: { scrollTop } });
}

function setSearch(q: string) {
  act(() => { useTaskStore.setState({ filterSearch: q }); });
}

describe('行数変化時の先頭行維持（§8.8）', () => {
  it('フィルタ ON：先頭行が残る場合、その行が一番上のまま', () => {
    const { panel } = renderChart();
    userScroll(panel, 40 * ROW_H); // Row-041-odd が一番上
    setSearch('odd');              // odd のみ → Row-041 は index 20
    expect(panel.scrollTop).toBe(20 * ROW_H);
  });

  it('フィルタ ON：行内のずれ（端数）も維持する', () => {
    const { panel } = renderChart();
    userScroll(panel, 40 * ROW_H + 10);
    setSearch('odd');
    expect(panel.scrollTop).toBe(20 * ROW_H + 10);
  });

  it('フィルタ ON：先頭行が消える場合、直前の残る行が一番上', () => {
    const { panel } = renderChart();
    userScroll(panel, 41 * ROW_H); // Row-042-even が一番上
    setSearch('odd');              // 直前の残る行 Row-041-odd（index 20）
    expect(panel.scrollTop).toBe(20 * ROW_H);
  });

  it('フィルタ OFF：代替行に合わせた後でも元の行が一番上に戻る', () => {
    const { panel } = renderChart();
    userScroll(panel, 41 * ROW_H); // Row-042-even
    setSearch('odd');
    setSearch('');
    expect(panel.scrollTop).toBe(41 * ROW_H);
  });

  it('前に残る行がなければ表示中の最初の行が一番上', () => {
    const { panel } = renderChart();
    userScroll(panel, 1 * ROW_H);  // Row-002-even
    setSearch('Row-05');           // Row-050..059 のみ
    expect(panel.scrollTop).toBe(0);
  });

  it('WBS ボディの scrollTop も同じ位置に揃う', () => {
    const { panel, getByTestId } = renderChart();
    userScroll(panel, 40 * ROW_H);
    setSearch('odd');
    const wbsBody = getByTestId('wbs-panel').children[1] as HTMLElement;
    expect(wbsBody.scrollTop).toBe(20 * ROW_H);
  });

  it('折りたたみ/展開で上側の行数が変わっても先頭行を維持する', () => {
    useTaskStore.setState({ tasks: makeTasks(80, 20) }); // Parent + Child×20 + Row×80
    const { panel, getByLabelText } = renderChart();
    userScroll(panel, 60 * ROW_H); // index 60 = Row-040-even
    fireEvent.click(getByLabelText('全て折りたたむ'));
    expect(panel.scrollTop).toBe(40 * ROW_H); // Parent + Row×39 の次
    fireEvent.click(getByLabelText('全て展開'));
    expect(panel.scrollTop).toBe(60 * ROW_H);
  });

  it('一致 0 件を挟んでもアンカーを保持し、検索解除で元の行に戻る', () => {
    const { panel } = renderChart();
    userScroll(panel, 40 * ROW_H);  // Row-041-odd
    setSearch('zzz');               // 0 件
    // 実ブラウザでは内容が縮んで scrollTop が 0 にクランプされ scroll イベントが発火する（jsdom では手動で再現）
    userScroll(panel, 0);
    setSearch('');
    expect(panel.scrollTop).toBe(40 * ROW_H);
  });

  it('一番上の行そのものが移動（D&D 等）した場合は追従せずピクセル位置を維持する', () => {
    const { panel } = renderChart();
    userScroll(panel, 40 * ROW_H);  // Row-041-odd
    // r41 を r60 の後ろへ移動（order を r60 と r61 の間に）
    act(() => {
      useTaskStore.setState({
        tasks: useTaskStore.getState().tasks.map(t => t.id === 'r41' ? { ...t, order: 60.5 } : t),
      });
    });
    expect(panel.scrollTop).toBe(40 * ROW_H);
  });

  it('一番上の行の直前に別の行が移動してきても先頭行を維持する', () => {
    const { panel } = renderChart();
    userScroll(panel, 40 * ROW_H);  // Row-041-odd（index 40）
    // r90 を先頭付近（r5 と r6 の間）へ移動 → Row-041 は index 41 に下がる
    act(() => {
      useTaskStore.setState({
        tasks: useTaskStore.getState().tasks.map(t => t.id === 'r90' ? { ...t, order: 5.5 } : t),
      });
    });
    expect(panel.scrollTop).toBe(41 * ROW_H);
  });

  it('行高を変えても一番上の行を維持し、行内のずれは比で換算する', () => {
    const { panel } = renderChart();
    userScroll(panel, 40 * ROW_H + 18);
    act(() => { useTaskStore.setState({ uiRowHeight: 24 }); });
    expect(panel.scrollTop).toBe(40 * 24 + 12);
    setSearch('odd');               // 続くフィルタも新しい行高で先頭行を維持
    expect(panel.scrollTop).toBe(20 * 24 + 12);
  });
});
