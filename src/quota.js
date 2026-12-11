"use strict";

// src/quota.js — AI quota data layer (Codex direct + CPA + Cursor)
// [quota] Independent module — no coupling to Clawd core.
//
// Reads Codex app-server, CPA management API and Cursor local auth for usage data.
// Exposes getQuotaData(), refresh(), start(), stop() for consumers.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const http = require("http");
const { execFile, spawn } = require("child_process");

const isMac = process.platform === "darwin";

// 中国法定节假日：按年缓存在 userData，不进仓库
const _holidayDaysByYear = new Map();
const HOLIDAY_CDN_URL = (year) => `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`;
const HOLIDAY_GITHUB_URL = (year) => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`;

// ── Cursor token from local SQLite ──

const CURSOR_DB_PATH = isMac
  ? path.join(process.env.HOME || "", "Library/Application Support/Cursor/User/globalStorage/state.vscdb")
  : path.join(process.env.APPDATA || process.env.HOME || "", ".config/Cursor/User/globalStorage/state.vscdb");

// 新版 Cursor 用 Electron safeStorage 加密 token：cursor-safe-storage:v1:<base64(v10 + AES-128-CBC)>，
// 密钥口令存放在 macOS 钥匙串 "Cursor Safe Storage"。口令在进程内缓存，避免每次刷新都访问钥匙串。
const CURSOR_SAFE_PREFIX = "cursor-safe-storage:v1:";
let _cursorSafeKey = null;
const _cursorDecryptCache = new Map();

function readCursorSafeKey() {
  if (_cursorSafeKey) return Promise.resolve(_cursorSafeKey);
  if (!isMac) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("security", ["find-generic-password", "-w", "-s", "Cursor Safe Storage", "-a", "Cursor Key"], {
      timeout: 30000,
    }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        console.warn("[quota] Cursor keychain read failed:", err ? err.message : "empty");
        resolve(null);
        return;
      }
      _cursorSafeKey = crypto.pbkdf2Sync(stdout.trim(), "saltysalt", 1003, 16, "sha1");
      resolve(_cursorSafeKey);
    });
  });
}

async function decryptCursorValue(raw) {
  if (!raw.startsWith(CURSOR_SAFE_PREFIX)) return raw;
  if (_cursorDecryptCache.has(raw)) return _cursorDecryptCache.get(raw);
  const key = await readCursorSafeKey();
  if (!key) return null;
  try {
    const buf = Buffer.from(raw.slice(CURSOR_SAFE_PREFIX.length), "base64");
    if (buf.subarray(0, 3).toString() !== "v10") return null;
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const plain = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]).toString("utf8");
    _cursorDecryptCache.clear();
    _cursorDecryptCache.set(raw, plain);
    return plain;
  } catch (err) {
    console.warn("[quota] Cursor token decrypt failed:", err.message);
    return null;
  }
}

function readCursorAuthValue(dbKey) {
  return new Promise((resolve) => {
    if (!fs.existsSync(CURSOR_DB_PATH)) {
      resolve(null);
      return;
    }
    execFile("sqlite3", [CURSOR_DB_PATH, `SELECT value FROM itemTable WHERE key='${dbKey}'`], {
      timeout: 3000,
    }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        resolve(null);
        return;
      }
      decryptCursorValue(stdout.trim()).then(resolve, () => resolve(null));
    });
  });
}

function readCursorToken() {
  return readCursorAuthValue("cursorAuth/accessToken");
}

function readCursorRefreshToken() {
  return readCursorAuthValue("cursorAuth/refreshToken");
}

// ── HTTP helpers ──

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    const req = mod.get(url, { headers, timeout: 8000 }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(body)); } catch { resolve(body); }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
  });
}

function httpPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    const parsed = new URL(url);
    const data = typeof body === "string" ? body : JSON.stringify(body);
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      timeout: 15000,
    }, (res) => {
      let buf = "";
      res.on("data", (chunk) => { buf += chunk; });
      res.on("end", () => {
        try { resolve(JSON.parse(buf)); } catch { resolve(buf); }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    req.write(data);
    req.end();
  });
}

// ── Cursor usage fetch ──

// 按用量计费套餐（$ 额度）不再返回请求次数上限，额度只在当前计费周期接口里
async function fetchCursorPeriodUsage(accessToken) {
  try {
    const data = await httpPost("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", {}, {
      Authorization: `Bearer ${accessToken}`,
      "Connect-Protocol-Version": "1",
    });
    return data && typeof data === "object" && data.planUsage ? data : null;
  } catch (err) {
    console.warn("[quota] Cursor period usage fetch failed:", err.message);
    return null;
  }
}

async function attachCursorPeriodUsage(data, accessToken) {
  if (data && typeof data === "object") data.currentPeriod = await fetchCursorPeriodUsage(accessToken);
  return data;
}

async function fetchCursorUsage(accessToken, clientId) {
  try {
    const data = await httpGet("https://api2.cursor.sh/auth/usage", {
      Authorization: `Bearer ${accessToken}`,
    });
    return await attachCursorPeriodUsage(data, accessToken);
  } catch (err) {
    // token 可能过期，尝试 refresh
    if (!clientId) throw err;
    const refreshToken = await readCursorRefreshToken();
    if (!refreshToken) throw err;

    try {
      const tokenData = await httpPost("https://api2.cursor.sh/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
      if (tokenData && tokenData.access_token) {
        const data = await httpGet("https://api2.cursor.sh/auth/usage", {
          Authorization: `Bearer ${tokenData.access_token}`,
        });
        return await attachCursorPeriodUsage(data, tokenData.access_token);
      }
    } catch {}
    throw err;
  }
}

// ── Codex direct quota fetch ──

const CODEX_APP_SERVER_TIMEOUT_MS = 10000;
const MAC_CODEX_PATHS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
];

function _getCodexExecutable() {
  if (isMac) {
    for (const codexPath of MAC_CODEX_PATHS) {
      if (fs.existsSync(codexPath)) return codexPath;
    }
  }
  return "codex";
}

// 通过 Codex 官方 app-server 读取当前 ChatGPT 登录账号额度，由 Codex 自行管理 OAuth 刷新
function fetchCodexQuotaDirect() {
  return new Promise((resolve, reject) => {
    const child = spawn(_getCodexExecutable(), ["app-server"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let accountResponse = null;
    let rateLimitsResponse = null;
    let accountFinished = false;
    let rateLimitsFinished = false;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err);
      else resolve(_normalizeCodexAppServerData(accountResponse, rateLimitsResponse));
    };

    const send = (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    // app-server 为长驻进程，拿到本次额度快照后立即结束，避免后台残留子进程
    const handleMessage = (message) => {
      if (message.id === 0) {
        if (message.error) {
          finish(new Error(message.error.message || "Codex app-server 初始化失败"));
          return;
        }
        send({ method: "initialized", params: {} });
        send({ method: "account/read", id: 1, params: { refreshToken: false } });
        send({ method: "account/rateLimits/read", id: 2, params: null });
        return;
      }

      if (message.id === 1) {
        accountFinished = true;
        if (!message.error) accountResponse = message.result;
      }
      if (message.id === 2) {
        rateLimitsFinished = true;
        if (message.error) {
          finish(new Error(message.error.message || "Codex 额度读取失败"));
          return;
        }
        rateLimitsResponse = message.result;
      }
      if (accountFinished && rateLimitsFinished) finish();
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try { handleMessage(JSON.parse(line)); } catch {}
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuffer = (stderrBuffer + chunk.toString()).slice(-500);
    });
    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!settled) finish(new Error(`Codex app-server 提前退出 (${code}): ${stderrBuffer.trim()}`));
    });

    const timer = setTimeout(() => finish(new Error("Codex app-server 额度读取超时")), CODEX_APP_SERVER_TIMEOUT_MS);
    send({
      method: "initialize",
      id: 0,
      params: { clientInfo: { name: "clawd_on_desk", title: "Clawd on Desk", version: "0.0.0" } },
    });
  });
}

function _appendCodexSnapshotLimits(target, snapshot) {
  if (!snapshot) return;
  for (const window of [snapshot.primary, snapshot.secondary]) {
    if (!window || typeof window.usedPercent !== "number") continue;
    target.push({
      limitId: snapshot.limitId || null,
      limitName: snapshot.limitName || null,
      usedPercent: window.usedPercent,
      windowDurationMins: window.windowDurationMins ?? null,
      resetAt: window.resetsAt ? window.resetsAt * 1000 : null,
    });
  }
}

// 主 Codex 额度 + 带 limitName 的独立模型额度桶（如 Spark）
function _normalizeCodexAppServerData(accountResponse, rateLimitsResponse) {
  const mainSnapshot = rateLimitsResponse?.rateLimits;
  if (!mainSnapshot) return null;

  const limits = [];
  _appendCodexSnapshotLimits(limits, mainSnapshot);

  const mainLimitId = mainSnapshot.limitId || "codex";
  const byLimitId = rateLimitsResponse?.rateLimitsByLimitId;
  if (byLimitId && typeof byLimitId === "object") {
    for (const [limitId, snapshot] of Object.entries(byLimitId)) {
      if (!snapshot || !snapshot.limitName) continue;
      if (limitId === mainLimitId || snapshot.limitId === mainLimitId) continue;
      _appendCodexSnapshotLimits(limits, snapshot);
    }
  }

  const account = accountResponse?.account;
  const resetCredits = rateLimitsResponse.rateLimitResetCredits?.availableCount;
  return {
    source: "direct",
    name: account?.email || "当前登录",
    plan: mainSnapshot.planType || account?.planType || "",
    limits,
    resetCredits: Number.isInteger(resetCredits) ? resetCredits : null,
  };
}

// ── CPA quota fetch ──

const CPA_BASE = "http://127.0.0.1:8317/v0/management";

async function fetchCpaAuthFiles(managementKey) {
  return await httpGet(`${CPA_BASE}/auth-files`, {
    "X-Management-Key": managementKey,
  });
}

// 通过 CPA api-call 代理向上游获取 Codex 额度
async function fetchCodexQuotaViaProxy(managementKey, authIndex, accountId) {
  const header = {
    "Authorization": "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
  };
  if (accountId) header["Chatgpt-Account-Id"] = accountId;

  let resp;
  try {
    resp = await httpPost(`${CPA_BASE}/api-call`, {
      authIndex,
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/usage",
      header,
    }, { "X-Management-Key": managementKey });
  } catch (err) {
    console.warn("[quota] Codex api-call network error:", err.message);
    return null;
  }

  if (resp && resp.status_code >= 200 && resp.status_code < 300 && resp.body) {
    return typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body;
  }
  if (resp && resp.error) {
    console.warn("[quota] Codex api-call error:", resp.error);
  }
  return null;
}

// 通过 CPA api-call 代理向上游获取 Antigravity 额度
async function fetchAntigravityQuotaViaProxy(managementKey, authIndex) {
  const resp = await httpPost(`${CPA_BASE}/api-call`, {
    authIndex,
    method: "POST",
    url: "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    header: {
      "Authorization": "Bearer $TOKEN$",
      "Content-Type": "application/json",
      "User-Agent": "antigravity/1.11.5 windows/amd64",
    },
    data: '{"project":""}',
  }, { "X-Management-Key": managementKey });

  if (resp && resp.status_code >= 200 && resp.status_code < 300 && resp.body) {
    return typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body;
  }
  return null;
}

// 通过 CPA api-call 代理向上游获取 Gemini CLI 额度
async function fetchGeminiCliQuotaViaProxy(managementKey, authIndex, project) {
  const resp = await httpPost(`${CPA_BASE}/api-call`, {
    authIndex,
    method: "POST",
    url: "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
    header: {
      "Authorization": "Bearer $TOKEN$",
      "Content-Type": "application/json",
    },
    data: JSON.stringify({ project: project || "" }),
  }, { "X-Management-Key": managementKey });

  if (resp && resp.status_code >= 200 && resp.status_code < 300 && resp.body) {
    return typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body;
  }
  return null;
}

// Antigravity 白名单：前缀匹配 + 精确匹配
const AG_PREFIX_WHITELIST = ["claude-", "gpt-", "gemini-3.1-pro-"];
const AG_EXACT_WHITELIST = new Set([
  "gemini-2.5-flash",
  "gemini-3-flash", "gemini-pro-agent", "gemini-3-flash-agent",
]);

// Antigravity 分组：Claude / GPT / Gemini 各自独立展示
const AG_GROUP_DEFINITIONS = [
  { label: "Claude", matcher: (id) => id.startsWith("claude-") },
  { label: "GPT", matcher: (id) => id.startsWith("gpt-") },
  { label: "Gemini 3.1 Pro Series", matcher: (id) => id === "gemini-pro-agent" || id === "gemini-3.1-pro-high" || id === "gemini-3.1-pro-low" },
  { label: "Gemini 2.5 Flash", matcher: (id) => id === "gemini-2.5-flash" || id === "gemini-2.5-flash-thinking" },
  { label: "Gemini 3 Flash", matcher: (id) => id === "gemini-3-flash" || id === "gemini-3-flash-agent" },
];

function _isAgVisible(id) {
  return AG_PREFIX_WHITELIST.some((p) => id.startsWith(p)) || AG_EXACT_WHITELIST.has(id);
}

// Antigravity 凭证报额度耗尽时，Claude/GPT 分组必须按 0% 展示，不能继续信任模型列表接口的 100%
function _isAgQuotaExhausted(status, statusMessage) {
  const text = `${status || ""}\n${statusMessage || ""}`;
  return /RESOURCE_EXHAUSTED|resource has been exhausted|quota|额度/i.test(text);
}

// Antigravity 分组额度按“最差剩余额度 + 最早重置时间”聚合，避免把任一子模型的耗尽状态冲淡
function _buildAntigravityGroups(models, status, statusMessage) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const exhausted = _isAgQuotaExhausted(status, statusMessage);
  const groups = [];

  for (const def of AG_GROUP_DEFINITIONS) {
    const matched = models.filter((model) => def.matcher(model.modelId));
    if (matched.length === 0) continue;

    let remainingFraction = null;
    let resetTime = null;
    for (const model of matched) {
      if (typeof model.remainingFraction === "number") {
        remainingFraction = remainingFraction == null ? model.remainingFraction : Math.min(remainingFraction, model.remainingFraction);
      }
      if (model.resetTime && model.resetTime !== "1970-01-01T00:00:00Z") {
        resetTime = !resetTime || new Date(model.resetTime) < new Date(resetTime) ? model.resetTime : resetTime;
      }
    }

    // Claude / GPT 实测不可用时，管理态比模型目录接口更可信
    if ((def.label === "Claude" || def.label === "GPT") && exhausted) {
      remainingFraction = 0;
      resetTime = null;
    }

    groups.push({
      label: def.label,
      remainingFraction,
      resetTime,
      modelIds: matched.map((model) => model.modelId),
    });
  }

  return groups;
}

function _flattenModels(modelsMap) {
  if (!modelsMap) return [];
  return Object.entries(modelsMap)
    .filter(([id]) => _isAgVisible(id))
    .map(([id, info]) => {
      const qi = info?.quotaInfo || {};
      return {
        modelId: id,
        // API 不返回 remainingFraction 时视为额度已耗尽
        remainingFraction: typeof qi.remainingFraction === "number" ? qi.remainingFraction : 0,
        resetTime: qi.resetTime || null,
      };
    }).sort((a, b) => a.modelId.localeCompare(b.modelId));
}

// Gemini CLI 白名单（使用 API 返回的实际 modelId）
const GEMINI_WHITELIST = new Set([
  "gemini-2.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-flash-lite-preview",
]);

// 从 retrieveUserQuota 的 buckets 中提取模型列表
function _flattenBuckets(buckets) {
  if (!buckets) return [];
  return buckets
    .filter((b) => GEMINI_WHITELIST.has(b.modelId))
    .map((b) => ({
      modelId: b.modelId,
      remainingFraction: b.remainingFraction ?? null,
      resetTime: b.resetTime || null,
    })).sort((a, b) => a.modelId.localeCompare(b.modelId));
}

// 从 account 字段提取 project（格式 "email (project)"）
function _extractProject(account) {
  if (!account) return "";
  const m = account.match(/\(([^)]+)\)/);
  return m ? m[1] : "";
}

function _isCpaAuthEnabled(file) {
  if (!file || typeof file !== "object") return false;
  if (file.disabled === true || file.enabled === false) return false;
  return String(file.status || "").toLowerCase() !== "disabled";
}

function _normalizeCpaWindow(window, fallbackWindowDurationMins) {
  if (!window || typeof window.used_percent !== "number") return null;
  const durationSeconds = window.limit_window_seconds ?? window.window_seconds;
  return {
    limitId: "codex",
    limitName: null,
    usedPercent: window.used_percent,
    windowDurationMins: typeof durationSeconds === "number" ? Math.round(durationSeconds / 60) : fallbackWindowDurationMins,
    resetAfterSeconds: window.reset_after_seconds ?? null,
  };
}

async function fetchFullCpaData(managementKey) {
  const authData = await fetchCpaAuthFiles(managementKey);
  const files = (authData?.files || []).filter(_isCpaAuthEnabled);
  const codexFiles = files.filter((f) => f.provider === "codex");
  const antigravityFiles = files.filter((f) => f.provider === "antigravity");
  const geminiFiles = files.filter((f) => f.provider === "gemini-cli");

  // 并发获取所有凭证的额度
  const codexResults = await Promise.all(codexFiles.map(async (f) => {
    const base = {
      source: "cpa",
      name: f.label || f.account || f.name,
      plan: f.id_token?.plan_type || "",
      status: f.status || "unknown",
      unavailable: !!f.unavailable,
      success: f.success || 0,
      failed: f.failed || 0,
      limits: [],
      resetCredits: null,
    };
    try {
      const accountId = f.id_token?.chatgpt_account_id;
      const quota = await fetchCodexQuotaViaProxy(managementKey, f.auth_index, accountId);
      if (quota) {
        const rl = quota.rate_limit || {};
        const pw = rl.primary_window;
        const sw = rl.secondary_window;
        base.plan = quota.plan_type || base.plan;
        if (pw) {
          base.fiveHourUsedPct = pw.used_percent ?? null;
          base.fiveHourResetSec = pw.reset_after_seconds ?? null;
          const normalized = _normalizeCpaWindow(pw, sw ? 300 : null);
          if (normalized) base.limits.push(normalized);
        }
        if (sw) {
          base.weeklyUsedPct = sw.used_percent ?? null;
          base.weeklyResetSec = sw.reset_after_seconds ?? null;
          const normalized = _normalizeCpaWindow(sw, 10080);
          if (normalized) base.limits.push(normalized);
        }
        base.limitReached = rl.limit_reached || false;
      }
    } catch (err) {
      console.warn("[quota] Codex proxy fetch failed:", f.name, err.message);
    }
    return base;
  }));

  const antigravityResults = await Promise.all(antigravityFiles.map(async (f) => {
    const base = {
      name: f.label || f.account || f.name,
      status: f.status || "unknown",
      statusMessage: f.status_message || "",
      unavailable: !!f.unavailable,
      success: f.success || 0,
      failed: f.failed || 0,
      models: [],
      groups: [],
    };
    try {
      const data = await fetchAntigravityQuotaViaProxy(managementKey, f.auth_index);
      if (data && data.models) {
        base.models = _flattenModels(data.models);
        base.groups = _buildAntigravityGroups(base.models, base.status, base.statusMessage);
      }
    } catch (err) {
      console.warn("[quota] Antigravity proxy fetch failed:", f.name, err.message);
    }
    return base;
  }));

  const geminiResults = await Promise.all(geminiFiles.map(async (f) => {
    const project = _extractProject(f.account);
    const base = {
      name: f.label || f.account || f.name,
      project,
      status: f.status || "unknown",
      unavailable: !!f.unavailable,
      success: f.success || 0,
      failed: f.failed || 0,
      models: [],
    };
    try {
      const data = await fetchGeminiCliQuotaViaProxy(managementKey, f.auth_index, project);
      if (data && data.buckets) {
        base.models = _flattenBuckets(data.buckets);
      }
    } catch (err) {
      console.warn("[quota] Gemini CLI proxy fetch failed:", f.name, err.message);
    }
    return base;
  }));

  return { codex: codexResults, antigravity: antigravityResults, gemini: geminiResults };
}

// ── Data model ──

function _formatLocalDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function _getHolidayCacheDir() {
  try {
    const { app } = require("electron");
    return path.join(app.getPath("userData"), "quota-cn-holidays");
  } catch {
    return null;
  }
}

function _holidayYearCachePath(year) {
  const dir = _getHolidayCacheDir();
  return dir ? path.join(dir, `${year}.json`) : null;
}

function _parseHolidayCnDays(payload) {
  const days = {};
  if (!payload || !Array.isArray(payload.days)) return days;
  for (const entry of payload.days) {
    if (!entry || typeof entry.date !== "string") continue;
    days[entry.date] = !!entry.isOffDay;
  }
  return days;
}

function _loadHolidayYearFromDisk(year) {
  const filePath = _holidayYearCachePath(year);
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

function _saveHolidayYearToDisk(year, days) {
  const dir = _getHolidayCacheDir();
  const filePath = _holidayYearCachePath(year);
  if (!dir || !filePath) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(days)}\n`, "utf8");
  } catch (err) {
    console.warn(`[quota] holiday cache write failed (${year}):`, err.message);
  }
}

