import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  clampLayoutJoint,
  clampW,
  detailExpandWidth,
  SIDEBAR_RESERVE_W,
  SIDEBAR_W,
  DETAIL_W,
  WORKSPACE_MIN_W,
} from './layoutClamp';

describe('缩窗首帧与 React 的详情栏折叠门槛', () => {
  it('默认 1080px 恰好展开，900 到 1079px 必须直接给主区留出折叠后的空间', () => {
    const layout = { sidebarW: 240, detailW: 320 };
    const threshold = detailExpandWidth(layout);
    expect(threshold).toBe(1080);
    for (let w = 900; w < threshold; w++) {
      expect(detailExpandWidth(clampLayoutJoint(layout, w))).toBeGreaterThan(w);
    }
  });

  it('偏好宽度、联合收口及拖动后的非整百宽度，都与主区 520px 原判据一致', () => {
    for (const sidebarW of [180, 239, 358, 405, 520]) {
      for (const detailW of [220, 276, 320, 490, 600]) {
        const layout = { sidebarW, detailW };
        const edge = sidebarW + detailW + 520;
        for (const w of [900, 1040, edge - 1, edge, edge + 1, 1810]) {
          const effective = clampLayoutJoint(layout, w);
          const expanded = w - effective.sidebarW - effective.detailW >= 520;
          expect(w >= detailExpandWidth(layout)).toBe(expanded);
          expect(w >= detailExpandWidth(effective)).toBe(expanded);
        }
      }
    }
  });

  it('从大窗口缩窄到 900px 时，第一帧侧栏即让位，和联合收口结果一致', () => {
    expect(SIDEBAR_RESERVE_W).toBe(320 + 220);
    for (const sidebarW of [180, 240, 345, 395, 440, 480, 520, 249]) {
      for (const w of [900, 920, 1059, 1060, 1520]) {
        const firstFrame = Math.min(sidebarW, Math.max(SIDEBAR_W.min, w - SIDEBAR_RESERVE_W));
        expect(firstFrame).toBe(clampLayoutJoint({ sidebarW, detailW: 600 }, w).sidebarW);
      }
    }
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(css).toContain(`--sidebar-min-w: ${SIDEBAR_W.min}px;`);
    expect(css).toContain(`--sidebar-reserve: ${SIDEBAR_RESERVE_W}px;`);
    expect(css).toContain('max-width: max(var(--sidebar-min-w), 100vw - var(--sidebar-reserve));');
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(app).toContain("'--sidebar-min-w': `${SIDEBAR_W.min}px`");
    expect(app).toContain("'--sidebar-reserve': `${SIDEBAR_RESERVE_W}px`");
  });

  it('不等 resize 回调，用视口而非缩放后的容器宽度约束停靠详情，排除浮层与手动收起', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const rule = css.match(/\.app > \.detail-panel:not\(\.collapsed\):not\(\.detail-floating\)\s*\{([^}]*)\}/)?.[1];
    expect(rule).toBeDefined();
    expect(rule).toContain('max-width: max(var(--detail-rail-w), sign(100vw - var(--detail-expand-at) + 0.5px) * var(--detail-w))');
    expect(css).toContain('--detail-rail-w: 32px;');
    expect(css).toContain('.detail-panel.collapsed { flex-basis: var(--detail-rail-w);');
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(app).toContain('const narrow = winW < detailExpandAt;');
    expect(app).toContain("'--detail-expand-at': `${detailExpandAt}px`");
  });
});

describe('clampW', () => {
  it('落在区间内不变、越界收到边界、小数四舍五入', () => {
    expect(clampW(300, 180, 520)).toBe(300);
    expect(clampW(50, 180, 520)).toBe(180);
    expect(clampW(9999, 180, 520)).toBe(520);
    expect(clampW(300.6, 180, 520)).toBe(301);
  });
});

describe('clampLayoutJoint —— P1-6 面板宽度联合约束', () => {
  const winMin = 900; // window.ts 的最小窗口宽

  it('窗口够宽时两栏各取自身上限，互不干扰', () => {
    const r = clampLayoutJoint({ sidebarW: 520, detailW: 600 }, 1600);
    expect(r).toEqual({ sidebarW: 520, detailW: 600 });
  });

  it('🔴 反例靶子：最小窗口 + 两栏都想要最大 → 工作区不被压成 0', () => {
    const r = clampLayoutJoint({ sidebarW: 520, detailW: 600 }, winMin);
    // 旧实现会原样返回 520+600=1120 > 900，工作区 = 900-1120 = -220（塌成 0）
    expect(r.sidebarW + r.detailW).toBeLessThanOrEqual(winMin - WORKSPACE_MIN_W);
    expect(winMin - r.sidebarW - r.detailW).toBeGreaterThanOrEqual(WORKSPACE_MIN_W);
  });

  it('优先收详情面板，侧栏尽量保留（工作区是主战场、详情是辅助）', () => {
    // win=900 → budget=580。侧栏 240 时详情可留 340，侧栏完全不必让位。
    const r = clampLayoutJoint({ sidebarW: 240, detailW: 600 }, 900);
    expect(r.sidebarW).toBe(240); // 侧栏没被牺牲
    expect(r.detailW).toBe(340); // 详情被收到刚好够用
    expect(r.sidebarW + r.detailW).toBeLessThanOrEqual(900 - WORKSPACE_MIN_W);
  });

  it('🔴 真实最小窗口 + 两栏都最大：工作区正好保住 WORKSPACE_MIN_W', () => {
    const r = clampLayoutJoint({ sidebarW: 520, detailW: 600 }, 900);
    // budget=580：详情先降到自身 min(220)，侧栏再从 520 让到 360
    expect(r).toEqual({ sidebarW: 360, detailW: 220 });
    expect(900 - r.sidebarW - r.detailW).toBe(WORKSPACE_MIN_W);
  });

  it('详情收到自身 min 仍不够时，才回头收侧栏', () => {
    const r = clampLayoutJoint({ sidebarW: 520, detailW: 600 }, 700);
    expect(r.detailW).toBe(DETAIL_W.min); // 详情已到下限
    expect(r.sidebarW).toBeLessThan(520); // 侧栏被迫让位
    expect(r.sidebarW).toBeGreaterThanOrEqual(SIDEBAR_W.min);
  });

  it('任何情况下两栏都不低于各自 min（不会把面板收到看不见）', () => {
    for (const winW of [900, 800, 700, 600, 500, 400]) {
      const r = clampLayoutJoint({ sidebarW: 520, detailW: 600 }, winW);
      expect(r.sidebarW).toBeGreaterThanOrEqual(SIDEBAR_W.min);
      expect(r.detailW).toBeGreaterThanOrEqual(DETAIL_W.min);
    }
  });

  it('窗口宽非法（0/负/NaN）时原样返回，不瞎收', () => {
    const input = { sidebarW: 500, detailW: 500 };
    expect(clampLayoutJoint(input, 0)).toEqual(input);
    expect(clampLayoutJoint(input, -100)).toEqual(input);
    expect(clampLayoutJoint(input, NaN)).toEqual(input);
  });

  it('幂等：收口一次后再收口结果不变（resize 反复触发不抖动）', () => {
    const once = clampLayoutJoint({ sidebarW: 520, detailW: 600 }, 900);
    const twice = clampLayoutJoint(once, 900);
    expect(twice).toEqual(once);
  });
});
