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
  it("直连额度按实际窗口时长只保留主 Codex 额度", () => {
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
    assert.strictEqual(result.limits.length, 1, "不应展示 Spark 等独立模型额度桶");
    assert.deepStrictEqual(result.limits[0], {
      limitId: "codex",
      limitName: null,
      usedPercent: 83,
      windowDurationMins: 10080,
      resetAt: 1784502182000,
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