async function _fetchHolidayYear(year) {
  const urls = [HOLIDAY_CDN_URL(year), HOLIDAY_GITHUB_URL(year)];
  let lastErr = null;
  for (const url of urls) {
    try {
      const payload = await httpGet(url, { "User-Agent": "clawd-on-desk" });
      const days = _parseHolidayCnDays(payload);
      if (Object.keys(days).length === 0 && (!payload || !Array.isArray(payload.days))) {
        throw new Error(`empty holiday payload for ${year}`);
      }
      return days;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`holiday fetch failed for ${year}`);
}

async function ensureHolidayYears(years) {
  const list = [...new Set((years || []).map((y) => Number(y)).filter((y) => Number.isInteger(y) && y > 1970))];
  await Promise.all(list.map(async (year) => {
    if (_holidayDaysByYear.has(year)) return;
    const fromDisk = _loadHolidayYearFromDisk(year);
    if (fromDisk) {
      _holidayDaysByYear.set(year, fromDisk);
      return;
    }
    try {
      const days = await _fetchHolidayYear(year);
      _holidayDaysByYear.set(year, days);
      _saveHolidayYearToDisk(year, days);
    } catch (err) {
      console.warn(`[quota] holiday year ${year} unavailable:`, err.message);
    }
  }));
}

function _pruneHolidayCache(keepYears) {
  const dir = _getHolidayCacheDir();
  if (!dir || !fs.existsSync(dir)) return;
  const keep = new Set((keepYears || []).map((y) => String(y)));
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = /^(\d{4})\.json$/.exec(name);
      if (!m) continue;
      if (keep.has(m[1])) continue;
      try { fs.unlinkSync(path.join(dir, name)); } catch {}
      _holidayDaysByYear.delete(Number(m[1]));
    }
  } catch {}
}

