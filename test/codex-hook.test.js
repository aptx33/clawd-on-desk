const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  buildCodexNoDecisionOutput,
  buildCodexPermissionOutput,
  buildPermissionBody,
  buildStateBody,
  normalizeCodexSessionId,
  sanitizeCodexPermissionOutput,
} = require("../hooks/codex-hook");

function fakeResolve() {
  return {
    stablePid: 123,
    agentPid: 456,
    detectedEditor: "cursor",
    pidChain: [456, 123],
  };
}

describe("Codex official hook", () => {
  it("builds PermissionRequest body for /permission", () => {
    const body = buildPermissionBody({
      hook_event_name: "PermissionRequest",
      session_id: "s1",
      tool_name: "exec_command",
      tool_input: { cmd: "npm test", description: "Run tests" },
      cwd: "/repo",
      turn_id: "t1",
      model: "gpt-5",
    }, fakeResolve);

    assert.strictEqual(body.agent_id, "codex");
    assert.strictEqual(body.hook_source, "codex-official");
    assert.strictEqual(body.session_id, "codex:s1");
    assert.strictEqual(body.tool_name, "exec_command");
    assert.strictEqual(body.cwd, "/repo");
    assert.strictEqual(body.source_pid, 123);
    assert.strictEqual(body.agent_pid, 456);
    assert.ok(body.tool_input_fingerprint);
  });

  it("builds state body for /state", () => {
    const body = buildStateBody({
      hook_event_name: "PreToolUse",
      session_id: "s2",
      tool_name: "apply_patch",
      tool_input: { patch: "x" },
      cwd: "/repo",
      turn_id: "t2",
    }, fakeResolve);

    assert.strictEqual(body.state, "working");
    assert.strictEqual(body.session_id, "codex:s2");
    assert.strictEqual(body.event, "PreToolUse");
    assert.strictEqual(body.hook_source, "codex-official");
    assert.ok(body.tool_input_fingerprint);
  });

  it("adds assistant output and session title on Stop", () => {
    const oldHome = process.env.CODEX_HOME;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-hook-"));
    const sid = "019e8f00-1111-7222-8333-abcdefabcdef";
    const transcriptPath = path.join(tmpDir, `rollout-2026-06-04T00-00-00-${sid}.jsonl`);
    fs.writeFileSync(path.join(tmpDir, "session_index.jsonl"), JSON.stringify({
      id: sid,
      thread_name: "Hook review",
    }) + "\n", "utf8");
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ type: "session_meta", payload: { id: sid, originator: "Codex Desktop" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: "done with approval" } }),
    ].join("\n") + "\n", "utf8");

    try {
      process.env.CODEX_HOME = tmpDir;
      const body = buildStateBody({
        hook_event_name: "Stop",
        session_id: "ignored",
        transcript_path: transcriptPath,
      }, fakeResolve);

      assert.strictEqual(body.session_id, `codex:${sid}`);
      assert.strictEqual(body.assistant_last_output, "done with approval");
      assert.strictEqual(body.session_title, "Hook review");
    } finally {
      if (oldHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldHome;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses Codex no-decision fallback for invalid responses", () => {
    assert.strictEqual(buildCodexNoDecisionOutput(), "{}");
    assert.strictEqual(sanitizeCodexPermissionOutput("not json"), "{}");
    assert.strictEqual(sanitizeCodexPermissionOutput("{}"), "{}");
  });

  it("formats Codex permission output", () => {
    const parsed = JSON.parse(buildCodexPermissionOutput({ behavior: "deny", message: "no" }));
    assert.deepStrictEqual(parsed, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "no" },
      },
    });
  });

  it("normalizes transcript session ids", () => {
    assert.strictEqual(normalizeCodexSessionId("abc"), "codex:abc");
    assert.strictEqual(normalizeCodexSessionId("codex:abc"), "codex:abc");
  });
});
