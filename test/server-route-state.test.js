const { describe, it } = require("node:test");
const assert = require("node:assert");

const { MAX_STATE_BODY_BYTES } = require("../src/server-route-state");

describe("server-route-state", () => {
  it("accepts larger official hook payloads than the old 4KB limit", () => {
    assert.ok(MAX_STATE_BODY_BYTES >= 64 * 1024);
  });
});
