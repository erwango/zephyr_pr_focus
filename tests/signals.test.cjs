const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const elements = new Map();
const document = {
  querySelector(selector) {
    if (!elements.has(selector)) {
      elements.set(selector, { addEventListener() {} });
    }
    return elements.get(selector);
  },
  addEventListener() {},
};
const sandbox = {
  document,
  window: { addEventListener() {} },
  localStorage: { getItem() { return null; } },
};
vm.createContext(sandbox);
const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
vm.runInContext(
  `${source}
globalThis.signals = getSignals;
globalThis.searchSpecs = buildSearchSpecs;
globalThis.groupAssigned = groupAssignedPullRequests;
globalThis.countDashboardActions = countDashboardActions;
globalThis.getCheckRunState = getCheckRunState;
globalThis.getPullRequestDetails = getPullRequestDetails;`,
  sandbox,
);

function pr(overrides = {}) {
  return {
    author: { login: "author" },
    assignees: { nodes: [{ login: "me" }] },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { nodes: [] },
    commits: { nodes: [{ commit: { oid: "head", committedDate: "2026-01-01T00:00:00Z" } }] },
    repository: { nameWithOwner: "org/repo" },
    number: 1,
    title: "Test",
    url: "https://github.com/org/repo/pull/1",
    updatedAt: "2026-01-06T00:00:00Z",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    ...overrides,
  };
}

function review(state, oid = "head", submittedAt = "2026-01-04T00:00:00Z", login = "me") {
  return { author: { login }, state, submittedAt, commit: { oid } };
}

function comment(login, body, date = "2026-01-03T00:00:00Z", replyTo = null) {
  return { author: { login }, body, createdAt: date, replyTo: replyTo && { author: { login: replyTo } } };
}

function thread(...comments) {
  return { isResolved: false, comments: { totalCount: comments.length, nodes: comments } };
}

function actions(pullRequest, seen = {}) {
  return Array.from(sandbox.signals(pullRequest, "me", seen).actions);
}

test("an approval on the current head is not actionable despite open answered threads", () => {
  const pullRequest = pr({
    reviews: { nodes: [review("APPROVED")] },
    reviewThreads: { totalCount: 1, nodes: [thread(comment("reviewer", "Please fix"), comment("author", "Fixed"))] },
    comments: { nodes: [comment("author", "@me can you review?", "2026-01-03T00:00:00Z")] },
  });
  assert.deepEqual(actions(pullRequest, { "org/repo#1": "2026-01-01T00:00:00Z" }), []);
});

test("review is offered only when the author has answered open threads", () => {
  const ready = pr({
    reviewThreads: { totalCount: 1, nodes: [thread(comment("bot", "Please fix"), comment("author", "Done"))] },
  });
  assert.deepEqual(actions(ready), ["Initial review"]);
  ready.reviewThreads.nodes[0] = thread(comment("bot", "Please fix"));
  assert.deepEqual(actions(ready), []);
  ready.reviewThreads.nodes[0] = thread(comment("bot", "Please fix"), comment("author", "Done"));
  ready.isDraft = true;
  assert.deepEqual(actions(ready), []);
  ready.isDraft = false;
  ready.reviewThreads.totalCount = 2;
  assert.deepEqual(actions(ready), []);
});

test("review waits for the author to answer the latest general comment", () => {
  const pullRequest = pr({ comments: { nodes: [comment("reviewer", "Please update"), comment("bot", "Needs changes")] } });
  assert.deepEqual(actions(pullRequest), []);
  pullRequest.comments.nodes.push(comment("author", "Done", "2026-01-05T00:00:00Z"));
  assert.deepEqual(actions(pullRequest), ["Initial review"]);
});

test("review discovery is limited to assignments and authored PRs", () => {
  const searches = Array.from(sandbox.searchSpecs("me"), (spec) => spec.search);
  assert.deepEqual(searches, [
    "org:zephyrproject-rtos is:open is:pr assignee:me",
    "org:zephyrproject-rtos is:open is:pr author:me",
  ]);
  assert.equal(sandbox.signals(pr({ assignees: { nodes: [] } }), "me", {}).relevant, false);
});

test("assigned PRs are grouped once in priority order, retaining other actions", () => {
  const pullRequests = [
    { key: "initial", actions: ["Initial review", "Updated"] },
    { key: "multiple", actions: ["Re-review", "Reply", "Updated"] },
    { key: "approval", actions: ["Approval", "Initial review"] },
    { key: "review", actions: ["Re-review"] },
  ];
  const buckets = sandbox.groupAssigned(pullRequests);
  assert.deepEqual(Array.from(buckets, (bucket) => bucket.label),
    ["Reply", "Approval", "Awaiting approval", "Re-review", "Initial review"]);
  assert.deepEqual(Array.from(buckets, (bucket) => Array.from(bucket.pullRequests, (item) => item.key)),
    [["multiple"], ["approval"], [], ["review"], ["initial"]]);
  assert.deepEqual(pullRequests[1].actions, ["Re-review", "Reply", "Updated"]);
  assert.throws(() => sandbox.groupAssigned([{ key: "unknown", actions: ["Updated"] }]),
    /No assigned action bucket for unknown/);
});

