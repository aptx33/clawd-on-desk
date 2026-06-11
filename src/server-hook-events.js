"use strict";

const HOOK_EVENT_RING_SIZE_PER_AGENT = 50;

function normalizeHookEventAgent(data) {
  return data && typeof data.agent_id === "string" && data.agent_id ? data.agent_id : "unknown";
}

function normalizeHookEventName(data) {
  return (data && (data.event || data.hook_event_name)) || "";
}

function recordHookEventInBuffer(buffer, data, route, outcome, options = {}) {
  if (!buffer || typeof buffer.get !== "function") return null;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const agentId = normalizeHookEventAgent(data);
  const list = buffer.get(agentId) || [];
  const entry = {
    at: now(),
    agentId,
    route,
    outcome,
    event: normalizeHookEventName(data),
    sessionId: data && data.session_id,
    toolName: data && data.tool_name,
    hookSource: data && data.hook_source,
  };
  list.push(entry);
  while (list.length > HOOK_EVENT_RING_SIZE_PER_AGENT) list.shift();
  buffer.set(agentId, list);
  return entry;
}

function createSingleRequestHookEventRecorder(recordHookEvent, data, defaultRoute) {
  let finished = false;
  function record(outcome, route = defaultRoute) {
    if (finished) return null;
    finished = true;
    return recordHookEvent(data, route, outcome);
  }
  return {
    accepted: () => record("accepted"),
    acceptedUnlessDnd: (dnd) => record(dnd ? "dropped:dnd" : "accepted"),
    droppedByDnd: () => record("dropped:dnd"),
    droppedByDisabled: () => record("dropped:disabled"),
  };
}

function getRecentHookEventsFromBuffer(buffer, options = {}) {
  if (!buffer || typeof buffer.values !== "function") return [];
  const agentId = typeof options.agentId === "string" && options.agentId ? options.agentId : null;
  const source = agentId ? [buffer.get(agentId) || []] : [...buffer.values()];
  return source.flat().sort((a, b) => b.at - a.at);
}

module.exports = {
  HOOK_EVENT_RING_SIZE_PER_AGENT,
  createSingleRequestHookEventRecorder,
  recordHookEventInBuffer,
  getRecentHookEventsFromBuffer,
};
