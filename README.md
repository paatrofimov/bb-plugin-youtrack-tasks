# bb-plugin-youtrack-tasks

A bb plugin that shows a compact snapshot of the YouTrack issues assigned to you and the GitLab merge requests linked to them.

## What you see

| Where | What |
| --- | --- |
| Sidebar footer, **YouTrack tasks** icon | A red number: how many issues need your attention. |
| The same icon, clicked | Issue counts by status, the issues that need attention, and **Open all**. |
| **YouTrack** tab in a thread's side panel | **Review requests** (open GitLab MRs assigned to you as reviewer) and all your issues grouped by status (issues that need no testing go to **Awaiting merge** while in a testing state, and to **Awaiting release** once all their MRs are merged), with time in status/review, duration sorting (`⏱`), and each issue's merge requests (state, unresolved comments, CI, approvals). Also reachable via **Open YouTrack tasks** in the command palette. |

An issue needs attention when it is reopened, when its open merge request has conflicts, a failed CI run, changes requested by a reviewer, or unresolved comments while no reviewer is reviewing it (first review or re-review after changes), or when it is released while a merge request is still open. Project buttons in the tab show issues of the YouTrack projects you pick (several at once) or of all; the choice also applies to the footer counts and is stored by the bb server, so every thread and window shares it. Review requests are shown for any project. A merge request in **Review requests** needs attention until you approve it or request changes; drafts never do. The rest (approved by you, changes requested by you, drafts) are dimmed and listed last.

Resolved issues get a **Back to work** button. It offers only the states the YouTrack workflow allows from the current one, and it changes nothing until you confirm.

## How issues find their merge requests

The plugin reads merge requests created by you (`scope=created_by_me`) updated within the configured lookback window (90 days by default) and links one to an issue when the issue id appears in the source branch, ignoring case (`user/PROJ-123-fix` and `proj-123-fix` both match `PROJ-123`).

## Setup

1. `npm install --include=dev`, then `bb plugin build` and `bb plugin install .`.
2. In the plugin settings, set the YouTrack and GitLab URLs.
3. Tokens: set them in the settings. Without them, the plugin uses `YOUTRACK_TOKEN` and `GITLAB_TOKEN` from the bb server's environment, and for GitLab also the token that `glab` keeps for that host.

When a request fails, the widget says what to do: a 401 means the token is invalid or expired, a 403 page from a proxy in front of the service usually means the VPN is off, and a request that gets no answer means the service is unreachable.

Tests: `npm test`; type check: `npm run typecheck`.

The plugin only reads from YouTrack and GitLab, except for **Back to work**, which runs a YouTrack command that changes the state and can add a comment.