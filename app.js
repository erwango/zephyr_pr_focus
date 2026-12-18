const API_URL = "https://api.github.com/graphql";
const REFRESH_INTERVAL = 20 * 60 * 1000;
const ORGANIZATION = "zephyrproject-rtos";
const ACTIVE_LOGIN_KEY = "pr-focus-active-login";
const SEEN_PREFIX = "pr-focus-seen:";
const TOKEN_PREFIX = "pr-focus-token:";
const THRESHOLD_PREFIX = "pr-focus-threshold:";
const EXPIRY_PREFIX = "pr-focus-expiry:";
const CACHE_PREFIX = "pr-focus-cache-v1:";
const COLLAPSED_PREFIX = "pr-focus-collapsed:";
const ASSIGNED_BUCKETS = ["Reply", "Approval", "Awaiting approval", "Re-review", "Initial review"];
const ACTION_DESCRIPTIONS = {
  "Reply": "A comment or review thread may need your response.",
  "Approval": "You reviewed the current head; an approval may still be needed.",
  "Awaiting approval": "Another reviewer approved the current head; your assigned approval may still be needed.",
  "Re-review": "An assigned PR appears ready for another review after a head change.",
  "Initial review": "An assigned PR appears ready for your first review.",
  "Changes requested": "A reviewer requested changes since your PR's latest commit.",
  "Merge conflict": "Your PR conflicts with its target branch.",
  "Merge blocked": "A label prevents merging; this is separate from build, test, or compliance failures.",
  "CI failed": "A commit status or check run failed on your PR.",
  "Updated": "New comments or reviews by others, or a new commit, since first seen or last opened here.",
};

const elements = {
  dashboard: document.querySelector("#dashboard"),
  assignedSection: document.querySelector("#assigned-section"),
  assignedList: document.querySelector("#assigned-pull-requests"),
  authoredList: document.querySelector("#authored-pull-requests"),
  count: document.querySelector("#count"),
  lastUpdated: document.querySelector("#last-updated"),
  viewer: document.querySelector("#viewer"),
  status: document.querySelector("#status"),
  statusHeading: document.querySelector("#status-heading"),
  statusDetail: document.querySelector("#status-detail"),
  settings: document.querySelector("#settings"),
  tokenForm: document.querySelector("#token-form"),
  token: document.querySelector("#token"),
  threshold: document.querySelector("#threshold"),
  tokenExpiry: document.querySelector("#token-expiry"),
  tokenExpiryStatus: document.querySelector("#token-expiry-status"),
  disconnect: document.querySelector("#disconnect"),
  refresh: document.querySelector("#refresh"),
  settingsToggle: document.querySelector("#settings-toggle"),
  favicon: document.querySelector('link[rel="icon"]'),
};

let activeLogin = "";
let activeToken = "";
let latestPullRequests = [];
let lastRefreshAt = 0;
let retryAfter = 0;
let refreshTimer = 0;
let loading = false;

function showStatus(heading, detail = "") {
  elements.statusHeading.textContent = heading;
  elements.statusDetail.textContent = detail;
  elements.statusDetail.hidden = detail.length === 0;
  elements.status.hidden = false;
}

function hideStatus() {
  elements.status.hidden = true;
}

async function graphql(token, query) {
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ query }),
  });
  const payload = await response.json();

  if (!response.ok || payload.errors?.length) {
    const message = payload.errors?.map((error) => error.message).join("; ");
    throw new Error(message || `GitHub returned HTTP ${response.status}`);
  }

  return payload.data;
}

function updateTokenExpiry() {
  const expiration = elements.tokenExpiry.value;
  if (!activeLogin) {
    elements.tokenExpiryStatus.textContent = expiration ? "Date selected" : "Not set";
    return;
  }

  localStorage.setItem(`${EXPIRY_PREFIX}${activeLogin}`, expiration);
  if (!expiration) {
    elements.tokenExpiryStatus.textContent = "Not set";
    return;
  }

  const [year, month, day] = expiration.split("-").map(Number);
  const expirationDay = Date.UTC(year, month - 1, day);
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((expirationDay - today) / 86400000);

  if (days < 0) {
    elements.tokenExpiryStatus.textContent = `Expired ${Math.abs(days)}d ago`;
  } else if (days === 0) {
    elements.tokenExpiryStatus.textContent = "Expires today";
  } else {
    elements.tokenExpiryStatus.textContent = `${days}d left`;
  }
}

async function getViewer(token) {
  const data = await graphql(token, "query { viewer { login } }");
  if (!data.viewer?.login) {
    throw new Error("GitHub did not return a signed-in user.");
  }
  return data.viewer.login;
}

