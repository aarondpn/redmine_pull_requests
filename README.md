<p align="center">
  <img src="docs/logo.svg" alt="redmine_pull_requests logo" width="120" />
</p>

<h1 align="center">Redmine Pull Requests</h1>

<p align="center">
  Link GitHub pull requests and GitLab merge requests to <a href="https://www.redmine.org/">Redmine</a> issues and see their state, reviews and checks right on the issue page.
</p>

<p align="center">
  <b>English</b> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.es.md">Español</a>
</p>

<p align="center">
  <a href="https://github.com/aarondpn/redmine_pull_requests/actions/workflows/e2e.yml"><img src="https://img.shields.io/github/actions/workflow/status/aarondpn/redmine_pull_requests/e2e.yml?style=for-the-badge&logo=githubactions&logoColor=white&label=E2E" alt="E2E"></a>
  <a href="https://github.com/aarondpn/redmine_pull_requests/releases/latest"><img src="https://img.shields.io/github/v/release/aarondpn/redmine_pull_requests?style=for-the-badge&logo=github&logoColor=white" alt="Release"></a>
  <a href="https://www.ruby-lang.org/"><img src="https://img.shields.io/badge/Ruby-2.7%2B-CC342D?style=for-the-badge&logo=ruby&logoColor=white" alt="Ruby 2.7+"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge&logo=opensourceinitiative&logoColor=white" alt="License"></a>
</p>

<p align="center">
  <a href="https://www.redmine.org/projects/redmine/wiki/changelog"><img src="https://img.shields.io/badge/Redmine-5.0%20%E2%80%93%207.0-B32024?style=for-the-badge&logo=redmine&logoColor=white" alt="Redmine 5.0 – 7.0"></a>
</p>

<p align="center">
  <a href="#installation">Installation</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#webhooks">Webhooks</a> ·
  <a href="API.md">REST API</a>
</p>

![Pull requests on a Redmine issue](docs/hero.png)

## Features

- **GitHub and GitLab** side by side, including GitHub Enterprise, self-managed GitLab and subgroups, and as many instances of each as you need
- **Many-to-many**: several pull requests per issue, one pull request on several issues
- **Live details**: state, author, branches, diff stats, reviewers and review decision, CI checks or pipeline, comments and unresolved threads
- **Link by URL** or automatically via **webhooks** from `#123` in the title, description or branch name
- **Fixing keywords**: merging a pull request that says `Fixes #123` resolves the issue, like a commit would
- **Optional issue updates**: history notes when a pull request is ready for review, reviewed, merged or closed, and status changes when it is ready for review or merged
- **Allowed repositories per project**, so links only reach projects that trust a repository
- **Connections per project**: project managers connect their project to a GitHub owner or repository or a GitLab group or project, with a webhook and access token of its own that only reach the project (and, if they choose, its subprojects)
- **Branches from issues**: create a branch for an issue, on GitLab together with a draft merge request linked to the issue, with branch names, titles and descriptions from templates
- **[REST API](API.md)**, permissions per role, translated into 8 languages

![Linking pull requests and expanding the details](docs/demo.gif)

<table>
  <tr>
    <td width="50%"><img src="docs/details.png" alt="A pull request with reviewers, review decision, checks, comments and unresolved threads"></td>
    <td width="50%"><img src="docs/compact.png" alt="Compact list with GitHub pull requests and a GitLab merge request"></td>
  </tr>
</table>

## Installation

Redmine 5.0 to 7.0 (tested in CI against 5.1, 6.1 and 7.0), Ruby 2.7 or newer, no additional gems.

