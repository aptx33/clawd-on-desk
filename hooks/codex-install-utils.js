const fs = require("fs");
const path = require("path");
const os = require("os");
const { resolveNodeBin } = require("./server-config");
const {
  writeJsonAtomic,
  asarUnpackedPath,
  extractExistingNodeBin,
  formatNodeHookCommand,
} = require("./json-utils");

const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".codex");
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "hooks.json");
const DEFAULT_FEATURES_CONFIG = path.join(DEFAULT_PARENT_DIR, "config.toml");

const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "Stop",
];

function timeoutForCodexEvent(event) {
  return event === "PermissionRequest" ? 600 : 30;
}

function getCodexPaths(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const codexDir = options.codexDir || path.join(homeDir, ".codex");
  return {
    codexDir,
    hooksPath: options.hooksPath || path.join(codexDir, "hooks.json"),
    configPath: options.configPath || path.join(codexDir, "config.toml"),
  };
}

function buildCodexHookCommand(nodeBin, hookScript, platform = process.platform) {
  return formatNodeHookCommand(nodeBin, hookScript, { platform, windowsWrapper: "powershell" });
}

function quotePosixEnvValue(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function quotePowerShellEnvValue(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function withCommandEnv(command, env, platform = process.platform) {
  if (!env || typeof env !== "object") return command;
  const entries = Object.entries(env)
    .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && value !== undefined && value !== null);
  if (!entries.length) return command;
  if (platform === "win32") {
    return `${entries.map(([key, value]) => `$env:${key}=${quotePowerShellEnvValue(value)}`).join("; ")}; ${command}`;
  }
  return `${entries.map(([key, value]) => `${key}=${quotePosixEnvValue(value)}`).join(" ")} ${command}`;
}

function readJsonIfPresent(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Failed to read ${label}: ${err.message}`);
  }
}

function ensureCodexHooksFeature(configPath, options = {}) {
  const force = !!options.force;
  let text = "";
  try {
    text = fs.readFileSync(configPath, "utf-8");
  } catch (err) {
    if (err.code !== "ENOENT") return { changed: false, warning: `Failed to read config.toml: ${err.message}` };
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text ? text.split(/\r?\n/) : [];
  let featuresStart = lines.findIndex((line) => /^\s*\[features]\s*$/.test(line));
  if (featuresStart === -1) {
    const next = lines.filter((line) => line.length > 0);
    if (next.length) next.push("");
    next.push("[features]", "hooks = true");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${next.join(newline)}${newline}`, "utf-8");
    return { changed: true, warning: null };
  }

  let featuresEnd = lines.length;
  for (let i = featuresStart + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { featuresEnd = i; break; }
  }
  let hookIndex = -1;
  let legacyIndex = -1;
  for (let i = featuresStart + 1; i < featuresEnd; i++) {
    if (/^\s*hooks\s*=/.test(lines[i])) hookIndex = i;
    if (/^\s*codex_hooks\s*=/.test(lines[i])) legacyIndex = i;
  }

  let changed = false;
  let warning = null;
  if (hookIndex !== -1) {
    const falseMatch = /^\s*hooks\s*=\s*false\s*(?:#.*)?$/i.test(lines[hookIndex]);
    if (falseMatch && force) {
      lines[hookIndex] = lines[hookIndex].replace(/false/i, "true");
      changed = true;
    } else if (falseMatch) {
      warning = "config.toml already has [features].hooks = false; leaving Codex hooks disabled.";
    }
  } else if (legacyIndex !== -1) {
    const legacyFalse = /^\s*codex_hooks\s*=\s*false\s*(?:#.*)?$/i.test(lines[legacyIndex]);
    lines[legacyIndex] = legacyFalse && !force ? "hooks = false" : "hooks = true";
    warning = legacyFalse && !force ? "config.toml already has [features].hooks = false; leaving Codex hooks disabled." : null;
    changed = true;
  } else {
    lines.splice(featuresEnd, 0, "hooks = true");
    changed = true;
  }

  if (changed) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${lines.join(newline).replace(/\s*$/, "")}${newline}`, "utf-8");
  }
  return { changed, warning };
}

function buildHookEntry(command, event) {
  return {
    hooks: [{
      type: "command",
      command,
      timeout: timeoutForCodexEvent(event),
    }],
  };
}

function getCommandFromEntry(entry) {
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) return "";
  const hook = entry.hooks[0];
  return hook && typeof hook.command === "string" ? hook.command : "";
}

function registerCodexCommandHooks(options = {}) {
  const marker = options.marker;
  const scriptName = options.scriptName;
  const events = options.events || CODEX_HOOK_EVENTS;
  const { codexDir, hooksPath, configPath } = getCodexPaths(options);
  if (!options.hooksPath && !options.codexDir && !fs.existsSync(codexDir)) {
    if (!options.silent) console.log("Clawd: ~/.codex/ not found - skipping Codex hook registration");
    return { added: 0, updated: 0, skipped: 0, configChanged: false, warnings: [] };
  }

  const settings = readJsonIfPresent(hooksPath, "Codex hooks.json");
  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};

  const hookScript = asarUnpackedPath(path.resolve(__dirname, scriptName).replace(/\\/g, "/"));
  const resolvedNodeBin = options.nodeBin !== undefined ? options.nodeBin : resolveNodeBin(options);
  const nodeBin = resolvedNodeBin || extractExistingNodeBin(settings, marker, { nested: true }) || "node";
  const warnings = [];
  let command = buildCodexHookCommand(nodeBin, hookScript, options.platform || process.platform);
  if (options.remote) command = withCommandEnv(command, { CLAWD_REMOTE: "1" }, options.platform || process.platform);

  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const event of events) {
    if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
    const entries = settings.hooks[event];
    const existing = entries.find((entry) => getCommandFromEntry(entry).includes(marker));
    if (!existing) {
      entries.push(buildHookEntry(command, event));
      added++;
      continue;
    }
    const oldCommand = getCommandFromEntry(existing);
    const oldTimeout = existing.hooks && existing.hooks[0] && existing.hooks[0].timeout;
    if (oldCommand !== command || oldTimeout !== timeoutForCodexEvent(event)) {
      existing.hooks = buildHookEntry(command, event).hooks;
      updated++;
    } else {
      skipped++;
    }
  }

  const featureResult = ensureCodexHooksFeature(configPath, { force: options.forceCodexHooksFeature === true });
  if (featureResult.warning) warnings.push(featureResult.warning);
  if (added || updated) writeJsonAtomic(hooksPath, settings);
  else if (!fs.existsSync(hooksPath)) writeJsonAtomic(hooksPath, settings);

  if (!options.silent) {
    const label = options.label || "Codex hooks";
    console.log(`Clawd ${label} -> ${hooksPath}`);
    console.log(`  Added: ${added}, updated: ${updated}, skipped: ${skipped}`);
    if (featureResult.changed) console.log(`  Updated [features].hooks in ${configPath}`);
    for (const warning of warnings) console.warn(`  Warning: ${warning}`);
    if (added > 0 || updated > 0 || featureResult.changed) {
      console.log("");
      console.log("  Next step: open Codex CLI and run /hooks to review and");
      console.log("  activate the new/updated hooks (otherwise they stay inactive).");
    }
  }
  return { added, updated, skipped, configChanged: featureResult.changed, warnings };
}

function unregisterCodexCommandHooks(options = {}) {
  const marker = options.marker;
  const events = options.events || CODEX_HOOK_EVENTS;
  const { hooksPath } = getCodexPaths(options);
  const settings = readJsonIfPresent(hooksPath, "Codex hooks.json");
  if (!settings.hooks || typeof settings.hooks !== "object") return { removed: 0 };
  let removed = 0;
  for (const event of events) {
    if (!Array.isArray(settings.hooks[event])) continue;
    const before = settings.hooks[event].length;
    settings.hooks[event] = settings.hooks[event].filter((entry) => !getCommandFromEntry(entry).includes(marker));
    removed += before - settings.hooks[event].length;
  }
  if (removed) writeJsonAtomic(hooksPath, settings);
  if (!options.silent) console.log(`Codex hooks removed: ${removed}`);
  return { removed };
}

module.exports = {
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FEATURES_CONFIG,
  CODEX_HOOK_EVENTS,
  buildCodexHookCommand,
  registerCodexCommandHooks,
  unregisterCodexCommandHooks,
  ensureCodexHooksFeature,
  withCommandEnv,
  timeoutForCodexEvent,
};
