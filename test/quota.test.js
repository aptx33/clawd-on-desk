const { describe, it } = require("node:test");
const assert = require("node:assert");

const quota = require("../src/quota");

describe("antigravity quota grouping", () => {
  it("Claude 和 GPT 拆分为独立分组", () => {
    const groups = quota.__test._buildAntigravityGroups([
      { modelId: "claude-sonnet-4-6", remainingFraction: 0.8, resetTime: "2026-05-22T03:22:18Z" },
      { modelId: "claude-opus-4-6-thinking", remainingFraction: 0.6, resetTime: "2026-05-22T03:22:18Z" },
      { modelId: "gpt-oss-120b-medium", remainingFraction: 0.5, resetTime: "2026-05-22T03:22:18Z" },
    ], "active", "");

    const claude = groups.find((g) => g.label === "Claude");
    const gpt = groups.find((g) => g.label === "GPT");

    assert.ok(claude, "应存在独立的 Claude 分组");
    assert.strictEqual(claude.remainingFraction, 0.6);
    assert.deepStrictEqual(claude.modelIds.sort(), ["claude-opus-4-6-thinking", "claude-sonnet-4-6"]);

    assert.ok(gpt, "应存在独立的 GPT 分组");
    assert.strictEqual(gpt.remainingFraction, 0.5);
    assert.deepStrictEqual(gpt.modelIds, ["gpt-oss-120b-medium"]);

    assert.ok(!groups.find((g) => g.label === "Claude/GPT"), "不应存在合并的 Claude/GPT 分组");
  });

  it("RESOURCE_EXHAUSTED 时 Claude 和 GPT 分别强制 0%", () => {
    const groups = quota.__test._buildAntigravityGroups([
      { modelId: "claude-sonnet-4-6", remainingFraction: 1, resetTime: "2026-05-22T03:22:18Z" },
      { modelId: "gpt-oss-120b-medium", remainingFraction: 1, resetTime: "2026-05-22T03:22:18Z" },
      { modelId: "gemini-3.1-pro-low", remainingFraction: 1, resetTime: "2026-05-22T03:22:18Z" },
    ], "error", "RESOURCE_EXHAUSTED");

    const claude = groups.find((g) => g.label === "Claude");
    const gpt = groups.find((g) => g.label === "GPT");
    const geminiPro = groups.find((g) => g.label === "Gemini 3.1 Pro Series");

    assert.ok(claude);
    assert.strictEqual(claude.remainingFraction, 0);
    assert.strictEqual(claude.resetTime, null);

    assert.ok(gpt);
    assert.strictEqual(gpt.remainingFraction, 0);
    assert.strictEqual(gpt.resetTime, null);

    assert.ok(geminiPro);
    assert.strictEqual(geminiPro.remainingFraction, 1, "Gemini 不受 exhausted 影响");
  });

  it("remainingFraction 缺失时视为 0（已耗尽）", () => {
    const groups = quota.__test._buildAntigravityGroups([
      { modelId: "claude-sonnet-4-6", remainingFraction: 0, resetTime: "2026-05-16T16:30:16Z" },
      { modelId: "gpt-oss-120b-medium", remainingFraction: 0, resetTime: "2026-05-16T16:30:16Z" },
      { modelId: "gemini-2.5-flash", remainingFraction: 1, resetTime: "2026-05-16T20:25:02Z" },
    ], "active", "");

    const claude = groups.find((g) => g.label === "Claude");
    const gpt = groups.find((g) => g.label === "GPT");
    const flash = groups.find((g) => g.label === "Gemini 2.5 Flash");

    assert.strictEqual(claude.remainingFraction, 0);
    assert.strictEqual(claude.resetTime, "2026-05-16T16:30:16Z");

    assert.strictEqual(gpt.remainingFraction, 0);

    assert.strictEqual(flash.remainingFraction, 1);
  });

  it("Gemini 分组按最差剩余额度和最早重置时间聚合", () => {
    const groups = quota.__test._buildAntigravityGroups([
      { modelId: "gemini-pro-agent", remainingFraction: 1, resetTime: "2026-05-22T03:22:18Z" },
      { modelId: "gemini-3.1-pro-low", remainingFraction: 0.75, resetTime: "2026-05-20T03:22:18Z" },
    ], "active", "");

    const geminiPro = groups.find((group) => group.label === "Gemini 3.1 Pro Series");
    assert.ok(geminiPro);
    assert.strictEqual(geminiPro.remainingFraction, 0.75);
    assert.strictEqual(geminiPro.resetTime, "2026-05-20T03:22:18Z");
  });
});