Extract the [latest release](https://github.com/aarondpn/redmine_pull_requests/releases/latest) into Redmine's `plugins` directory (or clone it there as `redmine_pull_requests`) and run the migrations:

```sh
cd /path/to/redmine
tar xzf redmine_pull_requests-vX.Y.Z.tar.gz -C plugins
# or: git clone https://github.com/aarondpn/redmine_pull_requests.git plugins/redmine_pull_requests
bundle exec rake redmine:plugins:migrate RAILS_ENV=production
bundle exec rake assets:precompile RAILS_ENV=production   # Redmine 6.0 and newer
```

The plugin directory must be named `redmine_pull_requests` (the release archives already contain it). On Redmine 6.0+, skipping `assets:precompile` leaves the panel unstyled and its rows can't be expanded. Restart Redmine, then:

1. Configure the plugin in *Administration » Plugins » Pull Requests » Configure*.
2. Grant **View pull requests**, **Manage pull requests**, **Manage pull request settings** and, for [branches from issues](#branches-and-merge-requests-from-issues), **Create branches and merge requests** to your roles in *Administration » Roles and permissions*.
3. Enable the **Pull requests** module in a project and list its [allowed repositories](#allowed-repositories) or set up a [connection](#connections). Until then nothing can be linked there.

Release archives come with a [build provenance attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations): `gh attestation verify redmine_pull_requests-vX.Y.Z.tar.gz -R aarondpn/redmine_pull_requests`.

**Upgrading**: replace the plugin directory (or `git pull`), run `redmine:plugins:migrate` and (Redmine 6.0+) `assets:precompile` as above and restart. See the [changelog](CHANGELOG.md) for version-specific steps.

### Uninstalling

```sh
bundle exec rake redmine:plugins:migrate NAME=redmine_pull_requests VERSION=0 RAILS_ENV=production
rm -r plugins/redmine_pull_requests
```

This drops the plugin's tables. Restart Redmine afterwards. To also remove the module entries, settings and published assets that Redmine keeps:

```sh
bundle exec rails runner -e production "EnabledModule.where(name: 'pull_requests').delete_all; Setting.where(name: 'plugin_redmine_pull_requests').delete_all"
rm -rf public/plugin_assets/redmine_pull_requests public/assets/plugin_assets/redmine_pull_requests
```

## Configuration

The GitHub and GitLab servers are *instances*, listed at the top of the plugin settings. A new installation starts with github.com and gitlab.com, an upgrade from 1.2 turns the GitHub and GitLab settings into these two. Add an instance for each GitHub Enterprise server or self-managed GitLab (*New GitHub instance*, *New GitLab instance*) and delete the ones you don't use:

| Setting | Description |
| --- | --- |
| Name | Shown on the issue page when there are several instances of a provider, e.g. *GitHub Enterprise*. |
| URL / API URL | GitHub: `https://github.com`, `https://api.github.com` (Enterprise: `https://github.example.com/api/v3`). GitLab: `https://gitlab.com`, `https://gitlab.com/api/v4`, self-managed also under a path. The API URL is derived from the URL if left blank. A pasted pull request URL belongs to the instance whose URL it starts with, so two instances can't have the same URL, and github.com or gitlab.com URLs are only accepted while there is an instance for them. |
| Access token | Needed for private repositories and to update reviews and checks from webhooks. |
| Webhook secret | Required for the instance's [webhook](#webhooks). |
| Default instance | One per provider. It can't be unticked, only moved by making another instance of the provider the default. Also receives the webhooks sent to the URLs of version 1.2 (`/pull_requests/github/webhook`, `/pull_requests/gitlab/webhook`) and uses the environment variables `REDMINE_PR_GITHUB_TOKEN` / `REDMINE_PR_GITLAB_TOKEN` and `REDMINE_PR_GITHUB_WEBHOOK_SECRET` / `REDMINE_PR_GITLAB_WEBHOOK_SECRET`, which take precedence over its stored values. |

Stored tokens and secrets are never shown and are filtered from the log; leave a field blank to keep it or tick *Remove* to clear it. With a `database_cipher_key` in `config/configuration.yml` they are encrypted in the database like repository passwords, `rake db:encrypt` and `rake db:decrypt` include them. Environment variables keep them out of the database altogether. Deleting an instance deletes its pull requests and their links to issues and activities, the connections of projects to it and the branches created from issues on it, with one statement per table in one transaction, in Redmine only: the issues and the pull requests and branches on GitHub or GitLab are not changed. If it has any of these, or is a default instance, the deletion has to be confirmed on a page that lists what is removed.

Further options: link plain `#123` references (otherwise only `refs #123`, `fixes #123`), link by branch name (`123-login`, `feature/123-login`, `issue-123`; pull requests from [branches created from an issue](#branches-and-merge-requests-from-issues) are linked whatever their name) and apply Redmine's fixing keywords on merge.

### Issue updates

Optional, off by default, in the *Issue updates* section of the plugin settings:

| Setting | Description |
| --- | --- |
| Bot user | Author of the journals the plugin writes, e.g. for fixing keywords. Anonymous if not set or locked. Use a dedicated account, e.g. without email notifications. |
| History notes | A note on the linked issues when a pull request is opened or ready for review, approved, gets changes requested (with the start of the review), merged (target branch and commit) or closed without merging. Once per event, also when a webhook is redelivered. Approvals and change requests need the GitHub event *Pull request reviews*; GitLab only sends approvals. |
| Status when ready for review, status on merge | Set when a pull request is opened or reopened (not as a draft) or marked ready for review, and when it is merged, on the issues it references with a keyword (`refs #123`, `fixes #123`) or in its branch name and on issues it was linked to by hand. Issues it only mentions (`#123` without a keyword, the URL of the issue) and closed issues keep their status. On merge, an issue whose status is set by a fixing keyword keeps that status, and an issue that another open pull request (also a draft) references is left alone until the last of them is merged or closed. Needs a bot user: the status only changes if the issue's workflow allows the bot user that change, otherwise the status stays as it is. Add the bot user to the projects with a role of its own whose workflow allows just these changes, and don't make it an administrator: administrators may make every transition of any role. |

### Access tokens

The instance tokens only read from GitHub and GitLab. Only the tokens of [connections](#connections) write, to [create branches and merge requests](#branches-and-merge-requests-from-issues).

- **GitHub, classic token**: `repo` scope for private repositories, none for public ones.
- **GitHub, fine-grained token**: *Pull requests* and *Commit statuses*, read-only. These can't load check runs (e.g. GitHub Actions) on private repositories; use a classic token if you need them.
- **GitLab**: personal, group or project token with `read_api`.

Without a token GitHub allows only 60 requests per hour. Unresolved threads on GitHub always need a token (GraphQL). Details a token can't load (reviews, checks, threads, GitLab commit counts) are left out and the error is logged, so check the token first when checks don't show up.

### Allowed repositories

In *Project » Settings » Pull requests*, one pattern per line, case-insensitive, lines starting with `#` are ignored:

- `acme/web`: this repository, on GitHub and GitLab
- `acme/*`: all repositories of `acme` (one level)
- `acme/**`: the GitLab group `acme`, including subgroups
- `github:acme/web`, `gitlab:acme/**`: one provider only

A pattern applies to all instances of its provider: `github:acme/web` allows `acme/web` on github.com as well as on a GitHub Enterprise server. Webhooks, manual links, fixing keywords and the API only reach issues in projects that allow the repository, which protects against untrusted repositories such as forks. Subprojects don't inherit the list.

> [!IMPORTANT]
> *Manage pull requests* lets a user load any pull request of the allowed repositories with the token of the instance (or of a [connection](#connections) of the project), and *Manage pull request settings* decides which repositories those are. Limit the instance tokens to the repositories that belong in Redmine. The allow-list relies on the webhook secrets of the instances: whoever knows one can send events for any repository of that instance and reach every project that allows it, so treat them like passwords and only add the instance webhooks to repositories and organizations whose admins you trust. Where projects set up their own connections, you don't need to share the instance secrets at all: leave them empty and the instance webhooks are switched off. A connection's secret only reaches its own project, see [security](#security-of-connections).

### Connections

Instead of (or next to) the instance webhooks and the allowed repositories, a project can be connected to an owner, group or repository directly. The administrators only define the [instances](#configuration); in *Project » Settings » Pull requests*, users with *Manage pull request settings* add *Connections*:

| Setting | Description |
| --- | --- |
| Instance | One of the instances defined by the administrators, can't be changed later. |
| Path | GitHub: an owner (organization or user), e.g. `acme`, or a repository, `acme/web`. GitLab: a group, subgroup or project, e.g. `acme/platform`. A project can connect a path once per instance, several projects can connect the same path. |
| Include subprojects | The connection also covers the subprojects of the project at any depth that are active and have the module enabled. |
| Access token | Optional, reads the pull requests of the connection's repositories for the project instead of the token of the instance. |
| Webhook secret | Left blank, a random secret is generated and shown once after saving. It can be replaced or generated anew, but is never shown again. |

A connection covers the repositories of its path and below it, by whole path segments and case-insensitive: `acme` covers `acme/web` and, on GitLab, `acme/platform/web`, but not `acme-other/web`; `acme/web` on GitHub covers only that repository.

Each connection has a webhook of its own, `https://redmine.example.com/pull_requests/hooks/<key>`. Its page in the project settings shows how to set it up: the webhook URL, the content type, the events to select (as in the [webhook table](#webhooks)) and links to the pages where the webhook is added (GitHub organization or repository, GitLab group or project) and where a token is created, with the permissions it needs. There are two prefilled links per provider, with name, owner and permissions (GitHub fine-grained token) or scopes (GitLab personal access token): a *read-only token*, enough to link and refresh pull requests, and a *token with write access* that also [creates branches and merge requests](#branches-and-merge-requests-from-issues) (GitHub: *Contents*, read and write, in addition to *Pull requests* and *Commit statuses*, read-only; GitLab: `api` instead of `read_api`, and at least the *Developer* role). Classic GitHub tokens (`repo`) and GitLab group and project access tokens are linked as well, without prefilled values.

A delivery to a project webhook

- is rejected if the signature or token doesn't match the connection's secret (`401`), if its repository is not covered by the connection or if the project is not active or has the module disabled (`403`, with the reason in the JSON response),
- links, fixes (fixing keywords) and updates (history notes, status) only issues of the connection's project and, with *Include subprojects*, of its subprojects, whatever their allowed repositories say: the connection is the trust. Issues of other projects are ignored even if they allow the repository,
- only refreshes pull requests that are linked to these issues.

Links that a pull request got elsewhere (by an instance webhook, by hand, by another project's connection) stay, and are kept up to date by the webhook that reaches them. Whoever knows a connection's secret can send any payload, so what a project webhook sends never counts outside the connection's reach:

- Its payload isn't stored in a pull request that is also linked to issues of other projects, or whose merge came from the API or an instance webhook: the pull request is reloaded from the API instead, with the connection's token chain (see below), else with the token of a connection that reaches the other linked issues, else with the instance's token.
- A pull request it creates or updates is marked as unverified. The first verified details, from the API (linking by URL, *Refresh*, the refresh after a delivery, a merge request created from an issue) or from an instance webhook, replace all its details, including a merged state; only a verified merge stays merged when a later delivery says otherwise.
- It only links its issues to a pull request that is linked to issues of other projects after the token of the connection's project, or failing that the instance's token, could read the pull request; otherwise nothing is linked.
- The URL of a pull request is always built from the instance's URL, the repository and the number, never taken from a payload.

Fixing keywords are applied once per webhook and once per issue. Pull requests merged before the upgrade from 1.2 count as done for the project webhooks as well, since the instance webhook applied their keywords then.

**Access tokens of connections.** When the plugin reads a pull request for a project (linking by URL, *Refresh*, the API) or after a delivery to a project webhook, it uses the token of a connection that covers the repository, otherwise the instance's token. The connection of the webhook comes first, then the project's own connections, then those of its parent projects that include subprojects, the nearest parent first; within one project the most specific path (`acme/platform` before `acme`), then the oldest connection. Only connections with a token count, and a project never uses the connections of projects that aren't its parents. Instance webhooks keep using the instance's token.

Linking by URL still needs the [allowed repositories](#allowed-repositories): a connection doesn't allow manual links by itself, and the issue page says so to projects that have connections but no allowed repositories. Subprojects that a connection includes show it read-only in their own settings, with the project it comes from, but without its token, secret or webhook URL.

#### Security of connections

| | Instance webhook secret | Connection webhook secret |
| --- | --- | --- |
| Who knows it | Administrators, and whoever adds the instance webhook on GitHub or GitLab | The project's managers, and whoever adds the connection's webhook |
| Repositories it can send events for | Any repository of the instance | The repositories below the connection's path |
| Issues it can link, fix and update | Issues of every project that allows the repository | Issues of the connection's project, with *Include subprojects* also of its subprojects |
| Pull requests it can change | Any pull request of the instance | Pull requests linked only to issues it reaches, as unverified details that the next verified source replaces; the others are reloaded from the API and only linked to its issues once its project's token or the instance's could read them |

The path of a connection is not verified with GitHub or GitLab: whoever knows its secret can send events for any repository below the path, but they only ever reach the connection's project. Tokens and secrets of connections are encrypted (`rake db:encrypt`, `db:decrypt`), filtered from the log and never shown, like those of the instances. Only users with *Manage pull request settings* in the project (and administrators) see and change its connections. Deleting a project or an instance deletes its connections.

### Branches and merge requests from issues

Users with *Create branches and merge requests* in the issue's project find *Create branch* next to *Link pull request* on the issue page. It needs a [connection](#connections) of the project (or one of a parent project that includes subprojects) **with an access token with write access**; the instance tokens are never used to write. Without a connection with an access token the action is hidden, and users with *Manage pull request settings* see a hint with a link to the connections instead. Whether a token may write can't be told in advance for every kind of token, so the action is also shown for read-only tokens: creating the branch then fails with a message that the connection's token has no write access (any `403` of GitHub or GitLab, e.g. *Resource not accessible by personal access token* or *insufficient_scope*), and users who may manage the project's settings get a link to the connection to change its token. The same message is shown when the repositories or branches can't be listed for that reason.

The form loads the repositories of the connections when it is opened: the repositories of a GitHub owner (organization, or user if the owner is no organization) or the projects of a GitLab group including subgroups, without archived ones and those the token can't push to, at most 500 per connection, cached for 5 minutes. A connection to a single repository or project offers just that. The default branch is preselected as base, the other branches are suggested; the branch name comes from the template and can be changed. Repository, base branch and branch name are one row like the form for linking pull requests. The button says what is created, *Create branch* (GitHub) or *Create merge request* (GitLab), and its tooltip explains it, with the title of the merge request.

- **GitHub**: creates the branch. A pull request needs at least one commit, so the branch is shown on the issue as *No pull request yet* with a link to GitHub's page for a new pull request, title and description filled in. The branch stays on the issue until a pull request from it in that repository is linked (by the webhook or by hand) or it is removed with ×, which doesn't delete it on GitHub. The webhook links a pull request whose head branch is such a branch (same instance and repository, not from a fork) to its issue whatever the branch name, as a link by the user who created the branch, also with *Link by branch name* switched off. Like any other link only within the webhook's reach: a project webhook only for issues of its connection's projects, an instance webhook only for issues of projects that [allow](#allowed-repositories) the repository (a branch created with a connection's token doesn't make the instance webhook trust the repository).
- **GitLab**: creates the branch and a draft merge request (`Draft:` before the title) and links it to the issue as a manual link by the user. If the merge request fails after the branch was created, the branch is shown on the issue with the error and a link to GitLab's page for a new merge request.

The repository, base branch and branch name are checked on the server: the repository must be covered by a connection of the project with a token (the first one in the order of the [access tokens](#connections)), the names must be valid git branch names, and new branch names must not contain `<`, `>`, `"`, `'`, `&` or `` ` ``. A name typed by the user is never changed, only rejected. Errors of GitHub and GitLab (the branch exists, missing permissions, a protected branch) are shown in the form with the message of the provider; an empty GitLab project, which has no default branch, needs a base branch to be entered. Without JavaScript the form is a page of its own, and choosing another repository there resets the base branch to that repository's default when the form comes back with an error. Closed issues can have branches too. No [history note](#issue-updates) is written: a draft merge request isn't *ready for review*, a note follows when it is.

**Templates.** Branch name, title and description come from templates in the plugin settings, which a project can override in *Project » Settings » Pull requests* (subprojects don't inherit them). Blank fields use the next level, the defaults are:

| Template | Default |
| --- | --- |
| Branch name | `{{issue.id}}-{{issue.subject}}` |
| Title | `{{issue.tracker}} #{{issue.id}}: {{issue.subject}}` |
| Description | `Refs #{{issue.id}}`, an empty line and `{{issue.url}}` (the first of Redmine's referencing keywords) |

Variables: `{{issue.id}}`, `{{issue.subject}}`, `{{issue.tracker}}`, `{{issue.status}}`, `{{issue.priority}}`, `{{issue.author}}`, `{{issue.assignee}}`, `{{issue.url}}`, `{{project.name}}`, `{{project.identifier}}`, `{{user.name}}` and `{{user.login}}` (the user who creates the branch). They are replaced as plain text, nothing else is evaluated, and templates with unknown variables can't be saved. In branch names each value becomes lowercase words joined by hyphens (`Größe der Übersicht` → `grosse-der-ubersicht`, other scripts are left out). Names longer than 60 characters are shortened by shortening the longest values first, at a hyphen where possible, so `{{issue.id}}` always stays; a branch name template must contain `{{issue.id}}` and is also checked with empty values (as a subject in another script gives), so `{{issue.id}}.{{issue.subject}}` is rejected. Pull requests from branches created here are linked to their issue whatever the name, see above; for other branches the [branch name rule](#configuration) applies (`123-login`, not `123-2fa`). In titles and descriptions, `@mentions`, `#123` and `!123` in the values (e.g. the subject), also those of other repositories like `acme/web#12` or `group/project!12`, are neutralized with an invisible character so they don't notify or link anyone. Without a *Host name and path* in *Administration » Settings » General*, `{{issue.url}}` is empty and the blank lines it leaves are collapsed.

The [REST API](API.md#branches-and-merge-requests) can create branches as well.

### Webhooks

| | GitHub | GitLab |
| --- | --- | --- |
| URL | *Webhook URL* of the instance, e.g. `https://redmine.example.com/pull_requests/webhooks/3f9c0d…` | *Webhook URL* of the instance |
| Content type | `application/json` | – |
| Secret | Webhook secret of the instance | *Secret token*: webhook secret of the instance |
| Required events | *Pull requests* | *Merge request events* |
| Optional events, to keep reviews and checks up to date | *Pull request reviews*, *Pull request review comments*, *Pull request review threads*, *Issue comments*, *Check runs*, *Check suites*, *Statuses* | *Comments*, *Pipeline events* |

The plugin settings list the webhook URL of each instance with a button to copy it, a [connection](#connections) has a webhook URL of its own. Webhooks set up with version 1.2 (`https://redmine.example.com/pull_requests/github/webhook`, `…/gitlab/webhook`) keep working, they reach the default instance of the provider. Add the webhook to a repository or organization on GitHub, a project or (Premium and Ultimate) group on GitLab under *Settings » Webhooks*. Issues are linked when a pull request is opened, edited, reopened or marked ready, also by full issue URL if it matches *Host name and path* in *Administration » Settings » General*. Links you remove by hand are not re-added. Fixing keywords are applied once per webhook and once per issue on merge, recorded as the configured bot user (or *Anonymous* if none is set).

Since payloads lack reviews and checks, the plugin reloads them from the API in a background job (ActiveJob, inside the Redmine process unless another queue adapter is configured) when a token is configured; without a token, use *Refresh*.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for running the tests and releasing, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## License

[MIT](LICENSE). Icons are [GitHub Octicons](https://github.com/primer/octicons) (MIT) and the GitLab logo from [Simple Icons](https://simpleicons.org) (CC0).