function buildSearchSpecs(login) {
  return [
    ["assigned", `assignee:${login}`],
    ["authored", `author:${login}`],
  ].map(([alias, qualifier]) => ({
    alias,
    search: `org:${ORGANIZATION} is:open is:pr ${qualifier}`,
    after: null,
  }));
}

function buildSearchQuery(searches) {
  const fields = searches.map(({ alias, search, after }) => {
    const cursor = after ? `, after: ${JSON.stringify(after)}` : "";
    return `${alias}: search(query: ${JSON.stringify(search)}, type: ISSUE, first: 100${cursor}) {
      issueCount
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest { id } }
    }`;
  });
  return `query { ${fields.join("\n")} }`;
}

async function searchPullRequests(login, token) {
  const byId = new Map();
  const counts = new Map();
  const foundCounts = new Map();
  let pending = buildSearchSpecs(login);

  while (pending.length > 0) {
    const data = await graphql(token, buildSearchQuery(pending));
    const next = [];
    pending.forEach(({ alias, search }) => {
      const result = data[alias];
      counts.set(alias, result.issueCount);
      foundCounts.set(alias, (foundCounts.get(alias) || 0) + result.nodes.length);
      result.nodes.forEach((pullRequest) => byId.set(pullRequest.id, pullRequest));
      if (result.pageInfo.hasNextPage) {
        next.push({ alias, search, after: result.pageInfo.endCursor });
      }
    });
    pending = next;
  }

  let overLimit = false;
  counts.forEach((count, alias) => {
    if (count > foundCounts.get(alias)) {
      overLimit = true;
    }
  });

  return { pullRequests: [...byId.values()], overLimit };
}

function buildPullRequestQuery(id) {
  return `query {
    node(id: ${JSON.stringify(id)}) {
      ... on PullRequest {
        id
        number
        title
        url
        updatedAt
        isDraft
        baseRefName
        mergeable
        milestone { title }
        reviewDecision
        author { login }
        repository { nameWithOwner isPrivate }
        labels(first: 100) { nodes { name } }
        assignees(first: 100) { nodes { login } }
        reviews(last: 100) {
          totalCount
          nodes {
            author { login }
            state
            submittedAt
            commit { oid }
          }
        }
        reviewThreads(first: 100) {
          totalCount
          nodes {
            isResolved
            comments(last: 20) {
              totalCount
              nodes {
                author { login }
                body
                createdAt
                url
                replyTo { author { login } }
              }
            }
          }
        }
        comments(last: 50) {
          totalCount
          nodes {
            author { login }
            body
            createdAt
            url
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              status { state }
            }
          }
        }
      }
    }
  }`;
}

