<p align="center">
  <img src="docs/logo.svg" alt="redmine_pull_requests logo" width="120" />
</p>

<h1 align="center">Redmine Pull Requests</h1>

<p align="center">
  Link GitHub pull requests and GitLab merge requests to <a href="https://www.redmine.org/">Redmine</a> issues and keep their status in sync.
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

- **Multiple GitHub & GitLab instances** (github.com, gitlab.com, GitHub Enterprise, self-managed GitLab)
- **Live details on issues**: state, author, branches, diff stats, reviewers, CI checks/pipelines, comments, and unresolved threads
- **Manual & automatic linking**: link by URL or automatically via webhooks (`#123`, `Refs #123`, `Fixes #123`, branch names)
- **Issue automation**: apply Redmine fixing keywords on merge, add history notes, and update issue status when ready for review or merged
- **Per-project connections & allow-lists**: isolate webhook secrets, access tokens, and allowed repositories per project
- **Branches from issues**: create branches (and GitLab draft merge requests) directly from issues using configurable templates
- **[REST API](API.md)**, role-based permissions, and 8 languages

![Linking pull requests and expanding the details](docs/demo.gif)

<table>
  <tr>
    <td width="50%"><img src="docs/details.png" alt="Pull request details"></td>
    <td width="50%"><img src="docs/compact.png" alt="Compact list"></td>
  </tr>
</table>

## Installation

Requires Redmine 5.0–7.0 and Ruby 2.7+ (no extra gems).