test("dashboard total counts only updated actionable assigned and authored cards", () => {
  const pullRequests = [
    { authored: false, actions: ["Initial review"] },
    { authored: false, actions: ["Initial review", "Updated"] },
    { authored: false, actions: ["Reply", "Updated"] },
    { authored: false, actions: ["Reply"] },
    { authored: false, actions: ["Re-review"] },
    { authored: false, actions: ["Awaiting approval", "Updated"] },
    { authored: true, actions: ["Merge conflict", "Updated"] },
    { authored: true, actions: ["CI failed"] },
    { authored: true, actions: ["Updated"] },
    { authored: true, actions: [] },
  ];
  assert.equal(sandbox.countDashboardActions(pullRequests), 3);
  pullRequests[2].actions = ["Reply"];
  assert.equal(sandbox.countDashboardActions(pullRequests), 2);
});

test("a fresh question in my thread is actionable even when the PR is not review-ready", () => {
  const pullRequest = pr({
    reviews: { nodes: [review("APPROVED")] },
    reviewThreads: {
      totalCount: 1,
      nodes: [thread(comment("me", "Please fix"), comment("author", "Can you clarify?", "2026-01-05T00:00:00Z", "me"))],
    },
  });
  assert.deepEqual(actions(pullRequest), ["Reply"]);
  pullRequest.reviewThreads.nodes[0].comments.nodes.push(comment("me", "Sure", "2026-01-06T00:00:00Z"));
  assert.deepEqual(actions(pullRequest), []);
});

test("an update is a badge, not an action by itself", () => {
  const seen = { "org/repo#1": "2026-01-01T00:00:00Z" };
  assert.deepEqual(actions(pr({ reviews: { nodes: [review("APPROVED")] } }), { ...seen }), []);
  assert.deepEqual(actions(pr({
    comments: { nodes: [comment("author", "Ready")] },
  }), { ...seen }), ["Initial review", "Updated"]);
});

test("own conversation, thread comments and reviews do not create Updated", () => {
  const pullRequest = pr({
    author: { login: "me" },
    mergeable: "CONFLICTING",
    comments: { nodes: [comment("ME", "My reply", "2026-01-05T00:00:00Z")] },
    reviews: { nodes: [review("COMMENTED", "head", "2026-01-05T00:00:00Z", "me")] },
    reviewThreads: { totalCount: 1, nodes: [thread(comment("me", "Fixed", "2026-01-05T00:00:00Z"))] },
  });
  const seen = { "org/repo#1": "2026-01-02T00:00:00Z" };
  assert.deepEqual(actions(pullRequest, { ...seen }), ["Merge conflict"]);
  pullRequest.comments.nodes.unshift(comment("reviewer", "Thanks", "2026-01-04T00:00:00Z"));
  assert.deepEqual(actions(pullRequest, { ...seen }), ["Merge conflict", "Updated"]);
});

test("external thread comments, reviews and new commits still create Updated", () => {
  const seen = { "org/repo#1": "2026-01-02T00:00:00Z" };
  for (const overrides of [
    { reviewThreads: { totalCount: 1, nodes: [thread(comment("reviewer", "Thanks"))] } },
    { reviews: { nodes: [review("APPROVED", "head", "2026-01-04T00:00:00Z", "reviewer")] } },
    { commits: { nodes: [{ commit: { oid: "new", committedDate: "2026-01-04T00:00:00Z" } }] } },
  ]) {
    assert.ok(actions(pr({ author: { login: "me" }, mergeable: "CONFLICTING", ...overrides }),
      { ...seen }).includes("Updated"));
  }
});
test("re-review and approval reflect the latest user decision", () => {
  assert.deepEqual(actions(pr({ reviews: { nodes: [review("COMMENTED", "old")] } })), ["Re-review"]);
  assert.deepEqual(actions(pr({ reviews: { nodes: [review("COMMENTED")] } })), ["Approval"]);
  assert.deepEqual(actions(pr({ reviews: { nodes: [review("APPROVED", "head", "2026-01-03T00:00:00Z"), review("COMMENTED")] } })), []);
  assert.deepEqual(actions(pr({ reviews: { nodes: [review("CHANGES_REQUESTED"), review("COMMENTED", "head", "2026-01-05T00:00:00Z")] } })), []);
});

