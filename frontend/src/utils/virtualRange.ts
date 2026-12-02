// 行仮想化の可視範囲計算（v2.64）。
// スクロール位置とビューポート高さから描画すべき行範囲 [start, end) を返す。
// overscan はスクロール中の白抜けを防ぐための上下の余裕行数。
export function calcVisibleRange(
  scrollTop: number,
  viewportH: number,
  rowHeight: number,
  rowCount: number,
  overscan = 10,
): { start: number; end: number } {
  if (rowCount <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  // scrollTop を有効範囲 [0, maxScroll] にクランプする。
  // 行数が急減（プロジェクト切替・フィルタ・折りたたみ）してもブラウザの自動スクロール
  // 縮小では scroll イベントが発火せず scrollTop state が過大なまま残り得る。クランプ
  // しないと firstVisible が rowCount を超えて start > end となり、可視範囲が空＝白画面になる。
  const maxScroll = Math.max(0, rowCount * rowHeight - viewportH);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScroll);
  const firstVisible = Math.floor(clampedScrollTop / rowHeight);
  const visibleCount = Math.ceil(viewportH / rowHeight) + 1; // 端数行ぶん +1
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(rowCount, firstVisible + visibleCount + overscan);
  return { start, end };
}

// 行数変化時の先頭行維持（スクロールアンカー, §8.8）。
// 表示行 rowIds の中から、アンカー行 anchorId を一番上に置くべき行 index を返す。
// - アンカー行が表示中なら その index（exact=true）。
// - 非表示なら No. 列の通し番号（rowNumber, 全展開・フィルタなし基準）で、アンカーより前にある
//   表示中の最も近い行。前に無ければ表示中の最初の行（exact=false）。
// - 通し番号を持たない（削除された等）なら、変化前の表示行 prevRowIds でアンカーより前にあり
//   現在も表示中の最も近い行。それも無ければ null（スクロール位置を変えない）。
export function resolveAnchorRow(
  anchorId: string,
  rowIds: readonly string[],
  rowNumber: ReadonlyMap<string, number>,
  prevRowIds: readonly string[],
): { index: number; exact: boolean } | null {
  if (rowIds.length === 0) return null;
  const exactIdx = rowIds.indexOf(anchorId);
  if (exactIdx >= 0) return { index: exactIdx, exact: true };

  const anchorNo = rowNumber.get(anchorId);
  if (anchorNo !== undefined) {
    let best = -1;
    let bestNo = -Infinity;
    rowIds.forEach((id, i) => {
      const no = rowNumber.get(id);
      if (no !== undefined && no <= anchorNo && no > bestNo) { best = i; bestNo = no; }
    });
    return { index: Math.max(0, best), exact: false };
  }

  const prevIdx = prevRowIds.indexOf(anchorId);
  const current = new Map(rowIds.map((id, i) => [id, i]));
  for (let i = prevIdx - 1; i >= 0; i--) {
    const idx = current.get(prevRowIds[i]);
    if (idx !== undefined) return { index: idx, exact: false };
  }
  return prevIdx >= 0 ? { index: 0, exact: false } : null;
}
