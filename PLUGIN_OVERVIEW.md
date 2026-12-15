A compact snapshot of your YouTrack issues and their GitLab merge requests, without opening a board.

## What you get

- A **YouTrack tasks** icon in the sidebar footer with a red count of the issues that need your attention. Click it for counts by status and the list of those issues.
- A **YouTrack** tab in the thread side panel. It shows GitLab merge requests where you are a reviewer (**Review requests**) and your issues grouped by status (Reopened, In progress, In review, Testing, Awaiting merge, Awaiting release, Released), with time spent in the current status or in review, sorting by duration, and each issue's merge requests on one line: review state, conflicts, unresolved comments, CI, and approvals. Issues that need no testing never land in Testing: they wait in Awaiting merge until their merge requests are merged, then in Awaiting release until YouTrack resolves them.
- **Back to work** on a resolved issue. It moves the issue to a state your YouTrack workflow allows, after you confirm.

## How it works

While bb is open, the plugin refreshes your YouTrack issues and GitLab merge requests about every two minutes (with a 2-minute server cache). A merge request belongs to an issue when its branch name contains the issue id.

## Requirements

- A YouTrack instance URL and permanent token (or `YOUTRACK_TOKEN` in the bb server environment).
- A GitLab instance URL and token with `read_api` scope (or `GITLAB_TOKEN`, or an authenticated `glab` CLI session for that host).