async function getPullRequestDetails(searchResults, token, login) {
  const results = [];
  const warnings = [];
  let nextIndex = 0;
  const workerCount = Math.min(3, searchResults.length);

  async function worker() {
    while (nextIndex < searchResults.length) {
      const index = nextIndex;
      nextIndex += 1;
      const result = await graphql(token, buildPullRequestQuery(searchResults[index].id));
      if (result.node) {
        const pullRequest = result.node;
        if (pullRequest.author?.login?.toLowerCase() === login.toLowerCase()) {
          try {
            pullRequest.checkRunState = await getCheckRunState(pullRequest, token);
          } catch (error) {
            pullRequest.checkRunState = "UNKNOWN";
            warnings.push(`CI checks unavailable for ${pullRequest.repository.nameWithOwner}#${pullRequest.number}: ${error.message}`);
          }
        }
        results[index] = result.node;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { details: results.filter(Boolean), warnings };
}

async function getCheckRunState(pullRequest, token) {
  const head = getCurrentHead(pullRequest);
  if (!head?.oid) {
    throw new Error("Missing head commit");
  }
  const repository = pullRequest.repository.nameWithOwner.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repository}/commits/${encodeURIComponent(head.oid)}/check-runs`;
  let page = 1;
  let state = null;
  let mergeBlocked = false;
  let runs;
  let useToken = true;
  do {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (useToken) {
      headers.Authorization = `Bearer ${token}`;
    }
    let response = await fetch(`${url}?per_page=100&page=${page}`, { headers });
    if (useToken && response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") !== "0" &&
        pullRequest.repository.isPrivate === false) {
      useToken = false;
      delete headers.Authorization;
      response = await fetch(`${url}?per_page=100&page=${page}`, { headers });
    }
    if (!response.ok) {
      const error = await response.json();
      throw new Error(`GitHub returned HTTP ${response.status}${error.message ? `: ${error.message}` : ""}`);
    }
    const payload = await response.json();
    if (!Array.isArray(payload.check_runs)) {
      throw new Error("GitHub returned invalid check runs");
    }
    runs = payload.check_runs;
    for (const run of runs) {
      if (["failure", "timed_out", "action_required"].includes(run.conclusion)) {
        if (run.name === "Prevent Merging" && run.conclusion === "failure" &&
            getMergeBlockers(pullRequest).length > 0) {
          mergeBlocked = true;
        } else {
          state = "FAILURE";
        }
      } else if (state === "FAILURE") {
        continue;
      } else if (run.status !== "completed") {
        state = "PENDING";
      } else if (!["success", "neutral", "skipped"].includes(run.conclusion) &&
                 state !== "PENDING") {
        state = "UNKNOWN";
      } else if (state === null) {
        state = "SUCCESS";
      }
    }
    page++;
  } while (runs.length === 100);
  return state === null && mergeBlocked ? "BLOCKED" : state;
}

function getMergeBlockers(pullRequest) {
  if (pullRequest.repository.nameWithOwner !== "zephyrproject-rtos/zephyr") {
    return [];
  }
  const blockingLabels = ["DNM", "DNM (manifest)", "TSC", "Architecture Review", "dev-review"];
  return (pullRequest.labels?.nodes || [])
    .map((label) => label.name)
    .filter((name) => blockingLabels.includes(name) || name.startsWith("block:"));
}

function getCiState(status, checks) {
  if (status === "FAILURE" || status === "ERROR" || checks === "FAILURE") {
    return "FAILURE";
  }
  if (status === "PENDING" || checks === "PENDING") {
    return "PENDING";
  }
  if (checks === "UNKNOWN") {
    return "UNKNOWN";
  }
  return checks || status || "UNKNOWN";
}

function getStorageObject(key) {
  return JSON.parse(localStorage.getItem(key) || "{}");
}

function saveStorageObject(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function isMentioned(body, login) {
  return new RegExp(`(^|[^\\w])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(body);
}

function getCurrentHead(pullRequest) {
  return pullRequest.commits.nodes[0]?.commit || null;
}

function getUpdateActivityAt(pullRequest, login) {
  const comments = [
    ...pullRequest.comments.nodes,
    ...pullRequest.reviewThreads.nodes.flatMap((thread) => thread.comments.nodes),
  ];
  const activity = [
    ...comments.map((comment) => ({ author: comment.author, at: comment.createdAt })),
    ...pullRequest.reviews.nodes.map((review) => ({
      author: review.author, at: review.submittedAt,
    })),
  ];
  const timestamps = activity
    .filter((item) => item.author?.login?.toLowerCase() !== login.toLowerCase())
    .map((item) => Date.parse(item.at))
    .filter(Number.isFinite);
  const commitTime = Date.parse(getCurrentHead(pullRequest)?.committedDate);
  return Math.max(0, Number.isFinite(commitTime) ? commitTime : 0, ...timestamps);
}

function getThreadSignals(pullRequest, login, lastReviewAt, lastAuthorCommentAt) {
  const author = pullRequest.author?.login?.toLowerCase();
  const threads = pullRequest.reviewThreads.nodes;
  const unresolved = threads.filter((thread) => !thread.isResolved);
  const needsReply = unresolved.some((thread) => {
    const comments = thread.comments.nodes;
    const latest = comments.at(-1);
    const latestAuthor = latest?.author?.login?.toLowerCase();
    return (
      latestAuthor &&
      latestAuthor !== login.toLowerCase() &&
      latest.body.includes("?") &&
      Date.parse(latest.createdAt) > Math.max(lastReviewAt, lastAuthorCommentAt) &&
      (isMentioned(latest.body, login) ||
        (latestAuthor === author &&
          (latest.replyTo?.author?.login?.toLowerCase() === login.toLowerCase() ||
            comments.slice(0, -1).some(
              (comment) => comment.author?.login?.toLowerCase() === login.toLowerCase(),
            ))))
    );
  });
  const authorNeedsReply = unresolved.some((thread) => {
    const latest = thread.comments.nodes.at(-1);
    return latest?.author?.login && latest.author.login.toLowerCase() !== author &&
      Date.parse(latest.createdAt) > lastAuthorCommentAt;
  });
  const awaitingAuthor = unresolved.some((thread) => {
    const latest = thread.comments.nodes.at(-1);
    return !latest || latest.author?.login?.toLowerCase() !== author;
  });
  return {
    needsReply,
    authorNeedsReply,
    awaitingAuthor,
    incomplete: pullRequest.reviewThreads.totalCount > threads.length,
  };
}

function getConversationSignal(pullRequest, login, authored, lastReviewAt) {
  const comments = pullRequest.comments.nodes;
  const latest = comments.at(-1);
  if (!latest || latest.author?.login?.toLowerCase() === login.toLowerCase()) {
    return false;
  }
  if (authored) {
    return latest.body.includes("?") || isMentioned(latest.body, login);
  }
  const lastUserReplyAt = comments.reduce(
    (time, comment) =>
      comment.author?.login?.toLowerCase() === login.toLowerCase()
        ? Math.max(time, Date.parse(comment.createdAt))
        : time,
    lastReviewAt,
  );
  return (
    latest.body.includes("?") &&
    isMentioned(latest.body, login) &&
    Date.parse(latest.createdAt) > lastUserReplyAt
  );
}

function getSignals(pullRequest, login, seen) {
  const head = getCurrentHead(pullRequest);
  const reviews = pullRequest.reviews.nodes.filter((review) => review.submittedAt);
  const userReviews = reviews
    .filter((review) => review.author?.login?.toLowerCase() === login.toLowerCase())
    .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt));
  const latestUserReview = userReviews[0];
  const latestUserDecision = userReviews.find((review) =>
    review.state === "APPROVED" || review.state === "CHANGES_REQUESTED" ||
    review.state === "DISMISSED",
  );
  const userReviewedHead = latestUserReview?.commit?.oid === head?.oid;
  const assignee = pullRequest.assignees.nodes.some(
    (user) => user.login.toLowerCase() === login.toLowerCase(),
  );
  const authored = pullRequest.author?.login?.toLowerCase() === login.toLowerCase();
  const lastReviewAt = latestUserReview ? Date.parse(latestUserReview.submittedAt) : 0;
  const lastAuthorCommentAt = authored ? pullRequest.comments.nodes.reduce(
    (latest, comment) =>
      comment.author?.login?.toLowerCase() === login.toLowerCase()
        ? Math.max(latest, Date.parse(comment.createdAt))
        : latest,
    0,
  ) : 0;
  const threadSignals = getThreadSignals(pullRequest, login, lastReviewAt, lastAuthorCommentAt);
  const conversationNeedsReply = getConversationSignal(pullRequest, login, authored, lastReviewAt);
  const reviewerDecisions = new Map();
  reviews
    .filter((review) => review.author?.login && review.state !== "COMMENTED")
    .sort((left, right) => Date.parse(left.submittedAt) - Date.parse(right.submittedAt))
    .forEach((review) => reviewerDecisions.set(review.author.login.toLowerCase(), review));
  const headDate = head ? Date.parse(head.committedDate) : 0;
  const changesRequested =
    authored &&
    [...reviewerDecisions.values()].some((review) =>
      review.state === "CHANGES_REQUESTED" && Date.parse(review.submittedAt) >= headDate,
    );
  const ciState = getCiState(head?.status?.state, pullRequest.checkRunState);
  const mergeBlockers = getMergeBlockers(pullRequest);
  const ciFailed = authored && (ciState === "FAILURE" || ciState === "ERROR");
  const lastComment = pullRequest.comments.nodes.at(-1);
  const conversationAwaitingAuthor =
    lastComment && lastComment.author?.login?.toLowerCase() !==
      pullRequest.author?.login?.toLowerCase();
  const actions = [];

  if (authored && pullRequest.mergeable === "CONFLICTING") {
    actions.push("Merge conflict");
  }
  if (ciFailed) {
    actions.push("CI failed");
  }
  if (authored && mergeBlockers.length > 0) {
    actions.push("Merge blocked");
  }
  if (changesRequested) {
    actions.push("Changes requested");
  }
  if (threadSignals.needsReply || (authored && threadSignals.authorNeedsReply) ||
      conversationNeedsReply) {
    actions.push("Reply");
  }
  const readyForReview =
    !authored && !pullRequest.isDraft && !threadSignals.incomplete &&
    !threadSignals.awaitingAuthor && !conversationAwaitingAuthor && assignee;
  const approvalAfter = (comment) => {
    const decision = reviewerDecisions.get(comment.author?.login?.toLowerCase());
    return decision?.state === "APPROVED" && decision.commit?.oid === head?.oid &&
      Date.parse(decision.submittedAt) > Date.parse(comment.createdAt);
  };
  const approvedByOther = [...reviewerDecisions.values()].some((review) =>
    review.state === "APPROVED" && review.commit?.oid === head?.oid &&
    review.author.login.toLowerCase() !== login.toLowerCase() &&
    review.author.login.toLowerCase() !== pullRequest.author?.login?.toLowerCase()
  );
  const awaitingApproval =
    !authored && assignee && !pullRequest.isDraft && head && approvedByOther &&
    pullRequest.reviewDecision === "REVIEW_REQUIRED" && !threadSignals.incomplete &&
    pullRequest.reviews.totalCount <= pullRequest.reviews.nodes.length &&
    latestUserDecision?.state !== "CHANGES_REQUESTED" &&
    !(latestUserDecision?.state === "APPROVED" && latestUserDecision.commit?.oid === head.oid) &&
    ![...reviewerDecisions.values()].some((review) => review.state === "CHANGES_REQUESTED") &&
    pullRequest.reviewThreads.nodes.every((thread) => {
      const latest = thread.comments.nodes.at(-1);
      return thread.isResolved || (latest &&
        (latest.author?.login?.toLowerCase() === pullRequest.author?.login?.toLowerCase() ||
          approvalAfter(latest)));
    }) &&
    (!conversationAwaitingAuthor || approvalAfter(lastComment) ||
      (lastComment.author?.login === "github-actions" &&
        lastComment.body.includes("<!-- zephyr-reviewer -->") &&
        /Findings:\*\* 0\b/.test(lastComment.body)));
  if (awaitingApproval) {
    actions.push("Awaiting approval");
  } else if (readyForReview && head) {
    if (!latestUserReview) {
      actions.push("Initial review");
    } else if (!userReviewedHead) {
      actions.push("Re-review");
    } else if (latestUserReview.state === "COMMENTED" &&
               latestUserDecision?.state !== "APPROVED" &&
               latestUserDecision?.state !== "CHANGES_REQUESTED" &&
               pullRequest.reviewDecision === "REVIEW_REQUIRED") {
      actions.push("Approval");
    }
  }

  const key = `${pullRequest.repository.nameWithOwner}#${pullRequest.number}`;
  const updateActivityAt = getUpdateActivityAt(pullRequest, login);
  if (actions.length > 0 && seen[key] &&
      updateActivityAt > Date.parse(seen[key])) {
    actions.push("Updated");
  } else if (!seen[key]) {
    seen[key] = pullRequest.updatedAt;
  }

  const relevant = authored || assignee;
  const approvers = [...reviewerDecisions.values()]
    .filter((review) => review.state === "APPROVED")
    .map((review) => review.author.login);
  return {
    key,
    actions,
    relevant,
    authored,
    updatedAt: pullRequest.updatedAt,
    updateActivityAt,
    number: pullRequest.number,
    title: pullRequest.title,
    url: pullRequest.url,
    repository: pullRequest.repository.nameWithOwner,
    mergeInfo: authored ? {
      assignees: pullRequest.assignees.nodes.map((user) => user.login),
      approvers,
      reviewsIncomplete: pullRequest.reviews.totalCount > pullRequest.reviews.nodes.length,
      branch: pullRequest.baseRefName,
      milestone: pullRequest.milestone?.title,
      mergeable: pullRequest.mergeable,
      reviewDecision: pullRequest.reviewDecision,
      isDraft: pullRequest.isDraft,
      ciState,
      mergeBlockers,
    } : null,
  };
}

