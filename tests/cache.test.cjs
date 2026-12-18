const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8")
  .replace(/start\(\);\s*$/, "");

function dashboard(updatedAt, fetch) {
  const values = new Map([
    ["pr-focus-active-login", "me"],
    ["pr-focus-token:me", "token"],
    ["pr-focus-cache-v1:me", JSON.stringify({
      updatedAt,
      warnings: [],
      pullRequests: [{
        key: "org/repo#1",
        actions: ["Reply", "Updated"],
        authored: false,
        updatedAt: "2026-01-02T00:00:00Z",
        repository: "org/repo",
        number: 1,
        title: "Test PR",
        url: "https://github.com/org/repo/pull/1",
      }],
    })],
    ["pr-focus-seen:me", JSON.stringify({ "org/repo#1": "2026-01-02T00:00:00Z" })],
  ]);
  const elements = new Map();
  const makeElement = () => ({
    value: "",
    textContent: "",
    hidden: false,
    addEventListener() {},
    append() {},
    replaceChildren() {},
  });
  let timer;
  const sandbox = {
    URLSearchParams,
    console,
    fetch,
    document: {
      visibilityState: "visible",
      hasFocus() { return true; },
      addEventListener() {},
      createElement: makeElement,
      querySelector(selector) {
        if (!elements.has(selector)) {
          elements.set(selector, makeElement());
        }
        return elements.get(selector);
      },
    },
    window: {
      addEventListener() {},
      clearTimeout() {},
      setTimeout(callback, delay) {
        timer = { callback, delay };
        return 1;
      },
    },
    localStorage: {
      getItem(key) { return values.get(key) ?? null; },
      setItem(key, value) { values.set(key, String(value)); },
      removeItem(key) { values.delete(key); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${source}
globalThis.testDashboard = { start, disconnect, renderPullRequests, getPullRequests: () => latestPullRequests };`, sandbox);
  return { app: sandbox.testDashboard, elements, values, getTimer: () => timer };
}

test("reopening restores cached results without requesting GitHub", async () => {
  let requests = 0;
  const { app, elements, values, getTimer } = dashboard(Date.now(), () => { requests++; });
  await app.start();
  assert.equal(requests, 0);
  assert.equal(elements.get("#count").textContent, "0");
  assert.equal(elements.get("#last-updated").hidden, false);
  assert.deepEqual(Array.from(app.getPullRequests()[0].actions), ["Reply"]);
  assert.ok(getTimer().delay > 19 * 60 * 1000);
  app.disconnect();
  assert.equal(values.has("pr-focus-cache-v1:me"), false);
});

test("stale results remain visible and failures retry after a delay", async () => {
  let requests = 0;
  const { app, elements, getTimer } = dashboard(Date.now() - 21 * 60 * 1000, () => {
    requests++;
    throw new Error("offline");
  });
  await app.start();
  assert.equal(elements.get("#count").textContent, "0");
  assert.equal(getTimer().delay, 0);
  await getTimer().callback();
  assert.equal(requests, 1);
  assert.equal(elements.get("#count").textContent, "0");
  assert.equal(elements.get("#status-heading").textContent, "GitHub unavailable");
  assert.ok(getTimer().delay > 19 * 60 * 1000);
});

test("the assigned parent section is hidden only when it has no PRs", async () => {
  const { app, elements } = dashboard(Date.now());
  await app.start();
  const pullRequests = app.getPullRequests();
  assert.equal(elements.get("#assigned-section").hidden, false);
  app.renderPullRequests(pullRequests.map((pullRequest) => ({ ...pullRequest, authored: true })));
  assert.equal(elements.get("#assigned-section").hidden, true);
  app.renderPullRequests(pullRequests);
  assert.equal(elements.get("#assigned-section").hidden, false);
});

test("cached Updated badges use external activity rather than the PR timestamp", async () => {
  for (const [activityAt, expectedCount] of [
    ["2026-01-01T00:00:00Z", "0"],
    ["2026-01-03T00:00:00Z", "1"],
  ]) {
    const { app, elements, values } = dashboard(Date.now());
    const key = "pr-focus-cache-v1:me";
    const cached = JSON.parse(values.get(key));
    cached.pullRequests[0].updatedAt = "2026-01-04T00:00:00Z";
    cached.pullRequests[0].updateActivityAt = Date.parse(activityAt);
    values.set(key, JSON.stringify(cached));
    await app.start();
    assert.equal(elements.get("#count").textContent, expectedCount);
  }
});
