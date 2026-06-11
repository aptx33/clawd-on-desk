"use strict";

function createIntegrationSyncRuntime(options = {}) {
  const ctx = options.ctx || {};
  const getHookServerPort = options.getHookServerPort;
  const shouldManageClaudeHooks = options.shouldManageClaudeHooks;
  const isAgentEnabled = options.isAgentEnabled;
  const startClaudeSettingsWatcher = options.startClaudeSettingsWatcher;
  const stopClaudeSettingsWatcher = options.stopClaudeSettingsWatcher;

  function syncClawdHooks() {
    try {
      const { registerHooks } = require("../hooks/install.js");
      const { added, updated, removed } = registerHooks({
        silent: true,
        autoStart: ctx.autoStartWithClaude,
        port: getHookServerPort(),
      });
      if (added > 0 || updated > 0 || removed > 0) {
        console.log(`Clawd: synced hooks (added ${added}, updated ${updated}, removed ${removed})`);
      }
      return { status: "ok", added, updated, removed };
    } catch (err) {
      console.warn("Clawd: failed to sync hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Claude hooks" };
    }
  }

  function syncGeminiHooks() {
    try {
      const { registerGeminiHooks } = require("../hooks/gemini-install.js");
      const { added, updated } = registerGeminiHooks({ silent: true });
      if (added > 0 || updated > 0) console.log(`Clawd: synced Gemini hooks (added ${added}, updated ${updated})`);
      return { status: "ok", added, updated };
    } catch (err) {
      console.warn("Clawd: failed to sync Gemini hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Gemini hooks" };
    }
  }

  function syncCodeBuddyHooks() {
    try {
      const { registerCodeBuddyHooks } = require("../hooks/codebuddy-install.js");
      const { added, updated } = registerCodeBuddyHooks({ silent: true });
      if (added > 0 || updated > 0) console.log(`Clawd: synced CodeBuddy hooks (added ${added}, updated ${updated})`);
      return { status: "ok", added, updated };
    } catch (err) {
      console.warn("Clawd: failed to sync CodeBuddy hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync CodeBuddy hooks" };
    }
  }

  function syncKiroHooks() {
    try {
      const { registerKiroHooks } = require("../hooks/kiro-install.js");
      const { added, updated } = registerKiroHooks({ silent: true });
      if (added > 0 || updated > 0) console.log(`Clawd: synced Kiro hooks (added ${added}, updated ${updated})`);
      return { status: "ok", added, updated };
    } catch (err) {
      console.warn("Clawd: failed to sync Kiro hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Kiro hooks" };
    }
  }

  function syncCursorHooks() {
    try {
      const { registerCursorHooks } = require("../hooks/cursor-install.js");
      const { added, updated } = registerCursorHooks({ silent: true });
      if (added > 0 || updated > 0) console.log(`Clawd: synced Cursor hooks (added ${added}, updated ${updated})`);
      return { status: "ok", added, updated };
    } catch (err) {
      console.warn("Clawd: failed to sync Cursor hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Cursor hooks" };
    }
  }

  function syncCodexHooks() {
    try {
      const { registerCodexHooks } = require("../hooks/codex-install.js");
      const { added, updated, configChanged, warnings } = registerCodexHooks({ silent: true });
      if (added > 0 || updated > 0 || configChanged) {
        console.log(`Clawd: synced Codex hooks (added ${added}, updated ${updated}, configChanged=${!!configChanged})`);
      }
      if (Array.isArray(warnings)) {
        for (const warning of warnings) console.warn(`Clawd: Codex hook sync warning: ${warning}`);
      }
      return { status: "ok", added, updated, configChanged, warnings };
    } catch (err) {
      console.warn("Clawd: failed to sync Codex hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Codex hooks" };
    }
  }

  function repairCodexHooks(optionsArg = {}) {
    try {
      const { registerCodexHooks } = require("../hooks/codex-install.js");
      const { added, updated, configChanged, warnings } = registerCodexHooks({
        silent: true,
        forceCodexHooksFeature: optionsArg && optionsArg.forceCodexHooksFeature === true,
      });
      if (added > 0 || updated > 0 || configChanged) {
        console.log(`Clawd: repaired Codex hooks (added ${added}, updated ${updated}, configChanged=${!!configChanged})`);
      }
      if (Array.isArray(warnings) && warnings.length > 0) {
        for (const warning of warnings) console.warn(`Clawd: Codex hook repair warning: ${warning}`);
        return { status: "error", message: `Codex hooks were repaired, but ${warnings.join("; ")}` };
      }
      return { status: "ok", added, updated, configChanged };
    } catch (err) {
      console.warn("Clawd: failed to repair Codex hooks:", err.message);
      return { status: "error", message: err && err.message };
    }
  }

  function syncOpencodePlugin() {
    try {
      const { registerOpencodePlugin } = require("../hooks/opencode-install.js");
      const { added, created } = registerOpencodePlugin({ silent: true });
      if (added || created) console.log(`Clawd: synced opencode plugin (added=${added}, created=${created})`);
      return { status: "ok", added, created };
    } catch (err) {
      console.warn("Clawd: failed to sync opencode plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync opencode plugin" };
    }
  }

  const AGENT_INTEGRATION_SYNCERS = Object.freeze({
    "gemini-cli": syncGeminiHooks,
    "cursor-agent": syncCursorHooks,
    codebuddy: syncCodeBuddyHooks,
    "kiro-cli": syncKiroHooks,
    codex: syncCodexHooks,
    opencode: syncOpencodePlugin,
  });

  const AGENT_INTEGRATION_REPAIRERS = Object.freeze({
    ...AGENT_INTEGRATION_SYNCERS,
    codex: repairCodexHooks,
  });

  function syncIntegrationForAgent(agentId) {
    if (agentId === "claude-code") {
      if (!shouldManageClaudeHooks()) return false;
      const result = syncClawdHooks();
      startClaudeSettingsWatcher();
      return result && typeof result === "object" ? result : true;
    }
    const sync = AGENT_INTEGRATION_SYNCERS[agentId];
    if (typeof sync !== "function") return false;
    const result = sync();
    return result && typeof result === "object" ? result : true;
  }

  function repairIntegrationForAgent(agentId, optionsArg = {}) {
    if (agentId === "claude-code") return syncIntegrationForAgent(agentId);
    const repair = AGENT_INTEGRATION_REPAIRERS[agentId];
    if (typeof repair !== "function") return false;
    const result = repair(optionsArg);
    if (result && typeof result === "object") return result;
    return true;
  }

  function stopIntegrationForAgent(agentId) {
    if (agentId !== "claude-code") return false;
    return stopClaudeSettingsWatcher();
  }

  function syncEnabledStartupIntegrations() {
    if (shouldManageClaudeHooks() && isAgentEnabled("claude-code")) {
      syncClawdHooks();
      startClaudeSettingsWatcher();
    }
    for (const [agentId, sync] of Object.entries(AGENT_INTEGRATION_SYNCERS)) {
      if (isAgentEnabled(agentId)) sync();
    }
  }

  return {
    syncClawdHooks,
    syncGeminiHooks,
    syncCursorHooks,
    syncCodeBuddyHooks,
    syncKiroHooks,
    syncCodexHooks,
    syncOpencodePlugin,
    repairCodexHooks,
    syncIntegrationForAgent,
    repairIntegrationForAgent,
    stopIntegrationForAgent,
    syncEnabledStartupIntegrations,
  };
}

module.exports = {
  createIntegrationSyncRuntime,
};