function priority(pr) {
  const order = ["Merge conflict", "CI failed", "Merge blocked", "Changes requested", ...ASSIGNED_BUCKETS, "Updated"];
  return Math.min(...pr.actions.map((action) => order.findIndex((item) => action.startsWith(item))));
}

function groupAssignedPullRequests(pullRequests) {
  const buckets = ASSIGNED_BUCKETS.map((label) => ({ label, pullRequests: [] }));
  for (const pullRequest of pullRequests) {
    const bucket = buckets.find(({ label }) => pullRequest.actions.includes(label));
    if (!bucket) {
      throw new Error(`No assigned action bucket for ${pullRequest.key}`);
    }
    bucket.pullRequests.push(pullRequest);
  }
  return buckets;
}

function actionClass(action) {
  if (action === "Merge conflict" || action === "CI failed" || action === "Merge blocked" ||
      action === "Changes requested" || action === "Reply") {
    return "urgent";
  }
  if (action === "Updated") {
    return "updated";
  }
  return "review";
}

function shortAge(dateString) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(dateString)) / 1000));
  if (seconds < 3600) {
    return `${Math.max(1, Math.floor(seconds / 60))}m`;
  }
  if (seconds < 86400) {
    return `${Math.floor(seconds / 3600)}h`;
  }
  if (seconds < 30 * 86400) {
    return `${Math.floor(seconds / 86400)}d`;
  }
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(dateString));
}