describe("_isAgQuotaExhausted", () => {
  it("识别 RESOURCE_EXHAUSTED", () => {
    assert.ok(quota.__test._isAgQuotaExhausted("error", "RESOURCE_EXHAUSTED"));
    assert.ok(quota.__test._isAgQuotaExhausted("error", "429 RESOURCE_EXHAUSTED: quota exceeded"));
    assert.ok(!quota.__test._isAgQuotaExhausted("active", ""));
  });
});

describe("_isCpaAuthEnabled", () => {
  it("过滤 CPA 中已停用的凭证", () => {
    assert.strictEqual(quota.__test._isCpaAuthEnabled({ provider: "codex", disabled: true, status: "disabled" }), false);
    assert.strictEqual(quota.__test._isCpaAuthEnabled({ provider: "codex", disabled: false, status: "disabled" }), false);
    assert.strictEqual(quota.__test._isCpaAuthEnabled({ provider: "codex", enabled: false, status: "active" }), false);
    assert.strictEqual(quota.__test._isCpaAuthEnabled({ provider: "codex", disabled: false, status: "active" }), true);
  });
});

describe("Codex 额度标准化", () => {
  it("直连额度保留主 Codex，并附带 Spark 等独立模型额度桶", () => {
    const result = quota.__test._normalizeCodexAppServerData({
      account: { type: "chatgpt", email: "direct@example.com", planType: "pro" },
    }, {
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1784502182 },
        secondary: null,
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1784502182 },
        },
        codex_bengalfox: {
          limitId: "codex_bengalfox",
          limitName: "GPT-5.3-Codex-Spark",
          primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1784557150 },
        },
      },
      rateLimitResetCredits: { availableCount: 2 },
    });

    assert.strictEqual(result.source, "direct");
    assert.strictEqual(result.name, "direct@example.com");
    assert.strictEqual(result.plan, "pro");
    assert.strictEqual(result.resetCredits, 2);
    assert.strictEqual(result.limits.length, 2, "应同时展示主 Codex 与 Spark 额度桶");
    assert.deepStrictEqual(result.limits[0], {
      limitId: "codex",
      limitName: null,
      usedPercent: 83,
      windowDurationMins: 10080,
      resetAt: 1784502182000,
    });
    assert.deepStrictEqual(result.limits[1], {
      limitId: "codex_bengalfox",
      limitName: "GPT-5.3-Codex-Spark",
      usedPercent: 0,
      windowDurationMins: 10080,
      resetAt: 1784557150000,
    });
  });

  it("CPA 主窗口按接口返回时长识别周额度，不固定解释为 5 小时", () => {
    const result = quota.__test._normalizeCpaWindow({
      used_percent: 83,
      limit_window_seconds: 604800,
      reset_after_seconds: 3600,
    }, null);

    assert.deepStrictEqual(result, {
      limitId: "codex",
      limitName: null,
      usedPercent: 83,
      windowDurationMins: 10080,
      resetAfterSeconds: 3600,
    });
  });
});

describe("_countWeekdays", () => {
  it("无节假日表时只统计周一到周五", () => {
    quota.__test._clearHolidayDaysForTest();
    // 2026-07-20 周一 → 2026-07-27 周一，含 5 个工作日
    const start = new Date(2026, 6, 20);
    const end = new Date(2026, 6, 27);
    assert.strictEqual(quota.__test._countWeekdays(start, end), 5);
  });

  it("注入国务院表后排除法定节假日，并计入调休上班日", () => {
    quota.__test._clearHolidayDaysForTest();
    // 2026 国庆：10-01~10-07 放假；9-26、10-10 调休上班
    quota.__test._setHolidayDaysForTest(2026, {
      "2026-09-26": false,
      "2026-10-01": true,
      "2026-10-02": true,
      "2026-10-03": true,
      "2026-10-04": true,
      "2026-10-05": true,
      "2026-10-06": true,
      "2026-10-07": true,
      "2026-10-10": false,
    });
    assert.strictEqual(quota.__test._isChineseWorkday(new Date(2026, 9, 1)), false);
    assert.strictEqual(quota.__test._isChineseWorkday(new Date(2026, 8, 26)), true);
    assert.strictEqual(quota.__test._isChineseWorkday(new Date(2026, 9, 10)), true);
    // 9-28 周一到 10-12 周一：9/28-30 三天 + 10/08-09 两天 + 10/10 调休 = 6
    const start = new Date(2026, 8, 28);
    const end = new Date(2026, 9, 12);
    assert.strictEqual(quota.__test._countWeekdays(start, end), 6);
    quota.__test._clearHolidayDaysForTest();
  });

  it("解析 holiday-cn days 为 isOffDay 映射", () => {
    const days = quota.__test._parseHolidayCnDays({
      days: [
        { date: "2026-10-01", isOffDay: true },
        { date: "2026-10-10", isOffDay: false },
      ],
    });
    assert.deepStrictEqual(days, {
      "2026-10-01": true,
      "2026-10-10": false,
    });
  });
});

