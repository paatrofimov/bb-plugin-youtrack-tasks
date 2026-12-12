# bb-plugin-youtrack-tasks

A bb plugin that shows a compact snapshot of the YouTrack issues assigned to you and the GitLab merge requests linked to them.

## What you see

| Where | What |
| --- | --- |
| Sidebar footer, **YouTrack tasks** icon | A red number: how many issues need your attention. |
| The same icon, clicked | Issue counts by status, the issues that need attention, and **Open all**. |
| **YouTrack** tab in a thread's side panel | **To review** (open GitLab MRs assigned to you as reviewer) and all your issues grouped by status, with time in status/review, duration sorting (`⏱`), and each issue's merge requests (state, unresolved comments, CI, approvals). Also reachable via **Open YouTrack tasks** in the command palette. |

An issue needs attention when it is reopened, when its open merge request has conflicts, unresolved comments, or a failed CI run, or when it is released while a merge request is still open.

Resolved issues get a **Back to work** button. It offers only the states the YouTrack workflow allows from the current one, and it changes nothing until you confirm.

## How issues find their merge requests

The plugin reads merge requests created by you (`scope=created_by_me`) updated within the configured lookback window (90 days by default) and links one to an issue when the issue id appears in the source branch, ignoring case (`user/PROJ-123-fix` and `proj-123-fix` both match `PROJ-123`).

## Setup

1. `npm install --include=dev`, then `bb plugin build` and `bb plugin install .`.
2. In the plugin settings, set the YouTrack and GitLab URLs.
3. Tokens: set them in the settings. Without them, the plugin uses `YOUTRACK_TOKEN` and `GITLAB_TOKEN` from the bb server's environment, and for GitLab also the token that `glab` keeps for that host.

The plugin only reads from YouTrack and GitLab, except for **Back to work**, which runs a YouTrack command that changes the state and can add a comment.