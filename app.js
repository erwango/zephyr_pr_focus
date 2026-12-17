const API_URL = "https://api.github.com/graphql";
const REFRESH_INTERVAL = 20 * 60 * 1000;
const REPOSITORIES = ["zephyrproject-rtos/zephyr", "zephyrproject-rtos/hal_stm32"];
const ACTIVE_LOGIN_KEY = "pr-focus-active-login";
const SEEN_PREFIX = "pr-focus-seen:";
const TOKEN_PREFIX = "pr-focus-token:";
const THRESHOLD_PREFIX = "pr-focus-threshold:";
const EXPIRY_PREFIX = "pr-focus-expiry:";

const elements = {
  dashboard: document.querySelector("#dashboard"),
  list: document.querySelector("#pull-requests"),
  count: document.querySelector("#count"),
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
  const searches = [];
  REPOSITORIES.forEach((repository, repoIndex) => {
    [
      ["assigned", `assignee:${login}`],
      ["authored", `author:${login}`],
      ["review", `review-requested:${login}`],
    ].forEach(([kind, qualifier]) => {
      const alias = `s${repoIndex}_${kind}`;
      const search = `repo:${repository} is:open is:pr ${qualifier}`;
      searches.push({ alias, search, after: null });
    });
  });

  return searches;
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
        reviewDecision
        author { login }
        repository { nameWithOwner }
        assignees(first: 100) { nodes { login } }
        reviewRequests(first: 100) {
          nodes {
            requestedReviewer {
              ... on User { login }
              ... on Team { name }
            }
          }
        }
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
              statusCheckRollup { state }
            }
          }
        }
      }
    }
  }`;
}

async function getPullRequestDetails(searchResults, token) {
  const results = [];
  let nextIndex = 0;
  const workerCount = Math.min(3, searchResults.length);

  async function worker() {
    while (nextIndex < searchResults.length) {
      const index = nextIndex;
      nextIndex += 1;
      const result = await graphql(token, buildPullRequestQuery(searchResults[index].id));
      if (result.node) {
        results[index] = result.node;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results.filter(Boolean);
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

function hasDirectQuestion(body, login) {
  return body.includes("?") && isMentioned(body, login);
}

function getCurrentHead(pullRequest) {
  return pullRequest.commits.nodes[0]?.commit || null;
}

function getThreadSignals(pullRequest, login) {
  const threads = pullRequest.reviewThreads.nodes;
  const unresolved = threads.filter((thread) => !thread.isResolved);
  const followUp = unresolved.some((thread) => {
    const comments = thread.comments.nodes;
    const latest = comments.at(-1);
    return (
      latest?.author?.login?.toLowerCase() !== login.toLowerCase() &&
      comments.slice(0, -1).some(
        (comment) => comment.author?.login?.toLowerCase() === login.toLowerCase(),
      )
    );
  });
  const directQuestion = unresolved.some((thread) =>
    thread.comments.nodes.some(
      (comment) =>
        comment.author?.login?.toLowerCase() !== login.toLowerCase() &&
        (isMentioned(comment.body, login) || hasDirectQuestion(comment.body, login)) &&
        comment.replyTo?.author?.login?.toLowerCase() === login.toLowerCase(),
    ),
  );
  const incomplete =
    pullRequest.reviewThreads.totalCount > threads.length ||
    threads.some((thread) => thread.comments.totalCount > thread.comments.nodes.length);

  return { unresolved, followUp, directQuestion, incomplete };
}

function getConversationSignal(pullRequest, login, authored) {
  const comments = pullRequest.comments.nodes;
  const latest = comments.at(-1);
  const latestFromOther =
    latest && latest.author?.login?.toLowerCase() !== login.toLowerCase();
  const lastUserReplyAt = comments.reduce((latest, comment) => {
    if (comment.author?.login?.toLowerCase() === login.toLowerCase()) {
      return Math.max(latest, Date.parse(comment.createdAt));
    }
    return latest;
  }, 0);

  const directMention = comments.some((comment) => {
    const author = comment.author?.login?.toLowerCase();
    return (
      author !== login.toLowerCase() &&
      isMentioned(comment.body, login) &&
      Date.parse(comment.createdAt) > lastUserReplyAt
    );
  });
  return directMention || (authored && latestFromOther);
}

function getSignals(pullRequest, login, seen) {
  const head = getCurrentHead(pullRequest);
  const reviews = pullRequest.reviews.nodes.filter((review) => review.submittedAt);
  const userReviews = reviews
    .filter((review) => review.author?.login?.toLowerCase() === login.toLowerCase())
    .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt));
  const latestUserReview = userReviews[0];
  const userReviewedHead = userReviews.some((review) => review.commit?.oid === head?.oid);
  const assignee = pullRequest.assignees.nodes.some(
    (user) => user.login.toLowerCase() === login.toLowerCase(),
  );
  const reviewRequested = pullRequest.reviewRequests.nodes.some(
    (request) => request.requestedReviewer?.login?.toLowerCase() === login.toLowerCase(),
  );
  const authored = pullRequest.author?.login?.toLowerCase() === login.toLowerCase();
  const threadSignals = getThreadSignals(pullRequest, login);
  const conversationNeedsReply = getConversationSignal(pullRequest, login, authored);
  const latestDecisionReview = reviews
    .filter((review) => review.state !== "COMMENTED")
    .sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0];
  const headDate = head ? Date.parse(head.committedDate) : 0;
  const changesRequested =
    authored &&
    latestDecisionReview?.state === "CHANGES_REQUESTED" &&
    Date.parse(latestDecisionReview.submittedAt) >= headDate;
  const ciState = head?.statusCheckRollup?.state;
  const ciFailed = authored && (ciState === "FAILURE" || ciState === "ERROR");
  const actions = [];

  if (ciFailed) {
    actions.push("CI failed");
  }
  if (changesRequested) {
    actions.push("Changes requested");
  }
  if (threadSignals.unresolved.length > 0 || threadSignals.incomplete) {
    actions.push(`Threads ${threadSignals.unresolved.length}${threadSignals.incomplete ? "+" : ""}`);
  }
  if (threadSignals.followUp || threadSignals.directQuestion || conversationNeedsReply) {
    actions.push("Reply");
  }
  if (reviewRequested && !userReviewedHead) {
    actions.push(latestUserReview ? "Re-review" : "Initial review");
  } else if (assignee && latestUserReview && latestUserReview.commit?.oid !== head?.oid) {
    actions.push("Re-review");
  }
  if (
    !authored &&
    pullRequest.reviewDecision === "REVIEW_REQUIRED" &&
    (assignee || reviewRequested) &&
    (!reviewRequested || userReviewedHead) &&
    !userReviews.some((review) => review.commit?.oid === head?.oid && review.state === "APPROVED")
  ) {
    actions.push("Approval");
  }

  const key = `${pullRequest.repository.nameWithOwner}#${pullRequest.number}`;
  if (seen[key] && Date.parse(pullRequest.updatedAt) > Date.parse(seen[key])) {
    actions.push("Updated");
  } else if (!seen[key]) {
    seen[key] = pullRequest.updatedAt;
  }

  const relevant = authored || assignee || reviewRequested;
  return {
    key,
    actions,
    relevant,
    authored,
    updatedAt: pullRequest.updatedAt,
    number: pullRequest.number,
    title: pullRequest.title,
    url: pullRequest.url,
    repository: pullRequest.repository.nameWithOwner,
    threadCount: threadSignals.unresolved.length,
  };
}