function _yearsInRange(start, end) {
  if (!(start instanceof Date) || !(end instanceof Date) || !(start < end)) return [];
  const lastInclusive = new Date(end.getTime() - 1);
  const years = [];
  for (let year = start.getFullYear(); year <= lastInclusive.getFullYear(); year += 1) {
    years.push(year);
  }
  return years;
}

function _cursorHolidayYears(cursorRaw) {
  if (!cursorRaw || typeof cursorRaw !== "object" || !cursorRaw.startOfMonth) return [];
  const startOfMonth = new Date(cursorRaw.startOfMonth);
  if (Number.isNaN(startOfMonth.getTime())) return [];
  const resetDate = new Date(startOfMonth);
  resetDate.setMonth(resetDate.getMonth() + 1);
  const now = new Date(Date.now());
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (!(startOfToday < resetDate)) return [];
  return _yearsInRange(startOfToday, resetDate);
}

// 中国工作日：有该年国务院表则优先；无表或未标注日再按周一到周五（含调休上班）
function _isChineseWorkday(date) {
  const key = _formatLocalDateKey(date);
  const yearDays = _holidayDaysByYear.get(date.getFullYear());
  if (yearDays && Object.prototype.hasOwnProperty.call(yearDays, key)) {
    return yearDays[key] === false;
  }
  const day = date.getDay();
  return day !== 0 && day !== 6;
}

