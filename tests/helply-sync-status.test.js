const test = require("node:test");
const assert = require("node:assert/strict");
const { verdict } = require("../scripts/helply-sync-status");

const base = (h = {}, pages = 0, withText = 0) => ({ helply: { enabled: true, hasKey: true, ...h }, pages: { count: pages }, owner: { withText } });

test("helply-sync-status verdicts", () => {
  assert.equal(verdict(base({ enabled: false })), "Helply off");
  assert.match(verdict(base({ hasKey: false })), /no key/);
  assert.equal(verdict(base({ syncStatus: "idle" }, 0, 0)), "no page text yet: reindex needed");
  assert.equal(verdict(base({ syncStatus: "idle" }, 5, 0)), "ready to sync");
  assert.equal(verdict(base({ syncStatus: "idle" }, 0, 2)), "ready to sync");
  assert.equal(verdict(base({ syncStatus: "failed", syncError: "boom" }, 5)), "sync failed: boom");
  assert.equal(verdict(base({ syncStatus: "synced", syncedAt: new Date("2027-01-02T10:00:00Z"), syncedItems: 7 }, 5)), "synced 7 items at 2027-01-02T10:00:00.000Z");
});
