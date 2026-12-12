# Changelog

## Unreleased

- Several GitHub and GitLab instances, e.g. github.com next to a GitHub Enterprise server or several self-managed GitLabs, listed in the plugin settings and edited on pages of their own: URL, API URL (derived from the URL if left blank), access token, webhook secret and a webhook URL per instance. The same repository and number on two instances are two pull requests
- Upgrading: the migration turns the GitHub and GitLab plugin settings into a default instance each (github.com and gitlab.com if they were never changed) and moves the existing pull requests to them. Webhooks sent to `/pull_requests/github/webhook` and `/pull_requests/gitlab/webhook` and the `REDMINE_PR_*` environment variables keep working for the default instances. github.com and gitlab.com URLs are only linked while there is an instance for them: if 1.2 was set up for GitHub Enterprise or a self-managed GitLab, add a github.com or gitlab.com instance to keep linking those. Rolling the migration back deletes the pull requests of the other instances
- Access tokens and webhook secrets are encrypted in the database when Redmine has a `database_cipher_key`, and included in `rake db:encrypt` and `db:decrypt`
- Deleting an instance with pull requests, connections or branches created from issues, or a default instance, has to be confirmed on a page that lists what is removed from Redmine and says that the issues and the pull requests on GitHub or GitLab are not changed
- The issue page names the instance of a pull request when there are several of its provider
- REST API: `instance` (id and name) of a pull request
- Connections of projects (*Project » Settings » Pull requests*): users with *Manage pull request settings* connect their project to a GitHub owner or repository or a GitLab group or project of an instance, with a webhook URL (`/pull_requests/hooks/<key>`), webhook secret (generated and shown once if left blank) and optional access token of its own, and a setup page with the events to enable and links to the webhook and token pages on GitHub or GitLab. A connection's webhook only accepts repositories below its path and only links, fixes and updates issues of its project, optionally also of its subprojects, without the allowed repositories. Subprojects show the connections they inherit read-only
- Access tokens of connections read the pull requests of their repositories for their project and its included subprojects (linking by URL, Refresh, the API and after deliveries to the connection's webhook), the instance's token is used otherwise
- Fixing keywords are applied once per webhook (the instance's and each connection's) and once per issue; pull requests merged before the upgrade count as done for the connections' webhooks too
- What a connection's webhook sends never counts outside the connection's reach: its payload is only stored in pull requests that aren't linked to other projects' issues and whose merge isn't verified, it marks them as unverified, and the first verified details (from the API or an instance webhook) replace all of them, a merged state included; only verified merges stay merged. It only links its issues to a pull request that other projects have linked once its project's token, or else the instance's, could read it. The URL of a pull request is always built from the instance's URL, repository and number
- A connection's webhook whose project has no token reloads a pull request that other projects linked as well with the token of a connection that reaches their issues, so it still sees the pull request change
- Deleting an instance also deletes the connections of projects to it, the confirmation page lists them
- Branches from issues: *Create branch* next to *Link pull request* creates a branch with the access token of a connection of the project, on GitLab together with a draft merge request that is linked to the issue by the user. On GitHub the branch is shown on the issue with a link to open the pull request until a pull request from it is linked, which the webhook does whatever the branch name (also without *Link by branch name*, not for forks, within the webhook's reach); a GitLab branch whose merge request failed is shown with the error. Both can be removed from the issue with ×, also without JavaScript. The repositories of the connections are loaded when the form is opened, the default branch is preselected. The form is one row like the link form; on GitLab its button reads *Create merge request*, its tooltip names the title of the draft merge request. Needs the new permission *Create branches and merge requests* and a connection with a token with write access, users with *Manage pull request settings* see a hint otherwise. A token without write access gets a message that says so, with a link to the connection for those who may change it; the setup page of a connection links to a read-only token and to one with write access for each provider
- Templates for the branch name, title and description in the plugin settings, overridable per project, with variables such as `{{issue.id}}` and `{{issue.subject}}`. Unknown variables are rejected, branch names are made of lowercase words and checked against git's rules (also with empty values), must contain `{{issue.id}}`, which shortening a long name keeps, and new names must not contain `< > " ' &` or a backtick; mentions and references in the values (also `acme/web#12`, `group/project!12`) don't notify or link anyone, `{{issue.url}}` is left empty without a host name
- REST API: `/issues/:issue_id/pull_request_branches` creates, lists and removes branches
- The issue page explains that linking by URL needs allowed repositories also in projects that have connections
- Buttons to copy the webhook URLs and generated secrets; in the instance list the webhook URL stays on one line
- The default instance of a provider can't be unticked, only moved to another instance of the provider
- Deleting an instance deletes its pull requests, their links, activities and branches in a few statements
- Upgrading: run `redmine:plugins:migrate` (new tables and columns for branches, project templates and verified pull requests) and grant the new permission to the roles that should create branches

## 1.2.0

- Bot user setting: the user that authors the journals of the plugin (fixing keywords), instead of Anonymous
- History notes setting: a note on the linked issues when a pull request is opened or ready for review, approved, gets changes requested, merged or closed without merging, once per event
- Status settings for pull requests that are ready for review or merged ("Status when ready for review", "Status on merge"): set on the issues a pull request references with a keyword or in its branch name or was linked to by hand, when the workflow allows the bot user the change. Issues that are only mentioned and closed issues keep their status. Needs the plugin migrations; links made before count as references until the next webhook event of their pull request

## 1.1.1

- Simplified Chinese: open pull requests are shown as 已开启, the opening time as 创建
- Unknown authors start with a capital letter in English, Polish and Russian
- README screenshots in Spanish, Japanese and Simplified Chinese

## 1.1.0

- French, Spanish, Japanese, Simplified Chinese, Polish and Russian translations
- README in Simplified Chinese, Japanese and Spanish

## 1.0.0

First release.

- Link GitHub pull requests and GitLab merge requests to Redmine issues, several per issue and one pull request to several issues
- GitHub-like panel on the issue page: state, author, branches, commits, diff stats, reviewers with their review state, review decision, checks / pipeline, comments and unresolved threads
- Compact list for issues with several pull requests, rows expand to the full details
- Allowed repositories per project: webhooks and manual links only reach projects that list the repository
- Webhooks for GitHub and GitLab: automatic linking from references in title, description and branch name, live updates of state, reviews, comments and checks (reloaded in a background job)
- Fixing keywords (`Fixes #123`) update the issue when the pull request is merged
- REST API to list, link, refresh and unlink pull requests (JSON and XML)
- GitHub Enterprise and self-managed GitLab
- Redmine 5.0 to 7.0, Ruby 2.7 or newer
- Accessible markup (screen reader names, keyboard focus), right-to-left languages, small screens and print
- English and German translations