// 统计 [start, end) 本地日历日内的中国工作日数
function _countWeekdays(start, end) {
  if (!(start instanceof Date) || !(end instanceof Date) || !(start < end)) return 0;
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  let count = 0;
  while (cursor < endDay) {
    if (_isChineseWorkday(cursor)) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  return count;
}

function _setHolidayDaysForTest(year, days) {
  if (days == null) _holidayDaysByYear.delete(year);
  else _holidayDaysByYear.set(year, days);
}

function _clearHolidayDaysForTest() {
  _holidayDaysByYear.clear();
}

function _remainingFromUsedPercent(usedPercent) {
  const used = Number(usedPercent);
  if (usedPercent == null || !Number.isFinite(used)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - used)));
}

function buildQuotaData(cursorRaw, cpaData, codexDirect, cursorTotal) {
  const result = { cursor: null, codex: [], cpa: null, updatedAt: Date.now() };

  // Cursor
  if (cursorRaw && typeof cursorRaw === "object") {
    const period = cursorRaw.currentPeriod;
    const plan = period && period.planUsage;
    // 按用量计费套餐：used/total/remaining 均为美分
    const usageMode = !!plan && Number(plan.limit) > 0;
    let totalUsed = 0;
    let maxUsage = cursorTotal || 500;
    if (usageMode) {
      maxUsage = Number(plan.limit);
      totalUsed = Number(plan.totalSpend) || 0;
    } else {
      const modelKeys = Object.keys(cursorRaw).filter((k) => k !== "startOfMonth" && k !== "currentPeriod");
      for (const key of modelKeys) {
        const entry = cursorRaw[key];
        if (entry && typeof entry.numRequests === "number") totalUsed += entry.numRequests;
        if (entry && typeof entry.maxRequestUsage === "number") maxUsage = entry.maxRequestUsage;
      }
    }
    const startOfMonth = cursorRaw.startOfMonth ? new Date(cursorRaw.startOfMonth) : null;
    const cycleEnd = usageMode ? Number(period.billingCycleEnd) : NaN;
    let daysRemaining = 0;
    let resetDate = null;
    let workdayAvg = 0;
    if (Number.isFinite(cycleEnd) && cycleEnd > 0) {
      resetDate = new Date(cycleEnd);
    } else if (startOfMonth) {
      resetDate = new Date(startOfMonth);
      resetDate.setMonth(resetDate.getMonth() + 1);
    }
    if (resetDate) {
      daysRemaining = Math.max(0, Math.ceil((resetDate - Date.now()) / 86400000));
    }
    const planRemaining = usageMode ? Number(plan.remaining) : NaN;
    const remaining = Number.isFinite(planRemaining)
      ? Math.max(0, planRemaining)
      : Math.max(0, maxUsage - totalUsed);
    // 日均：剩余额度 / 距重置的自然日天数（周期 = startOfMonth 起一个自然月），四舍五入为整数次
    const dailyAvg = daysRemaining > 0 ? Math.round(remaining / daysRemaining) : 0;
    // 工作日均：按国务院放假/调休后的真实剩余工作日均摊（无表则退回周一到周五）
    if (resetDate) {
      const now = new Date(Date.now());
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const workdaysRemaining = _countWeekdays(startOfToday, resetDate);
      workdayAvg = workdaysRemaining > 0 ? Math.round(remaining / workdaysRemaining) : 0;
    }

    result.cursor = {
      mode: usageMode ? "usage" : "requests",
      used: totalUsed,
      total: maxUsage,
      remaining,
      daysRemaining,
      dailyAvg,
      workdayAvg,
      resetDate: resetDate ? resetDate.toISOString() : null,
      percent: maxUsage > 0 ? Math.round((totalUsed / maxUsage) * 100) : 0,
      remainingPercent: maxUsage > 0 ? Math.max(0, Math.min(100, Math.round((remaining / maxUsage) * 100))) : 0,
      // Auto/Composer 池与第三方模型 API 池分别计量
      autoRemainingPercent: usageMode ? _remainingFromUsedPercent(plan.autoPercentUsed) : null,
      apiRemainingPercent: usageMode ? _remainingFromUsedPercent(plan.apiPercentUsed) : null,
    };
  }

  // CPA — 已结构化的 { codex: [...], antigravity: [...] }
  if (cpaData) {
    result.cpa = cpaData;
  }

  // 当前直登账号优先展示，CPA 管理的多账号继续追加且独立降级
  if (codexDirect) result.codex.push(codexDirect);
  if (cpaData?.codex) result.codex.push(...cpaData.codex);

  return result;
}

