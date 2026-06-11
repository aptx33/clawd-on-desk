const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const { handlePermissionPost } = require("../src/server-route-permission");

function createRequest(payload) {
  const req = new EventEmitter();
  process.nextTick(() => {
    req.emit("data", Buffer.from(JSON.stringify(payload)));
    req.emit("end");
  });
  return req;
}

function createResponse() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = null;
  res.body = "";
  res.destroyed = false;
  res.writableFinished = false;
  res.writeHead = (statusCode, headers) => {
    res.statusCode = statusCode;
    res.headers = headers || {};
  };
  res.end = (body = "") => {
    res.body += body;
    res.writableFinished = true;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit("close");
  };
  return res;
}

function waitTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createCtx(overrides = {}) {
  return {
    doNotDisturb: false,
    hideBubbles: false,
    pendingPermissions: [],
    sessions: new Map(),
    PASSTHROUGH_TOOLS: new Set(),
    permLog: () => {},
    isAgentEnabled: () => true,
    isAgentPermissionsEnabled: () => true,
    updateSession: () => {},
    showPermissionBubble: () => {},
    resolvePermissionEntry: () => {},
    sendPermissionResponse: (res, behavior, message) => {
      res.writeHead(200);
      res.end(JSON.stringify({ behavior, message }));
    },
    ...overrides,
  };
}

function recorder(events) {
  return () => ({
    accepted: () => events.push("accepted"),
    droppedByDnd: () => events.push("dnd"),
    droppedByDisabled: () => events.push("disabled"),
  });
}

describe("server-route-permission Codex branch", () => {
  it("returns no-decision in DND so Codex can fall back to native review", async () => {
    const events = [];
    const ctx = createCtx({ doNotDisturb: true });
    const res = createResponse();

    handlePermissionPost(createRequest({
      agent_id: "codex",
      tool_name: "exec_command",
      tool_input: { cmd: "pwd" },
      session_id: "codex:s1",
    }), res, { ctx, createRequestHookRecorder: recorder(events) });
    await waitTick();

    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(events, ["dnd"]);
    assert.strictEqual(ctx.pendingPermissions.length, 0);
  });

  it("clears pending permission when Codex bubble creation throws", async () => {
    const events = [];
    const ctx = createCtx({
      showPermissionBubble: () => {
        throw new Error("window failed");
      },
    });
    const res = createResponse();

    handlePermissionPost(createRequest({
      agent_id: "codex",
      tool_name: "exec_command",
      tool_input: { cmd: "pwd" },
      session_id: "codex:s2",
    }), res, { ctx, createRequestHookRecorder: recorder(events) });
    await waitTick();

    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(events, ["accepted"]);
    assert.strictEqual(ctx.pendingPermissions.length, 0);
  });
});
