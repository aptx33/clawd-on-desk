const { describe, it } = require("node:test");
const assert = require("node:assert");
const createAgentRuntimeMain = require("../src/agent-runtime-main");

describe("agent-runtime-main Codex official hook suppression", () => {
  it("does not suppress JSONL codex-permission after lifecycle-only official hook session", () => {
    let now = 1000;
    const runtime = createAgentRuntimeMain({ now: () => now });
    runtime.markCodexOfficialHookSession("codex:s1");
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s1", "codex-permission", "response_item:function_call"), false);
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s1", "working", "response_item:function_call"), true);
    now += createAgentRuntimeMain.CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS + 1;
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s1", "working", "response_item:function_call"), false);
  });

  it("suppresses JSONL codex-permission after official PermissionRequest hook", () => {
    let now = 1000;
    const runtime = createAgentRuntimeMain({ now: () => now });
    runtime.markCodexOfficialPermissionSession("codex:s1");
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s1", "codex-permission", "response_item:function_call"), true);
    now += createAgentRuntimeMain.CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS + 1;
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s1", "codex-permission", "response_item:function_call"), false);
  });

  it("marks sessions from server updates with codex-official hook source", () => {
    const calls = [];
    const runtime = createAgentRuntimeMain({
      updateSession: (...args) => calls.push(args),
    });
    runtime.updateSessionFromServer("codex:s2", "working", "PreToolUse", {
      agentId: "codex",
      hookSource: "codex-official",
    });
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s2", "working", "response_item:function_call"), true);
    assert.strictEqual(calls.length, 1);
  });

  it("marks official PermissionRequest server updates for permission fallback suppression", () => {
    const runtime = createAgentRuntimeMain();
    runtime.updateSessionFromServer("codex:s3", "notification", "PermissionRequest", {
      agentId: "codex",
      hookSource: "codex-official",
    });
    assert.strictEqual(runtime.shouldSuppressCodexLogEvent("codex:s3", "codex-permission", "response_item:function_call"), true);
  });

  it("does not show notification bubbles for JSONL codex-permission heuristics", () => {
    let monitorCallback = null;
    class FakeCodexLogMonitor {
      constructor(_agent, callback) {
        monitorCallback = callback;
      }
      start() {}
    }

    const calls = {
      updateSession: 0,
      noteAgentActivity: 0,
      showCodexNotifyBubble: 0,
    };
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeCodexLogMonitor,
      loadCodexAgent: () => ({}),
      updateSession: () => { calls.updateSession++; },
      noteAgentActivity: () => { calls.noteAgentActivity++; },
      showCodexNotifyBubble: () => { calls.showCodexNotifyBubble++; },
    });

    runtime.startCodexLogMonitor();
    monitorCallback("codex:s4", "codex-permission", "response_item:function_call", {
      permissionDetail: { command: "sed -n '1,20p' file" },
    });

    assert.strictEqual(calls.updateSession, 0);
    assert.strictEqual(calls.noteAgentActivity, 1);
    assert.strictEqual(calls.showCodexNotifyBubble, 0);
  });
});