test("authored PRs keep actionable reviewer comments and individual change requests", () => {
  const pullRequest = pr({
    author: { login: "me" },
    reviews: { nodes: [review("CHANGES_REQUESTED", "head", "2026-01-03T00:00:00Z", "reviewer"), review("APPROVED", "head", "2026-01-04T00:00:00Z", "other")] },
    reviewThreads: { totalCount: 1, nodes: [thread(comment("reviewer", "Please fix"))] },
  });
  assert.deepEqual(actions(pullRequest), ["Changes requested", "Reply"]);
  pullRequest.reviewThreads.nodes[0].comments.nodes.push(comment("me", "Fixed"));
  pullRequest.reviews.nodes.push(review("APPROVED", "head", "2026-01-05T00:00:00Z", "reviewer"));
  assert.deepEqual(actions(pullRequest), []);
});

test("a later author comment acknowledges older review threads but not new feedback", () => {
  const pullRequest = pr({
    author: { login: "me" },
    reviewThreads: {
      totalCount: 2,
      nodes: [
        thread(comment("reviewer", "Please fix", "2026-01-03T00:00:00Z")),
        thread(comment("bot", "@me can you check?", "2026-01-03T00:00:00Z")),
      ],
    },
    comments: { nodes: [comment("me", "Addressed the comments", "2026-01-04T00:00:00Z")] },
  });
  assert.deepEqual(actions(pullRequest), []);
  pullRequest.reviewThreads.nodes[0].comments.nodes.push(
    comment("reviewer", "Please check again", "2026-01-05T00:00:00Z"),
  );
  assert.deepEqual(actions(pullRequest), ["Reply"]);
  pullRequest.reviewThreads.nodes[0].comments.nodes.push(
    comment("me", "Done", "2026-01-06T00:00:00Z"),
  );
  assert.deepEqual(actions(pullRequest), []);
});

test("authored merge information is separate from actionable status", () => {
  const pullRequest = pr({
    author: { login: "me" },
    baseRefName: "main",
    mergeable: "MERGEABLE",
    milestone: { title: "v1" },
    reviews: { totalCount: 2, nodes: [review("APPROVED", "head", "2026-01-03T00:00:00Z", "reviewer"), review("COMMENTED", "head", "2026-01-04T00:00:00Z", "reviewer")] },
  });
  const result = sandbox.signals(pullRequest, "me", {});
  assert.deepEqual(Array.from(result.actions), []);
  assert.deepEqual(Array.from(result.mergeInfo.approvers), ["reviewer"]);
  assert.equal(result.mergeInfo.branch, "main");
  assert.equal(result.mergeInfo.milestone, "v1");
  pullRequest.mergeable = "CONFLICTING";
  assert.deepEqual(actions(pullRequest), ["Merge conflict"]);
});

test("failed check runs flag authored PRs even when a commit status is pending", () => {
  const pullRequest = pr({
    author: { login: "me" },
    checkRunState: "FAILURE",
    commits: { nodes: [{ commit: { oid: "head", committedDate: "2026-01-01T00:00:00Z", status: { state: "PENDING" } } }] },
  });
  assert.deepEqual(actions(pullRequest), ["CI failed"]);
  pullRequest.checkRunState = "SUCCESS";
  assert.deepEqual(actions(pullRequest), []);
  pullRequest.checkRunState = "UNKNOWN";
  pullRequest.commits.nodes[0].commit.status.state = "SUCCESS";
  assert.equal(sandbox.signals(pullRequest, "me", {}).mergeInfo.ciState, "UNKNOWN");
});

test("check-run pagination finds failures beyond the first page", async () => {
  const urls = [];
  sandbox.fetch = async (url) => {
    urls.push(url);
    const runs = urls.length === 1
      ? Array.from({ length: 100 }, () => ({ status: "completed", conclusion: "success" }))
      : [{ status: "completed", conclusion: "failure" }];
    return { ok: true, json: async () => ({ check_runs: runs }) };
  };
  assert.equal(await sandbox.getCheckRunState(pr(), "token"), "FAILURE");
  assert.equal(urls.length, 2);
  assert.match(urls[1], /page=2$/);
  sandbox.fetch = async () => ({
    ok: true,
    json: async () => ({ check_runs: [{ status: "completed", conclusion: "cancelled" }] }),
  });
  assert.equal(await sandbox.getCheckRunState(pr(), "token"), "UNKNOWN");
});