function makeAction(action) {
  const badge = document.createElement("span");
  badge.className = `action ${actionClass(action)}`;
  badge.textContent = action;
  badge.title = ACTION_DESCRIPTIONS[action];
  return badge;
}

function markAsSeen(pullRequest) {
  const seen = getStorageObject(`${SEEN_PREFIX}${activeLogin}`);
  seen[pullRequest.key] = pullRequest.updatedAt;
  saveStorageObject(`${SEEN_PREFIX}${activeLogin}`, seen);
  pullRequest.actions = pullRequest.actions.filter((action) => action !== "Updated");
  renderPullRequests(latestPullRequests);
}

function countDashboardActions(pullRequests) {
  return pullRequests.filter((pullRequest) =>
    pullRequest.actions.includes("Updated") &&
    pullRequest.actions.some((action) => action !== "Initial review" && action !== "Updated")
  ).length;
}

function makePullRequestCard(pullRequest, bucketLabel = null) {
  const card = document.createElement("article");
  card.className = "pr-card";

  const main = document.createElement("div");
  main.className = "pr-main";

  const title = document.createElement("a");
  title.className = "pr-title";
  title.href = pullRequest.url;
  title.target = "_blank";
  title.rel = "noreferrer";
  title.textContent = pullRequest.title;
  title.addEventListener("click", () => markAsSeen(pullRequest));

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const repository = document.createElement("span");
  repository.className = "repo-name";
  repository.textContent = pullRequest.repository.split("/").at(-1);
  const number = document.createElement("span");
  number.className = "pr-number";
  number.textContent = `#${pullRequest.number}`;
  const age = document.createElement("time");
  age.className = "pr-age";
  age.dateTime = pullRequest.updatedAt;
  age.title = new Date(pullRequest.updatedAt).toLocaleString();
  age.textContent = `${shortAge(pullRequest.updatedAt)} ago`;
  meta.append(repository, number, age);
  main.append(title, meta);
  if (pullRequest.mergeInfo) {
    const info = pullRequest.mergeInfo;
    const details = document.createElement("div");
    details.className = "merge-details";
    const entries = [
      `Assignees: ${info.assignees.length ? info.assignees.join(", ") : "none"}`,
      `Approvers${info.reviewsIncomplete ? " (partial)" : ""}: ${info.approvers.length ? info.approvers.join(", ") : "none"}`,
      `Review: ${info.reviewDecision ? info.reviewDecision.toLowerCase().replaceAll("_", " ") : "unknown"}`,
      `Target: ${info.branch}`,
      ...(info.milestone ? [`Milestone: ${info.milestone}`] : []),
      ...(info.isDraft ? ["Draft"] : []),
      `Merge: ${info.mergeable === "MERGEABLE" ? "no conflicts" : info.mergeable === "CONFLICTING" ? "conflicts" : "unknown"}`,
      `CI: ${info.ciState ? info.ciState.toLowerCase() : "unknown"}`,
      ...(info.mergeBlockers?.length ? [`Blocked: ${info.mergeBlockers.join(", ")}`] : []),
    ];
    entries.forEach((entry) => {
      const item = document.createElement("span");
      item.textContent = entry;
      details.append(item);
    });
    main.append(details);
  }

  const actions = document.createElement("div");
  actions.className = "pr-actions";
  pullRequest.actions
    .filter((action) => action !== bucketLabel)
    .forEach((action) => actions.append(makeAction(action)));
  card.append(main, actions);
  return card;
}

