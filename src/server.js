// src/server.js — HTTP server route dispatcher and integration sync runtime

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  DEFAULT_SERVER_PORT,
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  clearRuntimeConfig,
  getPortCandidates,
  readRuntimePort,
  writeRuntimeConfig,
} = require("../hooks/server-config");
const { createIntegrationSyncRuntime } = require("./integration-sync");
const {
  sendStateHealthResponse,
  handleStatePost,
} = require("./server-route-state");
const {
  handlePermissionPost,
  shouldBypassCCBubble,
  shouldBypassCodexBubble,
  shouldBypassOpencodeBubble,
} = require("./server-route-permission");
const {
  createSingleRequestHookEventRecorder,
  recordHookEventInBuffer,
  getRecentHookEventsFromBuffer,
} = require("./server-hook-events");

module.exports = function initServer(ctx) {

let httpServer = null;
let activeServerPort = null;
let settingsWatcher = null;
const codexOfficialTurns = new Map();
const recentHookEvents = new Map();

function getHookServerPort() {
  return activeServerPort || readRuntimePort() || DEFAULT_SERVER_PORT;
}

function isAgentEnabled(agentId) {
  if (typeof ctx.isAgentEnabled !== "function") return true;
  return ctx.isAgentEnabled(agentId) !== false;
}

function shouldManageClaudeHooks() {
  return ctx.manageClaudeHooksAutomatically !== false;
}

function shouldDropForDnd() {
  if (typeof ctx.shouldDropForDnd === "function") {
    try { return !!ctx.shouldDropForDnd(); } catch {}
  }
  return !!ctx.doNotDisturb;
}

function recordHookEvent(data, route, outcome) {
  return recordHookEventInBuffer(recentHookEvents, data, route, outcome);
}

function createRequestHookRecorder(data, defaultRoute) {
  return createSingleRequestHookEventRecorder(recordHookEvent, data, defaultRoute);
}

function getRecentHookEvents(options = {}) {
  return getRecentHookEventsFromBuffer(recentHookEvents, options);
}

function clearRecentHookEvents(agentId) {
  if (typeof agentId === "string" && agentId) recentHookEvents.delete(agentId);
  else recentHookEvents.clear();
}

const integrationSync = createIntegrationSyncRuntime({
  ctx,
  getHookServerPort,
  shouldManageClaudeHooks,
  isAgentEnabled,
  startClaudeSettingsWatcher,
  stopClaudeSettingsWatcher,
});
const {
  syncClawdHooks,
  syncGeminiHooks,
  syncCursorHooks,
  syncCodeBuddyHooks,
  syncKiroHooks,
  syncCodexHooks,
  syncOpencodePlugin,
  syncIntegrationForAgent,
  repairIntegrationForAgent,
  stopIntegrationForAgent,
  syncEnabledStartupIntegrations,
} = integrationSync;

// Watch ~/.claude/ directory for settings.json overwrites that wipe hooks.
const HOOK_MARKER = "clawd-hook.js";
const SETTINGS_FILENAME = "settings.json";
function startClaudeSettingsWatcher() {
  if (settingsWatcher) return true;
  const settingsDir = path.join(os.homedir(), ".claude");
  const settingsPath = path.join(settingsDir, SETTINGS_FILENAME);
  let debounceTimer = null;
  let lastSyncTime = 0;
  try {
    settingsWatcher = fs.watch(settingsDir, (_event, filename) => {
      if (filename && filename !== SETTINGS_FILENAME) return;
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (Date.now() - lastSyncTime < 5000) return;
        try {
          const raw = fs.readFileSync(settingsPath, "utf-8");
          if (!raw.includes(HOOK_MARKER)) {
            console.log("Clawd: hooks wiped from settings.json — re-registering");
            lastSyncTime = Date.now();
            syncClawdHooks();
          }
        } catch {}
      }, 1000);
    });
    settingsWatcher.on("error", (err) => {
      console.warn("Clawd: settings watcher error:", err.message);
    });
    return true;
  } catch (err) {
    console.warn("Clawd: failed to watch settings directory:", err.message);
    settingsWatcher = null;
    return false;
  }
}

function stopClaudeSettingsWatcher() {
  if (!settingsWatcher) return false;
  try { settingsWatcher.close(); } catch {}
  settingsWatcher = null;
  return true;
}

function startHttpServer() {
  httpServer = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/state") {
      sendStateHealthResponse(res, { getHookServerPort });
    } else if (req.method === "POST" && req.url === "/state") {
      handleStatePost(req, res, {
        ctx,
        createRequestHookRecorder,
        shouldDropForDnd,
        codexOfficialTurns,
      });
    } else if (req.method === "POST" && req.url === "/permission") {
      handlePermissionPost(req, res, {
        ctx,
        createRequestHookRecorder,
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  const listenPorts = getPortCandidates();
  let listenIndex = 0;
  httpServer.on("error", (err) => {
    if (!activeServerPort && err.code === "EADDRINUSE" && listenIndex < listenPorts.length - 1) {
      listenIndex++;
      httpServer.listen(listenPorts[listenIndex], "127.0.0.1");
      return;
    }
    if (!activeServerPort && err.code === "EADDRINUSE") {
      const firstPort = listenPorts[0];
      const lastPort = listenPorts[listenPorts.length - 1];
      console.warn(`Ports ${firstPort}-${lastPort} are occupied — state sync and permission bubbles are disabled`);
    } else {
      console.error("HTTP server error:", err.message);
    }
  });

  httpServer.on("listening", () => {
    activeServerPort = listenPorts[listenIndex];
    writeRuntimeConfig(activeServerPort);
    console.log(`Clawd state server listening on 127.0.0.1:${activeServerPort}`);
    setImmediate(() => {
      syncEnabledStartupIntegrations();
    });
  });

  httpServer.listen(listenPorts[listenIndex], "127.0.0.1");
}

function cleanup() {
  clearRuntimeConfig();
  stopClaudeSettingsWatcher();
  if (httpServer) httpServer.close();
}

return {
  startHttpServer,
  getHookServerPort,
  getRecentHookEvents,
  clearRecentHookEvents,
  syncClawdHooks,
  syncGeminiHooks,
  syncCursorHooks,
  syncCodeBuddyHooks,
  syncKiroHooks,
  syncCodexHooks,
  syncOpencodePlugin,
  syncIntegrationForAgent,
  repairIntegrationForAgent,
  stopIntegrationForAgent,
  cleanup,
};

};

module.exports.__test = { shouldBypassCCBubble, shouldBypassCodexBubble, shouldBypassOpencodeBubble };
