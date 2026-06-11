"use strict";

const {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
} = require("../hooks/server-config");
const { CODEX_OFFICIAL_HOOK_SOURCE } = require("./server-codex-official-turns");
const {
  truncateDeep,
  normalizePermissionSuggestions,
  normalizeElicitationToolInput,
  normalizeHookToolUseId,
  normalizeCodexPermissionToolInput,
  buildToolInputFingerprint,
} = require("./server-permission-utils");

const MAX_PERMISSION_BODY_BYTES = 524288;

function arePermissionBubblesEnabled(ctx) {
  if (typeof ctx.getBubblePolicy === "function") {
    try {
      const policy = ctx.getBubblePolicy("permission");
      if (policy && typeof policy.enabled === "boolean") return policy.enabled;
    } catch {}
  }
  return !ctx.hideBubbles;
}

function shouldBypassCCBubble(ctx, toolName, agentId) {
  if (toolName === "ExitPlanMode" || toolName === "AskUserQuestion") return false;
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled(agentId);
}

function shouldBypassOpencodeBubble(ctx) {
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("opencode");
}

function shouldBypassCodexBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("codex");
}

function shouldInterceptCodexPermission(ctx) {
  if (typeof ctx.isCodexPermissionInterceptEnabled !== "function") return true;
  return ctx.isCodexPermissionInterceptEnabled();
}

function normalizeString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizePositiveInteger(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function buildCodexPermissionSessionOptions(data) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const rawAgentPid = data.agent_pid ?? data.claude_pid ?? data.cursor_pid;
  const agentPid = normalizePositiveInteger(rawAgentPid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = {
    agentId: "codex",
    hookSource: CODEX_OFFICIAL_HOOK_SOURCE,
  };

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const platform = normalizeString(data.platform);
  const model = normalizeString(data.model);
  const codexOriginator = normalizeString(data.codex_originator);
  const codexSource = normalizeString(data.codex_source);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (platform) options.platform = platform;
  if (model) options.model = model;
  if (codexOriginator) options.codexOriginator = codexOriginator;
  if (codexSource) options.codexSource = codexSource;
  return options;
}

function sendCodexPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function addPendingPermission(ctx, permEntry) {
  if (typeof ctx.addPendingPermission === "function") return ctx.addPendingPermission(permEntry);
  ctx.pendingPermissions.push(permEntry);
  return permEntry;
}

function removePendingPermission(ctx, permEntry, reason) {
  if (typeof ctx.removePendingPermission === "function") return ctx.removePendingPermission(permEntry, reason);
  const idx = ctx.pendingPermissions.indexOf(permEntry);
  if (idx === -1) return false;
  ctx.pendingPermissions.splice(idx, 1);
  return true;
}

function handleOpencodePermission(data, res, ctx, recordRequestHookEvent) {
  res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end("ok");

  if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("opencode")) {
    recordRequestHookEvent.droppedByDisabled();
    ctx.permLog("opencode disabled → silent drop, TUI fallback");
    return;
  }

  const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const sessionId = typeof data.session_id === "string" ? data.session_id : "default";
  const requestId = typeof data.request_id === "string" ? data.request_id : null;
  const bridgeUrl = typeof data.bridge_url === "string" ? data.bridge_url : "";
  const bridgeToken = typeof data.bridge_token === "string" ? data.bridge_token : "";
  const alwaysCandidates = Array.isArray(data.always) ? data.always : [];
  const patterns = Array.isArray(data.patterns) ? data.patterns : [];

  ctx.permLog(`opencode perm: tool=${toolName} session=${sessionId} req=${requestId} bridge=${bridgeUrl} always=${alwaysCandidates.length}`);

  if (!requestId || !bridgeUrl || !bridgeToken) {
    const missing = !requestId ? "request_id" : (!bridgeUrl ? "bridge_url" : "bridge_token");
    recordRequestHookEvent.accepted();
    ctx.permLog(`SKIPPED opencode perm: missing ${missing}`);
    return;
  }

  if (ctx.doNotDisturb) {
    recordRequestHookEvent.droppedByDnd();
    ctx.permLog(`opencode DND → silent drop, TUI fallback — request=${requestId}`);
    return;
  }

  const opencodeSubGateBypass = shouldBypassOpencodeBubble(ctx);
  if (!arePermissionBubblesEnabled(ctx) || opencodeSubGateBypass) {
    recordRequestHookEvent.accepted();
    ctx.permLog(`opencode bubble hidden: tool=${toolName} — TUI fallback (permissionBubblesEnabled=${arePermissionBubblesEnabled(ctx)} subGateBypass=${opencodeSubGateBypass})`);
    return;
  }

  const permEntry = {
    res: null,
    abortHandler: null,
    suggestions: [],
    sessionId,
    bubble: null,
    hideTimer: null,
    toolName,
    toolInput,
    resolvedSuggestion: null,
    createdAt: Date.now(),
    agentId: "opencode",
    isOpencode: true,
    opencodeRequestId: requestId,
    opencodeBridgeUrl: bridgeUrl,
    opencodeBridgeToken: bridgeToken,
    opencodeAlwaysCandidates: alwaysCandidates,
    opencodePatterns: patterns,
  };
  addPendingPermission(ctx, permEntry);
  ctx.updateSession(sessionId, "notification", "PermissionRequest", { agentId: "opencode" });
  ctx.permLog(`opencode showing bubble: tool=${toolName} session=${sessionId}`);
  recordRequestHookEvent.accepted();
  try {
    ctx.showPermissionBubble(permEntry);
  } catch (bubbleErr) {
    ctx.permLog(`opencode bubble failed: ${bubbleErr && bubbleErr.message} — reject via bridge`);
    removePendingPermission(ctx, permEntry, "opencode-bubble-failed");
    ctx.replyOpencodePermission({ bridgeUrl, bridgeToken, requestId, reply: "reject", toolName });
  }
}

