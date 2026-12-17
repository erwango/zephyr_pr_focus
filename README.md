# Zephyr PR focus

A static, browser-only dashboard for open pull requests across all repositories
in the `zephyrproject-rtos` organization. GitHub Pages serves the app; each user
connects with their own read-only GitHub token. The app does not require a fork
or a backend.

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

The app identifies review requests, submitted reviews, head commits, CI status,
review-thread resolution, and direct `@username` conversation mentions. The
fine-grained token does not provide permission to read GitHub Checks, so CI
failure detection is limited to commit statuses and may not include GitHub
Actions check runs.
latest conversation comment from someone else is also surfaced on PRs authored
by the signed-in user. GitHub does not provide explicit reply/resolution state
for general PR conversation comments, so those are only a signal. A `+` on a
thread count means the API returned a partial thread/comment list. A
`REVIEW_REQUIRED` decision does not reveal which person or exact approval count
is still needed; the dashboard flags it only when the signed-in user is assigned
or requested. GitHub search is capped at 1,000 results per query; the dashboard
shows a warning if a search reaches that limit.

## Deployment

GitHub Actions publishes the repository root to GitHub Pages on each push to
`main`. The public site contains no credentials.
