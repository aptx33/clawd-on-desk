"use strict";

const DefaultCodexSubagentClassifier = require("../agents/codex-subagent-classifier");
const {
  buildCodexMonitorUpdateOptions,
  isCodexMonitorPermissionEvent,
} = require("./codex-monitor-callback");

const CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS = 10 * 60 * 1000;
const CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS = new Set([
  "session_meta",
  "event_msg:task_started",
  "event_msg:user_message",
  "event_msg:guardian_assessment",
  "response_item:function_call",
  "response_item:custom_tool_call",
  "event_msg:exec_command_end",
  "event_msg:patch_apply_end",
  "event_msg:custom_tool_call_output",
  "event_msg:task_complete",
]);

function createAgentRuntimeMain(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const logWarn = typeof options.logWarn === "function" ? options.logWarn : console.warn;
  const loadCodexLogMonitor = options.loadCodexLogMonitor || (() => require("../agents/codex-log-monitor"));
  const loadCodexAgent = options.loadCodexAgent || (() => require("../agents/codex"));
  const codexSubagentClassifier = options.codexSubagentClassifier || new DefaultCodexSubagentClassifier();
  const getServer = options.getServer || (() => null);
  const getStateRuntime = options.getStateRuntime || (() => null);
  const getPermissionRuntime = options.getPermissionRuntime || (() => null);
  const isAgentEnabled = options.isAgentEnabled || (() => true);
  const updateSession = options.updateSession || (() => {});
  const noteAgentActivity = options.noteAgentActivity || (() => {});
  const showCodexNotifyBubble = options.showCodexNotifyBubble || (() => {});
  const clearCodexNotifyBubbles = options.clearCodexNotifyBubbles || (() => {});

  let codexMonitor = null;
  const codexOfficialHookSessions = new Map();
  const codexOfficialPermissionSessions = new Map();

  function markRecentSession(map, sessionId) {
    if (!sessionId) return;
    map.set(String(sessionId), now());
  }

  function hasRecentSession(map, sessionId) {
    const key = String(sessionId);
    const lastHookAt = map.get(key);
    if (!lastHookAt) return false;
    if (now() - lastHookAt > CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS) {
      map.delete(key);
      return false;
    }
    return true;
  }

  function markCodexOfficialHookSession(sessionId) {
    markRecentSession(codexOfficialHookSessions, sessionId);
  }

  function markCodexOfficialPermissionSession(sessionId) {
    markRecentSession(codexOfficialPermissionSessions, sessionId);
  }

  function hasRecentCodexOfficialHookSession(sessionId) {
    return hasRecentSession(codexOfficialHookSessions, sessionId);
  }

  function hasRecentCodexOfficialPermissionSession(sessionId) {
    return hasRecentSession(codexOfficialPermissionSessions, sessionId);
  }

  function shouldSuppressCodexLogEvent(sessionId, state, event) {
    if (state === "codex-permission") return hasRecentCodexOfficialPermissionSession(sessionId);
    if (!CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS.has(event)) return false;
    return hasRecentCodexOfficialHookSession(sessionId);
  }

  function updateSessionFromServer(sessionId, state, event, opts = {}) {
    if (opts && opts.agentId === "codex" && opts.hookSource === "codex-official") {
      markCodexOfficialHookSession(sessionId);
      if (event === "PermissionRequest") markCodexOfficialPermissionSession(sessionId);
    }
    return updateSession(sessionId, state, event, opts);
  }

  function startMonitorForAgent(agentId) {
    if (agentId === "codex" && codexMonitor) codexMonitor.start();
  }

  function stopMonitorForAgent(agentId) {
    if (agentId === "codex" && codexMonitor) codexMonitor.stop();
  }

  function callServer(method, ...args) {
    const server = getServer();
    return server && typeof server[method] === "function" ? server[method](...args) : false;
  }

  function syncIntegrationForAgent(agentId) {
    return callServer("syncIntegrationForAgent", agentId);
  }

  function repairIntegrationForAgent(agentId, optionsArg) {
    return callServer("repairIntegrationForAgent", agentId, optionsArg);
  }

  function stopIntegrationForAgent(agentId) {
    return callServer("stopIntegrationForAgent", agentId);
  }

  function clearSessionsByAgent(agentId) {
    const state = getStateRuntime();
    return state && typeof state.clearSessionsByAgent === "function" ? state.clearSessionsByAgent(agentId) : 0;
  }

  function dismissPermissionsByAgent(agentId) {
    const perm = getPermissionRuntime();
    return perm && typeof perm.dismissPermissionsByAgent === "function" ? perm.dismissPermissionsByAgent(agentId) : 0;
  }

  function startCodexLogMonitor() {
    if (codexMonitor) {
      if (isAgentEnabled("codex")) codexMonitor.start();
      return codexMonitor;
    }
    try {
      const CodexLogMonitor = loadCodexLogMonitor();
      const codexAgent = loadCodexAgent();
      codexMonitor = new CodexLogMonitor(codexAgent, (sid, state, event, extra) => {
        if (shouldSuppressCodexLogEvent(sid, state, event)) return;
        if (state === "codex-stuck") {
          noteAgentActivity({ sessionId: sid, state, event, agentId: "codex" });
          return;
        }
        const headless = extra && extra.headless === true;
        if (isCodexMonitorPermissionEvent(state)) {
          noteAgentActivity({ sessionId: sid, state, event, agentId: "codex", headless });
          return;
        }
        clearCodexNotifyBubbles(sid, `codex-state-transition:${state}`);
        noteAgentActivity({ sessionId: sid, state, event, agentId: "codex", headless });
        updateSession(sid, state, event, buildCodexMonitorUpdateOptions(extra, { includeHeadless: true }));
      }, { classifier: codexSubagentClassifier });
      if (isAgentEnabled("codex")) codexMonitor.start();
    } catch (err) {
      logWarn("Clawd: Codex log monitor not started:", err && err.message);
    }
    return codexMonitor;
  }

  function cleanup() {
    if (codexMonitor && typeof codexMonitor.stop === "function") codexMonitor.stop();
    codexOfficialHookSessions.clear();
    codexOfficialPermissionSessions.clear();
  }

  return {
    getCodexSubagentClassifier: () => codexSubagentClassifier,
    startCodexLogMonitor,
    startMonitorForAgent,
    stopMonitorForAgent,
    syncIntegrationForAgent,
    repairIntegrationForAgent,
    stopIntegrationForAgent,
    clearSessionsByAgent,
    dismissPermissionsByAgent,
    updateSessionFromServer,
    markCodexOfficialHookSession,
    markCodexOfficialPermissionSession,
    shouldSuppressCodexLogEvent,
    cleanup,
  };
}

createAgentRuntimeMain.CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS = CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS;
createAgentRuntimeMain.CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS = CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS;

module.exports = createAgentRuntimeMain;