function updateFavicon(count) {
  const threshold = Number(elements.threshold.value) || 3;
  document.title = count > 5 ? `(${count}) PR focus` : "PR focus";
  if (count === 0) {
    elements.favicon.href = "favicon.svg";
    return;
  }

  const fill = count >= threshold ? "#17834b" : count <= 2 ? "#c36a16" : "#7a8580";
  const label = count > 5 ? `<text x="16" y="21" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" font-weight="700" fill="#fff">${count > 99 ? "99+" : count}</text>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="${fill}"/>${label}</svg>`;
  elements.favicon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function renderPullRequests(pullRequests) {
  const assigned = pullRequests.filter((pullRequest) => !pullRequest.authored);
  const authored = pullRequests.filter((pullRequest) => pullRequest.authored);
  const actionableCount = countDashboardActions(pullRequests);
  const buckets = groupAssignedPullRequests(assigned)
    .filter((bucket) => bucket.pullRequests.length > 0)
    .map((bucket) => {
      const section = document.createElement("details");
      section.className = "assigned-bucket";
      const saved = localStorage.getItem(`${COLLAPSED_PREFIX}${activeLogin}:${bucket.label}`);
      section.open = saved === null ? bucket.label !== "Initial review" : saved !== "true";
      section.addEventListener("toggle", () => {
        localStorage.setItem(`${COLLAPSED_PREFIX}${activeLogin}:${bucket.label}`, String(!section.open));
      });
      const summary = document.createElement("summary");
      const heading = document.createElement("h3");
      heading.textContent = bucket.label;
      const count = document.createElement("span");
      count.className = "count bucket-count";
      count.textContent = String(bucket.pullRequests.length);
      heading.append(count);
      summary.append(heading);
      const description = document.createElement("p");
      description.className = "bucket-description";
      description.textContent = ACTION_DESCRIPTIONS[bucket.label];
      const list = document.createElement("div");
      list.className = "pull-requests";
      list.append(...bucket.pullRequests.map((pullRequest) =>
        makePullRequestCard(pullRequest, bucket.label)
      ));
      section.append(summary, description, list);
      return section;
    });
  elements.assignedList.replaceChildren(...buckets);
  elements.assignedSection.hidden = assigned.length === 0;
  elements.authoredList.replaceChildren(...authored.map((pullRequest) => makePullRequestCard(pullRequest)));
  elements.count.textContent = String(actionableCount);
  elements.dashboard.hidden = false;
  updateFavicon(actionableCount);
}

function showLastUpdated() {
  const updated = new Date(lastRefreshAt);
  elements.lastUpdated.dateTime = updated.toISOString();
  elements.lastUpdated.textContent = `Updated ${updated.toLocaleString()}`;
  elements.lastUpdated.hidden = false;
}

function showWarnings(warnings) {
  if (warnings.length > 0) {
    showStatus("PR results limited", warnings.join(" "));
  } else {
    hideStatus();
  }
}

function updateThreshold() {
  const threshold = Math.min(100, Math.max(1, Number(elements.threshold.value) || 3));
  elements.threshold.value = String(threshold);
  if (activeLogin) {
    localStorage.setItem(`${THRESHOLD_PREFIX}${activeLogin}`, String(threshold));
  }
  updateFavicon(countDashboardActions(latestPullRequests));
}

async function refreshDashboard({ force = false } = {}) {
  if (!activeToken || loading) {
    return;
  }
  if (!force && Date.now() - lastRefreshAt < REFRESH_INTERVAL) {
    scheduleRefresh();
    return;
  }

  loading = true;
  elements.refresh.disabled = true;
  const login = activeLogin;
  const token = activeToken;
  try {
    const search = await searchPullRequests(login, token);
    const { details, warnings } = await getPullRequestDetails(search.pullRequests, token, login);
    if (activeLogin !== login || activeToken !== token) {
      return;
    }
    const seen = getStorageObject(`${SEEN_PREFIX}${login}`);
    const actionable = details
      .map((pullRequest) => getSignals(pullRequest, login, seen))
      .filter((pullRequest) =>
        pullRequest.relevant && (pullRequest.authored || pullRequest.actions.length > 0)
      )
      .sort((left, right) => {
        if (left.actions.length === 0 || right.actions.length === 0) {
          return Number(right.actions.length > 0) - Number(left.actions.length > 0) ||
            Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
        }
        const byPriority = priority(left) - priority(right);
        return byPriority || Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
      });

    const incomplete = details.filter((pullRequest) =>
      pullRequest.reviewThreads.totalCount > pullRequest.reviewThreads.nodes.length &&
      pullRequest.author?.login?.toLowerCase() !== login.toLowerCase() &&
      pullRequest.assignees.nodes.some((user) => user.login.toLowerCase() === login.toLowerCase())
    ).length;
    if (search.overLimit) {
      warnings.push("GitHub capped a search at 1,000 results; some PRs may be missing.");
    }
    if (incomplete > 0) {
      warnings.push(`${incomplete} PRs have incomplete review threads and may require attention.`);
    }

    saveStorageObject(`${SEEN_PREFIX}${login}`, seen);
    latestPullRequests = actionable;
    lastRefreshAt = Date.now();
    retryAfter = 0;
    renderPullRequests(actionable);
    showLastUpdated();
    try {
      localStorage.setItem(`${CACHE_PREFIX}${login}`, JSON.stringify({
        pullRequests: actionable,
        updatedAt: lastRefreshAt,
        warnings,
      }));
    } catch (error) {
      warnings.push(`Results could not be saved for reopening: ${error.message}`);
    }
    showWarnings(warnings);
  } catch (error) {
    if (activeLogin === login && activeToken === token) {
      retryAfter = Date.now() + REFRESH_INTERVAL;
      showStatus("GitHub unavailable", error.message);
    }
  } finally {
    loading = false;
    elements.refresh.disabled = false;
    scheduleRefresh();
  }
}

function isPageActive() {
  return document.visibilityState === "visible" && document.hasFocus();
}

function scheduleRefresh() {
  window.clearTimeout(refreshTimer);
  if (!activeToken || !isPageActive()) {
    return;
  }

  const delay = Math.max(0, lastRefreshAt + REFRESH_INTERVAL - Date.now(), retryAfter - Date.now());
  refreshTimer = window.setTimeout(() => refreshDashboard(), delay);
}

async function connect(token) {
  showStatus("Connecting to GitHub");
  try {
    const login = await getViewer(token);
    activeLogin = login;
    activeToken = token;
    latestPullRequests = [];
    lastRefreshAt = 0;
    retryAfter = 0;
    elements.dashboard.hidden = true;
    elements.lastUpdated.hidden = true;
    localStorage.setItem(`${TOKEN_PREFIX}${login}`, token);
    localStorage.setItem(ACTIVE_LOGIN_KEY, login);
    elements.viewer.textContent = login;
    elements.viewer.hidden = false;
    elements.tokenExpiry.disabled = false;
    const userDashboard = document.querySelector("[data-user-dashboard]");
    userDashboard.href = `https://pr-dashboard.zephyrproject.io/?${new URLSearchParams({ username: login })}`;
    const savedThreshold = localStorage.getItem(`${THRESHOLD_PREFIX}${login}`);
    elements.threshold.value = savedThreshold || "3";
    elements.tokenExpiry.value = localStorage.getItem(`${EXPIRY_PREFIX}${login}`) || "";
    updateTokenExpiry();
    elements.settings.hidden = true;
    await refreshDashboard({ force: true });
  } catch (error) {
    showStatus("GitHub unavailable", error.message);
    elements.settings.hidden = false;
  }
}

function disconnect() {
  if (activeLogin) {
    localStorage.removeItem(`${TOKEN_PREFIX}${activeLogin}`);
    localStorage.removeItem(`${THRESHOLD_PREFIX}${activeLogin}`);
    localStorage.removeItem(`${EXPIRY_PREFIX}${activeLogin}`);
    localStorage.removeItem(`${CACHE_PREFIX}${activeLogin}`);
    localStorage.removeItem(`pr-focus-last-refresh:${activeLogin}`);
  }
  localStorage.removeItem(ACTIVE_LOGIN_KEY);
  activeLogin = "";
  activeToken = "";
  latestPullRequests = [];
  lastRefreshAt = 0;
  retryAfter = 0;
  elements.lastUpdated.hidden = true;
  elements.viewer.hidden = true;
  elements.tokenExpiry.value = "";
  elements.tokenExpiry.disabled = true;
  elements.tokenExpiryStatus.textContent = "Not set";
  elements.dashboard.hidden = true;
  elements.settings.hidden = false;
  elements.token.value = "";
  updateFavicon(0);
  showStatus("Connect GitHub");
}

elements.tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const token = elements.token.value.trim();
  if (token) {
    await connect(token);
    elements.token.value = "";
  }
});

