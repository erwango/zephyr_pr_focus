# Zephyr PR focus

A static, browser-only dashboard for open pull requests in `zephyrproject-rtos/zephyr`
and `zephyrproject-rtos/hal_stm32`. GitHub Pages serves the app; each user connects
with their own read-only GitHub token. The app does not require a fork or a backend.

## GitHub access

Create a fine-grained personal access token with access to both repositories and
**Pull requests: Read-only**, **Checks: Read-only**, and **Commit statuses:
Read-only** permissions. Repository metadata is required and is granted
automatically. Enter the token in the dashboard once; it is stored in that
browser's local storage and sent only to `api.github.com`. Use a dedicated,
read-only token and do not connect from a shared browser. **Disconnect** removes
the saved token.

The app identifies review requests, submitted reviews, head commits, CI status,
review-thread resolution, and direct `@username` conversation mentions. The
latest conversation comment from someone else is also surfaced on PRs authored
by the signed-in user. GitHub does not provide explicit reply/resolution state
for general PR conversation comments, so those are only a signal. A `+` on a
thread count means the API returned a partial thread/comment list. A
`REVIEW_REQUIRED` decision does not reveal which person or exact approval count
is still needed; the dashboard flags it only when the signed-in user is assigned
or requested.

## Deployment

GitHub Actions publishes the repository root to GitHub Pages on each push to
`main`. The public site contains no credentials.
