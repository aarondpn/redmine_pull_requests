# REST API

Requires *Enable REST web service* in *Administration » Settings » API*. Authentication and status codes work like the rest of the Redmine API (`X-Redmine-API-Key` header, `.json` or `.xml`). Reading needs the *View pull requests* permission, all other endpoints need *Manage pull requests*, except for [branches and merge requests](#branches-and-merge-requests).

| Method | Path | |
| --- | --- | --- |
| `GET` | `/issues/:issue_id/pull_requests.json` | Pull requests linked to the issue |
| `GET` | `/issues/:issue_id/pull_requests/:id.json` | One pull request |
| `POST` | `/issues/:issue_id/pull_requests.json` | Link pull/merge requests by URL, returns `201` with the linked pull requests |
| `POST` | `/issues/:issue_id/pull_requests/:id/refresh.json` | Reload from GitHub/GitLab |
| `DELETE` | `/issues/:issue_id/pull_requests/:id.json` | Unlink, returns `204` |

```sh
curl -X POST https://redmine.example.com/issues/123/pull_requests.json \
  -H "X-Redmine-API-Key: $REDMINE_API_KEY" -H "Content-Type: application/json" \
  -d '{"pull_request": {"urls": ["https://github.com/acme/web/pull/42",
                                 "https://gitlab.com/acme/platform/web/-/merge_requests/7"]}}'
```

`{"pull_request": {"url": "..."}}` links a single URL, at most 20 URLs per request. Linking is idempotent. If one of the URLs is invalid, not [allowed in the project](README.md#allowed-repositories) or can't be loaded, nothing is stored and the response is `422` with the reasons. Pull requests are loaded with the access token of a [connection](README.md#connections) of the project (or of a parent project that includes subprojects) that covers the repository, otherwise with the token of the instance (the same for `refresh`):

```json
{"errors": ["acme/secret is not allowed in this project (project settings › Pull requests).", "Could not load acme/web#9999 from GitHub (404 Not Found)."]}
```

A pull request looks like this (shortened):

```json
{
  "id": 1, "provider": "github", "instance": {"id": 1, "name": "GitHub"},
  "repository": "acme/web", "number": 42, "reference": "acme/web#42",
  "url": "https://github.com/acme/web/pull/42", "title": "Add OAuth login with GitHub and Google",
  "state": "open", "status": "open", "draft": false,
  "author": {"login": "octocat", "avatar_url": "https://avatars.githubusercontent.com/u/583231"},
  "head_ref": "feature/oauth-login", "base_ref": "main", "head_sha": "6dcb09b5",
  "commits_count": 7, "additions": 1312, "deletions": 48, "changed_files": 23,
  "review_decision": "approved",
  "reviewers": [{"login": "monalisa", "state": "approved", "avatar_url": "..."}],
  "comments_count": 12, "unresolved_threads_count": 2,
  "checks": {"state": "pending", "total": 4, "passed": 3, "failed": 0, "url": "https://github.com/acme/web/pull/42/checks"},
  "opened_on": "2026-10-17T18:30:54Z", "synced_on": "2026-10-19T18:36:19Z",
  "linked_on": "2026-10-19T18:36:19Z", "linked_by": {"id": 5, "name": "Dana Tester"}, "link_source": "manual"
}
```

Unknown values are `null`, except for `author`, `merged_by`, `checks` and `linked_by`, which are left out when unknown: `merged_by` is only there for merged pull requests, `checks` once checks or a pipeline exist, and `linked_by` for links made by a user (not by a webhook). `merged_on` and `closed_on` are always there and `null` while the pull request is open.

- `provider`: `github` or `gitlab`. `instance`: the GitHub or GitLab instance of the pull request (see [Configuration](README.md#configuration)); the same repository and number on two instances are two pull requests with different `id`s.
- `state`: `open`, `merged` or `closed`. `status` also distinguishes `draft`.
- `review_decision`: `approved`, `changes_requested`, `review_required` or `null`.
- Reviewer `state`: `approved`, `changes_requested`, `commented` or `pending`.
- `checks.state`: `success`, `failure`, `pending` or `neutral`. On GitLab this is the pipeline status, `total`, `passed` and `failed` are `null`.
- `link_source`: `manual` (UI/API) or `webhook`.

## Branches and merge requests

Creating needs the *Create branches and merge requests* permission in the issue's project, listing needs *View pull requests*, removing needs *Create branches and merge requests*. See [Branches and merge requests from issues](README.md#branches-and-merge-requests-from-issues).

| Method | Path | |
| --- | --- | --- |
| `POST` | `/issues/:issue_id/pull_request_branches.json` | Create a branch (GitHub) or a branch and a draft merge request (GitLab), returns `201` |
| `GET` | `/issues/:issue_id/pull_request_branches.json` | Branches created for the issue that have no linked pull request yet |
| `DELETE` | `/issues/:issue_id/pull_request_branches/:id.json` | Remove a branch from the issue (not from GitHub or GitLab), returns `204` |

```sh
curl -X POST https://redmine.example.com/issues/123/pull_request_branches.json \
  -H "X-Redmine-API-Key: $REDMINE_API_KEY" -H "Content-Type: application/json" \
  -d '{"branch": {"repository": "acme/platform/web", "base": "main"}}'
```

- `repository` (required): a repository covered by a [connection](README.md#connections) of the project, or of a parent project that includes subprojects, with an access token. The connections are tried in the order of the access tokens.
- `instance_id`: the instance of the repository, needed only if connections of several instances cover the same path.
- `base`: the branch to start from, the repository's default branch if left out.
- `name`: the branch name, from the [template](README.md#branches-and-merge-requests-from-issues) if left out. A given name is checked, never changed: it must be a valid git branch name without `<`, `>`, `"`, `'`, `&` or `` ` ``.

On GitLab the response is the linked merge request, like the [pull requests](#rest-api) above (`"status": "draft"`, `"link_source": "manual"`). On GitHub it is the branch, with the URL of GitHub's page for a new pull request:

```json
{
  "branch": {
    "id": 4, "provider": "github", "instance": {"id": 1, "name": "GitHub"},
    "repository": "acme/web", "name": "123-export-the-time-report-as-csv", "base": "main",
    "url": "https://github.com/acme/web/compare/main...123-export-the-time-report-as-csv?quick_pull=1&title=...&body=...",
    "branch_url": "https://github.com/acme/web/tree/123-export-the-time-report-as-csv",
    "title": "Feature #123: Export the time report as CSV", "error": null,
    "created_on": "2026-12-10T18:30:54Z", "created_by": {"id": 5, "name": "Dana Tester"}
  }
}
```

`GET` returns `{"branches": [...], "total_count": N}` with the same fields (`created_by` is left out when unknown). A branch is listed until a pull request from it in its repository is linked to the issue. On GitLab, `url` is GitLab's page for a new merge request, and only branches whose merge request failed are listed, with the reason in `error`.

Errors are `422` with the reasons, in the language of the API user, including the message of GitHub or GitLab:

```json
{"errors": ["The branch develop already exists in acme/web (GitHub: 422 Reference already exists)."]}
```

A `403` of GitHub or GitLab (e.g. `insufficient_scope`) is reported as a connection token without write access, and `base` is required for an empty GitLab project, which has no default branch:

```json
{"errors": ["The access token of the connection GitLab: acme/platform/web has no write access to acme/platform/web (GitLab: 403 insufficient_scope: ...). Creating branches needs a token with write access: on GitHub Contents, read and write; on GitLab the api scope and at least the Developer role."]}
```

If GitLab created the branch but not the merge request, the response is `422` as well, and the branch is listed with its `error`.