elements.refresh.addEventListener("click", () => refreshDashboard({ force: true }));
elements.settingsToggle.addEventListener("click", () => {
  elements.settings.hidden = !elements.settings.hidden;
});
elements.disconnect.addEventListener("click", disconnect);
elements.threshold.addEventListener("change", updateThreshold);
elements.tokenExpiry.addEventListener("change", updateTokenExpiry);
window.addEventListener("focus", scheduleRefresh);
document.addEventListener("visibilitychange", scheduleRefresh);

async function start() {
  const login = localStorage.getItem(ACTIVE_LOGIN_KEY);
  const token = login ? localStorage.getItem(`${TOKEN_PREFIX}${login}`) : "";

  if (!login || !token) {
    elements.settings.hidden = false;
    showStatus("Connect GitHub");
    return;
  }

  activeLogin = login;
  activeToken = token;
  elements.viewer.textContent = login;
  elements.viewer.hidden = false;
  elements.tokenExpiry.disabled = false;
  const userDashboard = document.querySelector("[data-user-dashboard]");
  userDashboard.href = `https://pr-dashboard.zephyrproject.io/?${new URLSearchParams({ username: login })}`;
  elements.dashboard.hidden = false;
  elements.threshold.value = localStorage.getItem(`${THRESHOLD_PREFIX}${login}`) || "3";
  elements.tokenExpiry.value = localStorage.getItem(`${EXPIRY_PREFIX}${login}`) || "";
  updateTokenExpiry();
  let cached = null;
  try {
    const saved = localStorage.getItem(`${CACHE_PREFIX}${login}`);
    if (saved) {
      cached = JSON.parse(saved);
      if (!Array.isArray(cached.pullRequests) || !Array.isArray(cached.warnings) ||
          !Number.isFinite(cached.updatedAt) || cached.updatedAt <= 0 ||
          cached.updatedAt > Date.now()) {
        throw new Error("Invalid saved results.");
      }
    }
  } catch (error) {
    console.warn("Could not restore saved PR results:", error);
    cached = null;
  }
  if (cached) {
    const seen = getStorageObject(`${SEEN_PREFIX}${login}`);
    latestPullRequests = cached.pullRequests.map((pullRequest) => ({
      ...pullRequest,
      actions: pullRequest.actions.filter((action) =>
        action !== "Updated" || (Number.isFinite(pullRequest.updateActivityAt) &&
          (!seen[pullRequest.key] ||
            pullRequest.updateActivityAt > Date.parse(seen[pullRequest.key])))
      ),
    }));
    lastRefreshAt = cached.updatedAt;
    renderPullRequests(latestPullRequests);
    showLastUpdated();
    showWarnings(cached.warnings);
    scheduleRefresh();
  } else {
    showStatus("Loading PRs");
    await refreshDashboard({ force: true });
  }
}

start();