Extract the [latest release](https://github.com/aarondpn/redmine_pull_requests/releases/latest) into `plugins/redmine_pull_requests` (the directory name must match) and run:

```sh
cd /path/to/redmine
tar xzf redmine_pull_requests-vX.Y.Z.tar.gz -C plugins
bundle exec rake redmine:plugins:migrate RAILS_ENV=production
bundle exec rake assets:precompile RAILS_ENV=production   # Redmine 6.0+
```

Restart Redmine, then:

1. Configure instances and global options in *Administration » Plugins » Pull Requests » Configure*.
2. Grant permissions in *Administration » Roles and permissions*: **View pull requests**, **Manage pull requests**, **Manage pull request settings**, and **Create branches and merge requests**.
3. Enable the **Pull requests** module on each project and configure its [allowed repositories](#allowed-repositories) or [connections](#connections).

**Upgrading:** replace the plugin directory, run `redmine:plugins:migrate` and (Redmine 6.0+) `assets:precompile`, then restart. See [CHANGELOG.md](CHANGELOG.md).

**Uninstalling:**

```sh
bundle exec rake redmine:plugins:migrate NAME=redmine_pull_requests VERSION=0 RAILS_ENV=production
rm -r plugins/redmine_pull_requests
```

## Configuration

### Instances

Manage GitHub and GitLab servers in *Administration » Plugins » Pull Requests » Configure* (defaults to `github.com` and `gitlab.com`):

| Field | Description |
| --- | --- |
| Name | Label shown on issues when multiple instances of the same provider exist. |
| URL / API URL | Web root and API base (API URL is derived from URL if left blank). Must be unique per instance. |
| Access token | Used for private repositories and background detail refreshes. |
| Webhook secret | Required to enable the instance's webhook. |
| Default instance | One per provider. Receives legacy 1.2 webhook URLs and `REDMINE_PR_<PROVIDER>_TOKEN` / `REDMINE_PR_<PROVIDER>_WEBHOOK_SECRET` environment variables (which override stored values). |

Stored tokens and secrets are never rendered back, are filtered from logs, and are encrypted when `database_cipher_key` is set (`rake db:encrypt` / `db:decrypt` supported).

### Issue updates

Optional settings under *Issue updates* (off by default):

- **Bot user**: author of plugin journals (falls back to *Anonymous*). Give it a dedicated non-admin role whose workflow allows only the target status transitions.
- **History notes**: posts a note when a PR is opened/ready, reviewed, merged, or closed.
- **Status when ready for review / on merge**: updates referenced (non-mention, non-closed) issues when allowed by the bot user's workflow. Merge status waits until the last open PR on the issue is merged or closed and defers to fixing keywords.

### Access tokens

Instance tokens are read-only; write access is only used on [project connections](#connections) for creating branches.

- **GitHub (classic)**: `repo` for private repos (none for public).
- **GitHub (fine-grained)**: *Pull requests* and *Commit statuses* (read-only); add *Contents* (read & write) for creating branches. *(Fine-grained tokens cannot read check runs on private repos.)*
- **GitLab**: `read_api` for reading; `api` (with at least *Developer* role) for creating branches and merge requests.

### Allowed repositories

Set in *Project » Settings » Pull requests* (one pattern per line, case-insensitive, `#` comments, not inherited by subprojects):

- `acme/web` — exact repository (both providers)
- `acme/*` — all repositories under `acme` (one level)
- `acme/**` — GitLab group `acme` including subgroups
- `github:acme/web`, `gitlab:acme/**` — restrict to one provider

Manual URL links, REST API links, and instance webhooks only reach projects whose allow-list matches the repository.

### Connections

In *Project » Settings » Pull requests*, project managers can connect a project directly to a GitHub owner/repository or GitLab group/project on any configured instance:

| Field | Description |
| --- | --- |
| Instance | Configured GitHub or GitLab instance (cannot be changed after creation). |
| Path | GitHub `owner` or `owner/repo`; GitLab `group`, `group/subgroup`, or `group/project`. |
| Include subprojects | Extends the connection (webhook and token) to active subprojects with the module enabled. |
| Access token | Optional token used instead of the instance token for covered repositories (required to create branches). For private repositories the instance token can't read, give every connected project its own: details loaded with one project's token are not shown to projects that couldn't read the pull request themselves. |
| Webhook secret | Auto-generated and shown once if left blank. |

- Each connection gets its own webhook URL (`/pull_requests/hooks/<key>`), setup guide, and prefilled GitHub/GitLab token links.
- Connection webhooks only accept repositories under their `path`, only link/fix/update issues in their own project (and included subprojects) without needing an allow-list, and never overwrite verified or cross-project PR details.
- Linking by URL still requires [allowed repositories](#allowed-repositories).

### Branches and merge requests from issues

Users with **Create branches and merge requests** see *Create branch* on issues when the project (or an including parent) has a connection with an access token:

- **GitHub**: creates the branch and shows an *Open pull request* link prefilled with title and description; once a PR is opened from that branch, webhooks link it automatically.
- **GitLab**: creates the branch and a draft merge request, linked to the issue immediately.

Branch name, title, and description use templates configured globally in plugin settings or overridden per project:

| Template | Default |
| --- | --- |
| Branch name | `{{issue.id}}-{{issue.subject}}` *(must include `{{issue.id}}`; slugified and shortened to 60 chars)* |
| Title | `{{issue.tracker}} #{{issue.id}}: {{issue.subject}}` |
| Description | `Refs #{{issue.id}}` + `{{issue.url}}` |

Available variables: `{{issue.id}}`, `{{issue.subject}}`, `{{issue.tracker}}`, `{{issue.status}}`, `{{issue.priority}}`, `{{issue.author}}`, `{{issue.assignee}}`, `{{issue.url}}`, `{{project.name}}`, `{{project.identifier}}`, `{{user.name}}`, `{{user.login}}`.

### Webhooks

| | GitHub | GitLab |
| --- | --- | --- |
| URL | Instance (`/pull_requests/webhooks/<key>`) or connection (`/pull_requests/hooks/<key>`) | Same |
| Content type | `application/json` | – |
| Secret | Webhook secret (`X-Hub-Signature-256`) | Secret token (`X-Gitlab-Token`) |
| Required events | *Pull requests* | *Merge request events* |
| Optional events | *Pull request reviews*, *Pull request review comments*, *Pull request review threads*, *Issue comments*, *Check runs*, *Check suites*, *Statuses* | *Comments*, *Pipeline events* |

Legacy v1.2 URLs (`/pull_requests/github/webhook`, `/pull_requests/gitlab/webhook`) continue to route to each provider's default instance. When an access token is configured, reviews and checks are refreshed asynchronously via ActiveJob.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Icons by [GitHub Octicons](https://github.com/primer/octicons) (MIT) and [Simple Icons](https://simpleicons.org) (CC0).
