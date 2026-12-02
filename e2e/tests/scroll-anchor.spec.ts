import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/app';

// §8.8 行数変化時の先頭行アンカー維持：フィルタ ON/OFF の前後で一番上に見えている行が変わらない。

/** WBS ボディの上端に見えている行のタイトル（Row-NNN-xxx）を返す */
async function topRowTitle(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const wbs = document.querySelector('[data-testid="wbs-panel"]')!;
    const body = wbs.children[1] as HTMLElement;
    const top = body.getBoundingClientRect().top;
    const rows = Array.from(body.querySelectorAll<HTMLElement>('[draggable]'));
    const row = rows.find(r => r.getBoundingClientRect().bottom > top + 2);
    return row?.innerText.match(/Row-\d{3}-(odd|even)/)?.[0] ?? null;
  });
}

/** 行 index（0 始まり）が一番上に来るようガントパネルをスクロールする */
async function scrollToRow(page: Page, index: number) {
  await page.evaluate((i) => {
    const wbs = document.querySelector('[data-testid="wbs-panel"]')!;
    const row = wbs.children[1].querySelector<HTMLElement>('[draggable]')!;
    const h = row.getBoundingClientRect().height;
    const panel = document.querySelector<HTMLElement>('[data-testid="gantt-panel"]')!;
    panel.scrollTop = i * h;
  }, index);
}

test.describe('行数変化時の先頭行維持（§8.8）', () => {
  test.beforeEach(async ({ page, request, projectId, projectName }) => {
    // 並び順を確定させるため逐次作成する（Row-001..Row-100、奇数行のみ "odd"）
    for (let i = 1; i <= 100; i++) {
      const n = String(i).padStart(3, '0');
      await request.post(`/api/v1/projects/${projectId}/tasks`, {
        data: { title: `Row-${n}-${i % 2 ? 'odd' : 'even'}` },
      });
    }
    await page.reload();
    await page.getByRole('button', { name: projectName }).click();
    await expect(page.locator('[data-testid="wbs-panel"]').getByText('Row-001-odd')).toBeVisible();
  });

  test('先頭行が残るフィルタでは ON/OFF とも同じ行が一番上', async ({ page }) => {
    await scrollToRow(page, 40);
    await expect.poll(() => topRowTitle(page)).toBe('Row-041-odd');

    const search = page.getByRole('searchbox', { name: 'タスク検索' });
    await search.fill('odd');
    await expect.poll(() => topRowTitle(page)).toBe('Row-041-odd');

    await search.fill('');
    await expect.poll(() => topRowTitle(page)).toBe('Row-041-odd');
  });

  test('先頭行が消えるフィルタでは直前の残る行が一番上、OFF で元の行に戻る', async ({ page }) => {
    await scrollToRow(page, 41);
    await expect.poll(() => topRowTitle(page)).toBe('Row-042-even');

    const search = page.getByRole('searchbox', { name: 'タスク検索' });
    await search.fill('odd');
    await expect.poll(() => topRowTitle(page)).toBe('Row-041-odd');

    await search.fill('');
    await expect.poll(() => topRowTitle(page)).toBe('Row-042-even');
  });
});
