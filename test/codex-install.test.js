const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  CODEX_OFFICIAL_HOOK_EVENTS,
  buildCodexStateHookCommand,
  registerCodexHooks,
  unregisterCodexHooks,
} = require("../hooks/codex-install");

const tempDirs = [];

function makeTempCodexDir(initialHooks = null, configText = null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-install-"));
  const codexDir = path.join(tmpDir, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  if (initialHooks !== null) {
    fs.writeFileSync(path.join(codexDir, "hooks.json"), JSON.stringify(initialHooks, null, 2), "utf8");
  }
  if (configText !== null) {
    fs.writeFileSync(path.join(codexDir, "config.toml"), configText, "utf8");
  }
  tempDirs.push(tmpDir);
  return codexDir;
}

function captureConsoleLogs(fn) {
  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => logs.push(args.join(" "));
  console.warn = (...args) => logs.push(args.join(" "));
  try {
    const result = fn();
    return { result, logs };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("Codex hook installer", () => {
  it("registers official hook events and features.hooks", () => {
    const codexDir = makeTempCodexDir({});
    const result = registerCodexHooks({
      silent: true,
      codexDir,
      nodeBin: "/usr/local/bin/node",
      platform: "linux",
    });

    assert.strictEqual(result.added, CODEX_OFFICIAL_HOOK_EVENTS.length);
    assert.strictEqual(result.configChanged, true);
    const settings = JSON.parse(fs.readFileSync(path.join(codexDir, "hooks.json"), "utf8"));
    for (const event of CODEX_OFFICIAL_HOOK_EVENTS) {
      const hook = settings.hooks[event][0].hooks[0];
      assert.strictEqual(hook.type, "command");
      assert.strictEqual(hook.timeout, event === "PermissionRequest" ? 600 : 30);
      assert.ok(hook.command.includes("codex-hook.js"));
    }
    assert.match(fs.readFileSync(path.join(codexDir, "config.toml"), "utf8"), /hooks = true/);
  });

  it("is idempotent", () => {
    const codexDir = makeTempCodexDir({});
    registerCodexHooks({ silent: true, codexDir, nodeBin: "/usr/local/bin/node", platform: "linux" });
    const result = registerCodexHooks({ silent: true, codexDir, nodeBin: "/usr/local/bin/node", platform: "linux" });
    assert.strictEqual(result.added, 0);
    assert.strictEqual(result.updated, 0);
    assert.strictEqual(result.skipped, CODEX_OFFICIAL_HOOK_EVENTS.length);
  });

  it("prints Codex /hooks activation reminder when hooks change", () => {
    const codexDir = makeTempCodexDir({});
    const { logs } = captureConsoleLogs(() => registerCodexHooks({
      codexDir,
      nodeBin: "/usr/local/bin/node",
      platform: "linux",
    }));

    assert.match(logs.join("\n"), /run \/hooks to review/);
  });

  it("does not flip explicit hooks=false unless forced", () => {
    const codexDir = makeTempCodexDir({}, "[features]\nhooks = false\n");
    const result = registerCodexHooks({ silent: true, codexDir, nodeBin: "/usr/local/bin/node", platform: "linux" });
    assert.strictEqual(result.configChanged, false);
    assert.match(result.warnings[0], /hooks = false/);
  });

  it("formats Windows commands for PowerShell", () => {
    assert.strictEqual(
      buildCodexStateHookCommand("C:\\node.exe", "D:/repo/hooks/codex-hook.js", "win32"),
      '& "C:\\node.exe" "D:/repo/hooks/codex-hook.js"'
    );
  });

  it("unregisters only codex-hook entries", () => {
    const codexDir = makeTempCodexDir({});
    registerCodexHooks({ silent: true, codexDir, nodeBin: "/usr/local/bin/node", platform: "linux" });
    const result = unregisterCodexHooks({ silent: true, codexDir });
    assert.strictEqual(result.removed, CODEX_OFFICIAL_HOOK_EVENTS.length);
  });
});
