const { describe, it } = require("node:test");
const assert = require("node:assert");

const quotaPanel = require("../src/quota-panel");

describe("quota panel hover guard", () => {
  it("pet 自动隐藏后不再允许 hover 弹出额度面板", () => {
    assert.strictEqual(
      quotaPanel.__test.canShowHover({
        miniMode: false,
        isPetVisible: () => false,
      }),
      false
    );
  });

  it("mini mode 下不允许 hover 弹出额度面板", () => {
    assert.strictEqual(
      quotaPanel.__test.canShowHover({
        miniMode: true,
        isPetVisible: () => true,
      }),
      false
    );
  });

  it("宠物可见且非 mini mode 时允许 hover 弹出额度面板", () => {
    assert.strictEqual(
      quotaPanel.__test.canShowHover({
        miniMode: false,
        isPetVisible: () => true,
      }),
      true
    );
  });
});

describe("quota compact bubble", () => {
  it("只显示 Cursor 剩余次数和主 Codex 周额度剩余百分比", () => {
    const summary = quotaPanel.__test.getCompactQuotaSummary({
      cursor: { remaining: 364 },
      codex: [
        {
          source: "direct",
          limits: [
            { limitName: null, windowDurationMins: 300, usedPercent: 10 },
            { limitName: "GPT-5.3-Codex-Spark", windowDurationMins: 10080, usedPercent: 8 },
            { limitName: null, windowDurationMins: 10080, usedPercent: 68 },
          ],
        },
      ],
    });

    assert.deepStrictEqual(summary, {
      cursorRemaining: "364",
      codexRemaining: "32%",
    });
  });

  it("Cursor 按用量计费时显示 API 池剩余百分比", () => {
    const summary = quotaPanel.__test.getCompactQuotaSummary({
      cursor: { mode: "usage", remainingPercent: 93, autoRemainingPercent: 100, apiRemainingPercent: 97 },
      codex: [],
    });

    assert.strictEqual(summary.cursorRemaining, "97%");
  });

  it("直连账号缺少周额度时继续查找后续 CPA 账号", () => {
    const summary = quotaPanel.__test.getCompactQuotaSummary({
      cursor: null,
      codex: [
        { source: "direct", limits: [{ limitName: null, windowDurationMins: 300, usedPercent: 20 }] },
        { source: "cpa", limits: [{ limitName: null, windowDurationMins: 10080, usedPercent: 41 }] },
      ],
    });

    assert.deepStrictEqual(summary, {
      cursorRemaining: "--",
      codexRemaining: "59%",
    });
  });

  it("气泡高度不超过桌宠可视高度且宽度保持紧凑", () => {
    const medium = quotaPanel.__test.getCompactBubbleSize(68);
    const large = quotaPanel.__test.getCompactBubbleSize(140);
    const small = quotaPanel.__test.getCompactBubbleSize(36);

    assert.ok(medium.height <= 68);
    assert.ok(large.height <= 140);
    assert.ok(small.height <= 36);
    for (const size of [medium, large, small]) {
      assert.ok(Number.isInteger(size.width) && size.width > 0);
      assert.ok(Number.isInteger(size.height) && size.height > 0);
    }
  });

  it("悬停面板不压住桌宠和紧凑气泡", () => {
    const hitRect = { left: -20, top: 900, right: 40, bottom: 960 };
    const wa = { x: 0, y: 0, width: 1700, height: 1080 };
    const x = quotaPanel.__test.getHoverPanelX(hitRect, 45, wa);
    assert.ok(x >= hitRect.right + 45);

    const nearRight = { left: 1600, top: 900, right: 1660, bottom: 960 };
    const flipped = quotaPanel.__test.getHoverPanelX(nearRight, 45, wa);
    assert.ok(flipped + 340 <= nearRight.left);
  });

  it("始终放在桌宠右侧，不因屏幕剩余空间翻到左侧", () => {
    const hitRect = { left: 100, top: 50, right: 150, bottom: 130 };
    const size = { width: 64, height: 80 };

    const withSpace = quotaPanel.__test.getCompactBubbleBounds(
      hitRect,
      { x: 0, y: 0, width: 300, height: 180 },
      size
    );
    const withoutSpace = quotaPanel.__test.getCompactBubbleBounds(
      hitRect,
      { x: 0, y: 0, width: 200, height: 180 },
      size
    );

    assert.ok(withSpace.x > hitRect.right);
    assert.strictEqual(withoutSpace.x, withSpace.x);
    assert.deepStrictEqual(withSpace, { x: withSpace.x, y: 50, width: 64, height: 80 });
    assert.deepStrictEqual(withoutSpace, { x: withSpace.x, y: 50, width: 64, height: 80 });
  });

  it("按桌宠活动区域下沉，不被 Dock 上方的 workArea 截住", () => {
    const hitRect = { left: 100, top: 110, right: 150, bottom: 190 };
    const size = { width: 56, height: 68 };

    const bounds = quotaPanel.__test.getCompactBubbleBounds(
      hitRect,
      { x: 0, y: 0, width: 300, height: 200 },
      size
    );

    assert.ok(bounds.x > hitRect.right);
    assert.deepStrictEqual(bounds, { x: bounds.x, y: 122, width: 56, height: 68 });
  });

  it("悬浮大面板保留气泡，托盘大面板、Mini Mode 或桌宠隐藏时不显示", () => {
    const visibleCtx = { miniMode: false, isPetVisible: () => true };
    assert.strictEqual(quotaPanel.__test.canShowCompact(visibleCtx), true);
    assert.strictEqual(quotaPanel.__test.canShowCompact(visibleCtx, "hover"), true);
    assert.strictEqual(quotaPanel.__test.canShowCompact(visibleCtx, "tray"), false);
    assert.strictEqual(
      quotaPanel.__test.canShowCompact({ miniMode: true, isPetVisible: () => true }),
      false
    );
    assert.strictEqual(
      quotaPanel.__test.canShowCompact({ miniMode: false, isPetVisible: () => false }),
      false
    );
  });
});