test("inaccessible checks remain unknown and produce a warning", async () => {
  const pullRequest = pr({ author: { login: "me" } });
  sandbox.fetch = async (url) => url.endsWith("/graphql")
    ? { ok: true, json: async () => ({ data: { node: pullRequest } }) }
    : { ok: false, status: 403, headers: { get: () => null }, json: async () => ({ message: "Resource not accessible by personal access token" }) };
  const result = await sandbox.getPullRequestDetails([{ id: "1" }], "token", "me");
  assert.equal(result.details[0].checkRunState, "UNKNOWN");
  assert.match(result.warnings[0], /org\/repo#1: GitHub returned HTTP 403/);
  assert.equal(sandbox.signals(result.details[0], "me", {}).mergeInfo.ciState, "UNKNOWN");
});

test("public checks retry without a token after a permission rejection", async () => {
  const authorizations = [];
  sandbox.fetch = async (url, options) => {
    authorizations.push(options.headers.Authorization);
    return authorizations.length === 1
      ? { ok: false, status: 403, headers: { get: () => null } }
      : { ok: true, json: async () => ({
        check_runs: [{ status: "completed", conclusion: "failure" }],
      }) };
  };
  const pullRequest = pr({ repository: { nameWithOwner: "org/repo", isPrivate: false } });
  assert.equal(await sandbox.getCheckRunState(pullRequest, "token"), "FAILURE");
  assert.deepEqual(authorizations, ["Bearer token", undefined]);
});

test("private repositories and rate-limited requests do not retry anonymously", async () => {
  for (const [isPrivate, remaining] of [[true, "10"], [false, "0"]]) {
    let requests = 0;
    sandbox.fetch = async () => {
      requests++;
      return {
        ok: false, status: 403, headers: { get: () => remaining },
        json: async () => ({ message: "Access denied" }),
      };
    };
    const pullRequest = pr({ repository: { nameWithOwner: "org/repo", isPrivate } });
    await assert.rejects(sandbox.getCheckRunState(pullRequest, "token"), /HTTP 403: Access denied/);
    assert.equal(requests, 1);
  }
});

test("current-head approval supersedes that reviewer's older threads for assigned approval", () => {
  const pullRequest = pr({
    reviews: { totalCount: 1, nodes: [review("APPROVED", "head", "2026-01-05T00:00:00Z", "reviewer")] },
    reviewThreads: { totalCount: 1, nodes: [thread(comment("reviewer", "Please fix"))] },
    comments: { nodes: [comment("github-actions", "<!-- zephyr-reviewer -->\n**Findings:** 0", "2026-01-02T00:00:00Z")] },
  });
  assert.deepEqual(actions(pullRequest), ["Awaiting approval"]);
  const result = sandbox.signals(pullRequest, "me", {});
  assert.equal(sandbox.countDashboardActions([result]), 0);
  pullRequest.reviewThreads.nodes[0].comments.nodes.push(
    comment("reviewer", "Another issue", "2026-01-06T00:00:00Z"),
  );
  assert.deepEqual(actions(pullRequest), []);
});

test("assigned approval does not ignore another reviewer's feedback or stale approvals", () => {
  const pullRequest = pr({
    reviews: { totalCount: 1, nodes: [review("APPROVED", "head", "2026-01-05T00:00:00Z", "reviewer")] },
    reviewThreads: { totalCount: 1, nodes: [thread(comment("other", "Please fix"))] },
  });
  assert.deepEqual(actions(pullRequest), []);
  pullRequest.reviewThreads = { totalCount: 0, nodes: [] };
  pullRequest.reviews.nodes[0].commit.oid = "old";
  assert.deepEqual(actions(pullRequest), ["Initial review"]);
  pullRequest.reviews.nodes[0].commit.oid = "head";
  pullRequest.reviews.nodes.push(review("APPROVED"));
  pullRequest.reviews.totalCount++;
  assert.deepEqual(actions(pullRequest), []);
});

test("metadata blockers are separate from CI failures and unknown failures remain CI failures", async () => {
  const pullRequest = pr({
    author: { login: "me" },
    repository: { nameWithOwner: "zephyrproject-rtos/zephyr" },
    labels: { nodes: [{ name: "DNM" }] },
  });
  let runs = [
    { name: "Prevent Merging", status: "completed", conclusion: "failure" },
    { name: "Twister", status: "completed", conclusion: "success" },
  ];
  sandbox.fetch = async () => ({ ok: true, json: async () => ({ check_runs: runs }) });
  pullRequest.checkRunState = await sandbox.getCheckRunState(pullRequest, "token");
  assert.deepEqual(actions(pullRequest), ["Merge blocked"]);
  runs.push({ name: "Twister", status: "completed", conclusion: "failure" });
  pullRequest.checkRunState = await sandbox.getCheckRunState(pullRequest, "token");
  assert.deepEqual(actions(pullRequest), ["CI failed", "Merge blocked"]);
  pullRequest.labels.nodes = [];
  runs = [{ name: "Prevent Merging", status: "completed", conclusion: "failure" }];
  pullRequest.checkRunState = await sandbox.getCheckRunState(pullRequest, "token");
  assert.deepEqual(actions(pullRequest), ["CI failed"]);
});
