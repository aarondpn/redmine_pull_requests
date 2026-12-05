# Changelog

## Unreleased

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