describe("Cursor 工作日均", () => {
  it("按周期内真实剩余工作日均摊剩余额度", () => {
    quota.__test._clearHolidayDaysForTest();
    const startOfMonth = new Date(2026, 6, 14, 2, 17, 0); // 2026-07-14
    const resetDate = new Date(2026, 7, 14, 2, 17, 0); // 2026-08-14
    // 冻结「今天」为 2026-07-24 周五，剩余工作日 = 7/24..8/13 中的工作日
    const realNow = Date.now;
    Date.now = () => new Date(2026, 6, 24, 12, 0, 0).getTime();
    try {
      const workdaysRemaining = quota.__test._countWeekdays(
        new Date(2026, 6, 24),
        resetDate
      );
      const result = quota.__test.buildQuotaData({
        startOfMonth: startOfMonth.toISOString(),
        "gpt-4": { numRequests: 155, maxRequestUsage: 500 },
      }, null, null, 500);

      assert.ok(workdaysRemaining > 0);
      assert.strictEqual(result.cursor.remaining, 345);
      assert.strictEqual(result.cursor.workdayAvg, Math.round(345 / workdaysRemaining));
      assert.strictEqual(
        result.cursor.dailyAvg,
        Math.round(345 / Math.ceil((resetDate - Date.now()) / 86400000))
      );
      assert.deepStrictEqual(
        quota.__test._cursorHolidayYears({ startOfMonth: startOfMonth.toISOString() }),
        [2026]
      );
    } finally {
      Date.now = realNow;
      quota.__test._clearHolidayDaysForTest();
    }
  });

  it("按用量计费套餐优先使用当前周期金额额度", () => {
    const realNow = Date.now;
    Date.now = () => new Date("2026-12-11T02:30:00Z").getTime();
    try {
      const result = quota.__test.buildQuotaData({
        startOfMonth: "2026-11-18T07:23:21.000Z",
        "gpt-4": { numRequests: 0, maxRequestUsage: null },
        currentPeriod: {
          billingCycleEnd: String(new Date("2026-12-18T07:23:21.000Z").getTime()),
          planUsage: { totalSpend: 144, remaining: 1856, limit: 2000, autoPercentUsed: 0, apiPercentUsed: 3.2 },
        },
      }, null, null, 500);

      assert.strictEqual(result.cursor.mode, "usage");
      assert.strictEqual(result.cursor.used, 144);
      assert.strictEqual(result.cursor.total, 2000);
      assert.strictEqual(result.cursor.remaining, 1856);
      assert.strictEqual(result.cursor.remainingPercent, 93);
      assert.strictEqual(result.cursor.autoRemainingPercent, 100);
      assert.strictEqual(result.cursor.apiRemainingPercent, 97);
      assert.strictEqual(result.cursor.resetDate, "2026-12-18T07:23:21.000Z");
      assert.strictEqual(result.cursor.daysRemaining, 8);
    } finally {
      Date.now = realNow;
    }
  });

  it("跨年账单区间需要两年节假日", () => {
    const realNow = Date.now;
    Date.now = () => new Date(2026, 11, 20, 12, 0, 0).getTime();
    try {
      const years = quota.__test._cursorHolidayYears({
        startOfMonth: new Date(2026, 11, 20).toISOString(),
      });
      assert.deepStrictEqual(years, [2026, 2027]);
    } finally {
      Date.now = realNow;
    }
  });
});