// ── Secrets file ──
// 开发模式：项目根目录 quota-secrets.json
// 打包模式：asar 内读不到，fallback 到 userData 目录

const SECRETS_PATH = path.join(__dirname, "..", "quota-secrets.json");

function _getUserDataSecretsPath() {
  try {
    const { app } = require("electron");
    return path.join(app.getPath("userData"), "quota-secrets.json");
  } catch {
    return null;
  }
}

function _readSecrets() {
  // 优先读项目根（开发模式可达）
  try {
    if (fs.existsSync(SECRETS_PATH)) {
      return JSON.parse(fs.readFileSync(SECRETS_PATH, "utf8"));
    }
  } catch {}
  // fallback 到 userData（打包模式）
  try {
    const udPath = _getUserDataSecretsPath();
    if (udPath && fs.existsSync(udPath)) {
      return JSON.parse(fs.readFileSync(udPath, "utf8"));
    }
  } catch {}
  return {};
}

// ── Quota manager ──

function initQuota(ctx) {
  let _timer = null;
  let _refreshPromise = null;
  let _lastRefreshAt = 0;
  let _quotaData = { cursor: null, codex: [], cpa: null, updatedAt: 0 };
  let _listeners = [];
  const _secrets = _readSecrets();

  function getQuotaData() {
    return _quotaData;
  }

  function onUpdate(fn) {
    _listeners.push(fn);
    return () => { _listeners = _listeners.filter((f) => f !== fn); };
  }

  function _notify() {
    for (const fn of _listeners) {
      try { fn(_quotaData); } catch {}
    }
  }

  async function refresh() {
    if (_refreshPromise) return _refreshPromise;
    _refreshPromise = _refresh();
    try {
      return await _refreshPromise;
    } finally {
      _refreshPromise = null;
    }
  }

  async function _refresh() {
    const cpaKey = _secrets.cpaKey || ctx.getQuotaPref("quotaCpaKey");
    const cursorPromise = (async () => {
      try {
        const token = await readCursorToken();
        if (!token) return null;
        const clientId = _secrets.cursorClientId || ctx.getQuotaPref("quotaCursorClientId");
        return await fetchCursorUsage(token, clientId);
      } catch (err) {
        console.warn("[quota] Cursor fetch failed:", err.message);
        return null;
      }
    })();
    const codexDirectPromise = fetchCodexQuotaDirect()
      .then((data) => ({ ok: true, data }))
      .catch((err) => {
        console.warn("[quota] Codex direct fetch failed:", err.message);
        return { ok: false, data: null };
      });
    const cpaPromise = cpaKey
      ? fetchFullCpaData(cpaKey)
        .then((data) => ({ ok: true, data }))
        .catch((err) => {
          console.warn("[quota] CPA fetch failed:", err.message);
          return { ok: false, data: null };
        })
      : Promise.resolve({ ok: true, data: null });

    const [cursorRaw, codexDirectResult, cpaResult] = await Promise.all([
      cursorPromise,
      codexDirectPromise,
      cpaPromise,
    ]);
    // 网络/API 短暂失败时保留上次成功快照，避免自动刷新把有效额度覆盖为空。
    // 成功返回 null（例如确实未登录）仍允许清空旧数据。
    const previousDirect = _quotaData.codex.find((credential) => credential.source === "direct") || null;
    const codexDirect = codexDirectResult.ok ? codexDirectResult.data : previousDirect;
    const cpaData = cpaResult.ok ? cpaResult.data : _quotaData.cpa;

    const holidayYears = _cursorHolidayYears(cursorRaw);
    if (holidayYears.length > 0) {
      await ensureHolidayYears(holidayYears);
      _pruneHolidayCache(holidayYears);
    }

    const cursorTotal = ctx.getQuotaPref("quotaCursorTotal") || 500;
    _quotaData = buildQuotaData(cursorRaw, cpaData, codexDirect, cursorTotal);
    _lastRefreshAt = Date.now();
    console.log(`[quota] refreshed at ${new Date().toLocaleString("zh-CN", { hour12: false })}`);
    _notify();
    return _quotaData;
  }

  // 面板显示时按需刷新：距上次刷新超过 staleMs 才触发
  function refreshIfStale(staleMs) {
    if (Date.now() - _lastRefreshAt >= staleMs) refresh();
  }

  function start() {
    if (_timer) return;
    refresh();
    const configuredInterval = ctx.getQuotaPref("quotaRefreshInterval");
    const refreshInterval = Number.isFinite(configuredInterval) ? configuredInterval : 600000;
    _timer = setInterval(refresh, refreshInterval);
  }

  function stop() {
    if (_timer) { clearInterval(_timer); _timer = null; }
  }

  return {
    getQuotaData,
    refresh,
    refreshIfStale,
    onUpdate,
    start,
    stop,
  };
}

module.exports = initQuota;
module.exports.__test = {
  _buildAntigravityGroups,
  _isAgQuotaExhausted,
  _isCpaAuthEnabled,
  _normalizeCodexAppServerData,
  _normalizeCpaWindow,
  _countWeekdays,
  _isChineseWorkday,
  _yearsInRange,
  _cursorHolidayYears,
  _parseHolidayCnDays,
  _setHolidayDaysForTest,
  _clearHolidayDaysForTest,
  ensureHolidayYears,
  buildQuotaData,
};