function priority(pr) {
  const order = ["CI failed", "Changes requested", "Reply", "Threads", "Initial review", "Re-review", "Approval", "Updated"];
  return Math.min(...pr.actions.map((action) => order.findIndex((item) => action.startsWith(item))));
}

function actionClass(action) {
  if (action === "CI failed" || action === "Changes requested" || action === "Reply" || action.startsWith("Threads")) {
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
  return badge;
}

function markAsSeen(pullRequest) {
  const seen = getStorageObject(`${SEEN_PREFIX}${activeLogin}`);
  seen[pullRequest.key] = pullRequest.updatedAt;
  saveStorageObject(`${SEEN_PREFIX}${activeLogin}`, seen);
  pullRequest.actions = pullRequest.actions.filter((action) => action !== "Updated");
  renderPullRequests(latestPullRequests);
}

function makePullRequestCard(pullRequest) {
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

  const actions = document.createElement("div");
  actions.className = "pr-actions";
  pullRequest.actions.forEach((action) => actions.append(makeAction(action)));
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
  elements.list.replaceChildren(...pullRequests.map(makePullRequestCard));
  elements.count.textContent = String(pullRequests.length);
  elements.dashboard.hidden = false;
  updateFavicon(pullRequests.length);
  if (pullRequests.length === 0) {
    hideStatus();
  }
}

function updateThreshold() {
  const threshold = Math.min(100, Math.max(1, Number(elements.threshold.value) || 3));
  elements.threshold.value = String(threshold);
  if (activeLogin) {
    localStorage.setItem(`${THRESHOLD_PREFIX}${activeLogin}`, String(threshold));
  }
  updateFavicon(latestPullRequests.length);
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
  try {
    const search = await searchPullRequests(activeLogin, activeToken);
    const details = await getPullRequestDetails(search.pullRequests, activeToken);
    const seen = getStorageObject(`${SEEN_PREFIX}${activeLogin}`);
    const actionable = details
      .map((pullRequest) => getSignals(pullRequest, activeLogin, seen))
      .filter((pullRequest) => pullRequest.relevant && pullRequest.actions.length > 0)
      .sort((left, right) => {
        const byPriority = priority(left) - priority(right);
        return byPriority || Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
      });

    saveStorageObject(`${SEEN_PREFIX}${activeLogin}`, seen);
    latestPullRequests = actionable;
    renderPullRequests(actionable);
    hideStatus();
    if (search.overLimit) {
      showStatus("PR results limited", "At least one search returned more than 100 matches.");
    }
    lastRefreshAt = Date.now();
    localStorage.setItem(`pr-focus-last-refresh:${activeLogin}`, String(lastRefreshAt));
  } catch (error) {
    showStatus("GitHub unavailable", error.message);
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

  const delay = Math.max(0, lastRefreshAt + REFRESH_INTERVAL - Date.now());
  refreshTimer = window.setTimeout(() => refreshDashboard(), delay);
}

async function connect(token) {
  showStatus("Connecting to GitHub");
  try {
    const login = await getViewer(token);
    activeLogin = login;
    activeToken = token;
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
    elements.dashboard.hidden = false;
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
  }
  localStorage.removeItem(ACTIVE_LOGIN_KEY);
  activeLogin = "";
  activeToken = "";
  latestPullRequests = [];
  lastRefreshAt = 0;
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
  lastRefreshAt = Number(localStorage.getItem(`pr-focus-last-refresh:${login}`)) || 0;
  elements.viewer.textContent = login;
  elements.viewer.hidden = false;
  elements.tokenExpiry.disabled = false;
  const userDashboard = document.querySelector("[data-user-dashboard]");
  userDashboard.href = `https://pr-dashboard.zephyrproject.io/?${new URLSearchParams({ username: login })}`;
  elements.dashboard.hidden = false;
  elements.threshold.value = localStorage.getItem(`${THRESHOLD_PREFIX}${login}`) || "3";
  elements.tokenExpiry.value = localStorage.getItem(`${EXPIRY_PREFIX}${login}`) || "";
  updateTokenExpiry();
  showStatus("Loading PRs");
  await refreshDashboard({ force: true });
}

start();