function handleCodexPermission(data, res, ctx, recordRequestHookEvent) {
  const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const description = typeof data.tool_input_description === "string" && data.tool_input_description
    ? data.tool_input_description
    : (typeof rawInput.description === "string" ? rawInput.description : "");
  const toolInput = normalizeCodexPermissionToolInput(rawInput, description);
  const sessionId = typeof data.session_id === "string" && data.session_id ? data.session_id : "codex:default";
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint = typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
    ? data.tool_input_fingerprint
    : buildToolInputFingerprint(rawInput);
  const codexSessionOptions = buildCodexPermissionSessionOptions(data);

  if (ctx.doNotDisturb) {
    recordRequestHookEvent.droppedByDnd();
    ctx.permLog(`codex DND -> no decision, native prompt fallback (tool=${toolName})`);
    sendCodexPermissionNoDecision(res);
    return;
  }

  if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("codex")) {
    recordRequestHookEvent.droppedByDisabled();
    ctx.permLog(`codex disabled -> no decision, native prompt fallback (tool=${toolName})`);
    sendCodexPermissionNoDecision(res);
    return;
  }

  if (!shouldInterceptCodexPermission(ctx)) {
    ctx.updateSession(sessionId, "notification", "PermissionRequest", codexSessionOptions);
    ctx.permLog(`codex native permission mode -> no decision, native prompt fallback (tool=${toolName})`);
    recordRequestHookEvent.accepted();
    sendCodexPermissionNoDecision(res);
    return;
  }

  if (shouldBypassCodexBubble(ctx)) {
    recordRequestHookEvent.accepted();
    const reason = !arePermissionBubblesEnabled(ctx) ? "permission bubbles disabled" : "codex bubbles disabled";
    ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
    sendCodexPermissionNoDecision(res);
    return;
  }

  const permEntry = {
    res,
    abortHandler: null,
    suggestions: [],
    sessionId,
    bubble: null,
    hideTimer: null,
    toolName,
    toolInput,
    toolUseId,
    toolInputFingerprint,
    resolvedSuggestion: null,
    createdAt: Date.now(),
    agentId: "codex",
    isCodex: true,
    sourcePid: codexSessionOptions.sourcePid || null,
    cwd: codexSessionOptions.cwd || "",
    agentPid: codexSessionOptions.agentPid || null,
    pidChain: codexSessionOptions.pidChain || null,
    host: codexSessionOptions.host || null,
    platform: codexSessionOptions.platform || null,
    model: codexSessionOptions.model || null,
    codexOriginator: codexSessionOptions.codexOriginator || null,
    codexSource: codexSessionOptions.codexSource || null,
  };
  const abortHandler = () => {
    if (res.writableFinished) return;
    ctx.permLog("abortHandler fired (codex)");
    ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected");
  };
  permEntry.abortHandler = abortHandler;
  res.on("close", abortHandler);

  addPendingPermission(ctx, permEntry);
  ctx.updateSession(sessionId, "notification", "PermissionRequest", codexSessionOptions);

  ctx.permLog(`codex showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`);
  recordRequestHookEvent.accepted();
  try {
    ctx.showPermissionBubble(permEntry);
  } catch (bubbleErr) {
    ctx.permLog(`codex bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
    removePendingPermission(ctx, permEntry, "codex-bubble-failed");
    if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
    sendCodexPermissionNoDecision(res);
  }
}

function handleClaudeLikePermission(data, res, ctx, recordRequestHookEvent) {
  if (ctx.doNotDisturb) {
    recordRequestHookEvent.droppedByDnd();
    ctx.permLog("CC DND → destroy connection, CC chat fallback");
    res.destroy();
    return;
  }

  const ccAgentId = typeof data.agent_id === "string" && data.agent_id ? data.agent_id : "claude-code";
  if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(ccAgentId)) {
    recordRequestHookEvent.droppedByDisabled();
    ctx.permLog(`${ccAgentId} disabled → destroy connection, chat fallback`);
    res.destroy();
    return;
  }

  const toolName = typeof data.tool_name === "string" ? data.tool_name : "Unknown";
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint = buildToolInputFingerprint(rawInput);
  const sessionId = data.session_id || "default";
  const rawSuggestions = Array.isArray(data.permission_suggestions) ? data.permission_suggestions : [];
  const suggestions = normalizePermissionSuggestions(rawSuggestions);

  const existingSession = ctx.sessions.get(sessionId);
  if (existingSession && existingSession.headless) {
    recordRequestHookEvent.accepted();
    ctx.permLog(`SKIPPED: headless session=${sessionId}`);
    ctx.sendPermissionResponse(res, "deny", "Non-interactive session; auto-denied");
    return;
  }

  if (ctx.PASSTHROUGH_TOOLS.has(toolName)) {
    recordRequestHookEvent.accepted();
    ctx.permLog(`PASSTHROUGH: tool=${toolName} session=${sessionId}`);
    ctx.sendPermissionResponse(res, "allow");
    return;
  }

  if (shouldBypassCCBubble(ctx, toolName, ccAgentId)) {
    recordRequestHookEvent.accepted();
    ctx.permLog(`${ccAgentId} bubbles disabled → destroy connection, chat fallback (tool=${toolName})`);
    res.destroy();
    return;
  }

  if (toolName === "AskUserQuestion") {
    ctx.permLog(`ELICITATION: tool=${toolName} session=${sessionId}`);
    ctx.updateSession(sessionId, "notification", "Elicitation", { agentId: ccAgentId });
    const permEntry = {
      res, abortHandler: null, suggestions: [], sessionId, bubble: null, hideTimer: null,
      toolName, toolInput: normalizeElicitationToolInput(toolInput), toolUseId, toolInputFingerprint,
      resolvedSuggestion: null, createdAt: Date.now(), isElicitation: true, agentId: ccAgentId,
    };
    const abortHandler = () => {
      if (res.writableFinished) return;
      ctx.permLog("abortHandler fired (elicitation)");
      ctx.resolvePermissionEntry(permEntry, "deny", "Client disconnected");
    };
    permEntry.abortHandler = abortHandler;
    res.on("close", abortHandler);
    addPendingPermission(ctx, permEntry);
    recordRequestHookEvent.accepted();
    try {
      ctx.showPermissionBubble(permEntry);
    } catch (bubbleErr) {
      ctx.permLog(`elicitation bubble failed: ${bubbleErr && bubbleErr.message} -> drop connection, chat fallback`);
      removePendingPermission(ctx, permEntry, "elicitation-bubble-failed");
      if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
      try { res.destroy(); } catch {}
    }
    return;
  }

  const permEntry = {
    res, abortHandler: null, suggestions, sessionId, bubble: null, hideTimer: null,
    toolName, toolInput, toolUseId, toolInputFingerprint,
    resolvedSuggestion: null, createdAt: Date.now(), agentId: ccAgentId,
  };
  const abortHandler = () => {
    if (res.writableFinished) return;
    ctx.permLog("abortHandler fired");
    ctx.resolvePermissionEntry(permEntry, "deny", "Client disconnected");
  };
  permEntry.abortHandler = abortHandler;
  res.on("close", abortHandler);

  addPendingPermission(ctx, permEntry);
  ctx.updateSession(sessionId, "notification", "PermissionRequest", { agentId: ccAgentId });

  ctx.permLog(`showing bubble: tool=${toolName} session=${sessionId} suggestions=${suggestions.length} stack=${ctx.pendingPermissions.length}`);
  recordRequestHookEvent.accepted();
  try {
    ctx.showPermissionBubble(permEntry);
  } catch (bubbleErr) {
    ctx.permLog(`bubble failed: ${bubbleErr && bubbleErr.message} -> drop connection, chat fallback`);
    removePendingPermission(ctx, permEntry, "bubble-failed");
    if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
    if (permEntry.bubble && !permEntry.bubble.isDestroyed()) {
      try { permEntry.bubble.destroy(); } catch {}
    }
    permEntry.bubble = null;
    try { res.destroy(); } catch {}
  }
}

function handlePermissionPost(req, res, options) {
  const { ctx, createRequestHookRecorder } = options;
  ctx.permLog(`/permission hit | DND=${ctx.doNotDisturb} pending=${ctx.pendingPermissions.length}`);
  let body = "";
  let bodySize = 0;
  let tooLarge = false;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    bodySize += chunk.length;
    if (bodySize > MAX_PERMISSION_BODY_BYTES) { tooLarge = true; return; }
    body += chunk;
  });
  req.on("end", () => {
    if (tooLarge) {
      ctx.permLog("SKIPPED: permission payload too large");
      ctx.sendPermissionResponse(res, "deny", "Permission request too large for Clawd bubble; answer in terminal");
      return;
    }

    let data;
    try {
      data = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end("bad json");
      return;
    }
    const recordRequestHookEvent = createRequestHookRecorder(data, "permission");

    try {
      if (data.agent_id === "opencode") {
        handleOpencodePermission(data, res, ctx, recordRequestHookEvent);
        return;
      }
      if (data.agent_id === "codex") {
        handleCodexPermission(data, res, ctx, recordRequestHookEvent);
        return;
      }
      handleClaudeLikePermission(data, res, ctx, recordRequestHookEvent);
    } catch (err) {
      ctx.permLog(`/permission handler error: ${err && err.message}`);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("internal error");
      }
    }
  });
}

module.exports = {
  MAX_PERMISSION_BODY_BYTES,
  shouldBypassCCBubble,
  shouldBypassCodexBubble,
  shouldBypassOpencodeBubble,
  arePermissionBubblesEnabled,
  shouldInterceptCodexPermission,
  buildCodexPermissionSessionOptions,
  sendCodexPermissionNoDecision,
  handlePermissionPost,
};
