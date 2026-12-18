# Zephyr PR focus

A static, browser-only dashboard for open pull requests across all repositories
in the `zephyrproject-rtos` organization. GitHub Pages serves the app; each user
connects with their own read-only GitHub token. The app does not require a fork
or a backend.
The collapsed **How it works** section at the bottom of the page explains
the buckets, counts, update tracking, refresh behavior, limitations and privacy.
Token-generation instructions are collapsed directly below the token input in Settings.

## GitHub access

Create a fine-grained personal access token with **Resource owner:
zephyrproject-rtos**, **All repositories** access, and **Pull requests:
Read-only** and **Commit statuses: Read-only** permissions. Repository metadata
is required and is granted automatically. The token only grants access to
repositories your GitHub account can access.
Enter the token in the dashboard once; it is stored in that
browser's local storage, not on the dashboard server, and sent only to
`api.github.com`. Other users' browsers have separate local storage. Anyone with
access to the same browser profile or an extension that can read this site can
access the token, so do not connect from a shared browser. **Disconnect** removes
the saved token; revoke it in GitHub if you suspect exposure. When GitHub includes
its token-expiration response header, the browser API does not expose that header
to JavaScript. Set the expiry date manually in Settings to see the days
remaining. Find the date on GitHub's
[fine-grained token settings](https://github.com/settings/personal-access-tokens)
page.

Assigned reviews are shown when the PR is not a draft, every unresolved review
thread ends with an author reply, the latest conversation comment is from the
author, and the user has not reviewed the current head or may still need to
approve. The conversation condition also passes when there are no comments.
An unanswered question addressed to the user is also shown. An update alone is
not actionable; it is marked only on PRs with another action.
Assigned PRs appear once in the highest-priority matching bucket: Reply,
Approval, Awaiting approval, Re-review, then Initial review. Other matching
actions remain visible on the PR. Awaiting approval identifies assigned PRs
with another reviewer's approval on the current head and no outstanding
change requests. Older threads from that reviewer no longer block this bucket
when their current-head approval follows the thread's latest comment.
The Zephyr review bot's no-findings summary does not block this bucket.
This is a review signal, not proof that your approval is the only merge requirement.
Buckets can be collapsed; Initial review starts collapsed. Each user's choices
are saved in the browser. Cards use compact spacing to reduce scrolling.
Section headings separate assigned work from authored PRs. Assigned buckets
are indented beneath their parent heading; the assigned section is hidden when empty.

All authored PRs are shown separately, with assignees, approvers, target branch,
milestone, merge-conflict state and CI status. Pending review threads,
changes requested on the current head, merge conflicts, failed commit statuses or check runs,
and recent questions or mentions are flagged as actions. The page total and tab
indicator count only actionable PRs carrying Updated, including authored PRs,
but exclude initial-review-only PRs. Opening a PR from its card clears Updated
and removes it from the total. First-seen PRs do not carry Updated until a later
change. Bucket counts show all cards in each bucket, regardless of Updated.
Updated is based on new conversation comments, inline comments and reviews by
others, plus the head commit's commit time. Your own comments and reviews do not
trigger it or clear unread activity from others. Metadata-only changes, comment
edits and CI-only transitions do not trigger Updated. Older cached Updated badges
are cleared until a refresh recalculates them using these activity timestamps.
An author's later general comment is treated as a response to earlier review
threads; new thread comments after that response still require attention.
Assigned action descriptions appear under each bucket heading. Hover over other
action labels for their descriptions.

For Zephyr PRs, blocking labels (DNM, DNM (manifest), TSC, Architecture Review,
dev-review, and block: labels) produce a separate Merge blocked badge.
A failed Prevent Merging check with one of these labels is not a test failure.
Other failing checks, including unrecognized failures, still produce CI failed.
Both badges appear when a PR has a merge blocker and a failing build, test, or
compliance check. This does not distinguish code defects from infrastructure
failures, which would require inspecting logs.

The last results are saved in the browser, separately for each user, and shown
immediately on reopening with their update time. Results may be stale until a
refresh completes. The dashboard refreshes when active after 20 minutes, or
immediately when Refresh is clicked. Disconnect removes the saved results.
Saved PR details are accessible to anyone with access to the browser profile or
an extension that can read this site.

These are heuristics, not proof that every comment is answered or that an
approval is needed: GitHub does not provide resolution state for general
conversation comments or identify the exact missing approval. Fine-grained
tokens can read check runs for public repositories without additional permissions.
If the token is denied access to public checks, the dashboard retries that request
without authentication. These fallback requests share GitHub's unauthenticated
limit of 60 REST requests per hour per public IP address. Rate-limit errors are
shown rather than retried anonymously.
Private repositories require **Checks: Read-only** permission; if checks cannot
be read, the dashboard shows a warning and CI is unknown unless a commit status
already indicates failure. Check runs add at least one REST API request per authored
PR per refresh, in addition to the GraphQL requests. The dashboard warns when
review threads are incomplete or a GitHub search is capped at 1,000 results.

## Deployment

GitHub Actions publishes the repository root to GitHub Pages on each push to
`main`. The public site contains no credentials.
