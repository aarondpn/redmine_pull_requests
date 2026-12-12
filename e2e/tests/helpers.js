import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'

export const ADMIN_API_KEY = 'e2e0000000000000000000000000000000000000'
export const API_KEYS = {
  admin: ADMIN_API_KEY,
  dev: 'e2e1000000000000000000000000000000000000',
  reporter: 'e2e2000000000000000000000000000000000000',
  manager: 'e2e3000000000000000000000000000000000000',
}
export const WEBHOOK_SECRET = 'e2e-webhook-secret'
export const GITLAB_WEBHOOK_SECRET = 'e2e-gitlab-secret'
// A second GitHub instance, served by the mock API under /ghe (see mock-api/server.mjs)
export const GHE = {
  name: 'GitHub Enterprise',
  webUrl: 'https://github.example.com',
  apiUrl: 'http://mock-api:4010/ghe/api/v3',
  token: 'e2e-ghe-token',
  secret: 'e2e-ghe-secret',
}
export const MOCK_API_URL = process.env.MOCK_API_URL || 'http://localhost:4010'

export const USERS = {
  admin: { login: 'admin', password: 'admin12345' },
  dev: { login: 'dev', password: 'password123' },
  reporter: { login: 'reporter', password: 'password123' },
  manager: { login: 'manager', password: 'password123' },
}

// Pull request numbers that are new on every run, e.g. for merges (fixing
// keywords are only applied once per pull request)
let lastNumber = 0
export function uniqueNumber() {
  lastNumber = Math.max(lastNumber + 1, Math.floor(Date.now() / 100) % 1_000_000_000)
  return lastNumber
}

// Reloads the page until the assertion passes, e.g. after a webhook queued
// a refresh in the background
export async function reloadUntil(page, assertion, timeout = 15_000) {
  await expect(async () => {
    await page.reload()
    await assertion()
  }).toPass({ timeout, intervals: [250, 500, 1000] })
}

export async function login(page, user = USERS.admin) {
  await page.goto('/login')
  await page.locator('#username').fill(user.login)
  await page.locator('#password').fill(user.password)
  await page.locator('#login-submit').click()
  await expect(page).not.toHaveURL(/\/login/)
}

export async function createIssue(request, { project = 'acme', subject, description = '', status } = {}) {
  const response = await request.post('/issues.json', {
    headers: { 'X-Redmine-API-Key': ADMIN_API_KEY },
    data: { issue: { project_id: project, subject: subject || `E2E issue ${Date.now()}`, description } },
  })
  expect(response.status()).toBe(201)
  const issue = (await response.json()).issue
  if (status) await setIssueStatus(request, issue.id, status)
  return issue
}

// Changes the status as admin (adds a journal)
export async function setIssueStatus(request, id, status) {
  const headers = { 'X-Redmine-API-Key': ADMIN_API_KEY }
  const { issue_statuses: statuses } = await (await request.get('/issue_statuses.json', { headers })).json()
  const found = statuses.find((s) => s.name === status)
  if (!found) throw new Error(`no issue status named ${status}`)
  const response = await request.put(`/issues/${id}.json`, { headers, data: { issue: { status_id: found.id } } })
  expect(response.ok()).toBeTruthy()
}

export async function getIssue(request, id, params = {}) {
  const query = new URLSearchParams(params).toString()
  const response = await request.get(`/issues/${id}.json${query ? `?${query}` : ''}`, { headers: { 'X-Redmine-API-Key': ADMIN_API_KEY } })
  expect(response.ok()).toBeTruthy()
  return (await response.json()).issue
}

export async function getJournals(request, id) {
  return (await getIssue(request, id, { include: 'journals' })).journals
}

// Changes plugin settings in the form, e.g. { bot_user_id: 'Robo Tester' }:
// select options by label, checkboxes by boolean. Needs a logged in admin.
export async function setPluginSettings(page, settings) {
  await page.goto('/settings/plugin/redmine_pull_requests')
  for (const [name, value] of Object.entries(settings)) {
    const field = page.locator(`#settings_${name}`)
    if (typeof value === 'boolean') await field.setChecked(value)
    else await field.selectOption({ label: value })
  }
  await page.getByRole('button', { name: 'Apply' }).click()
  await expect(page.locator('#flash_notice')).toBeVisible()
}

// The row of an instance in the plugin settings
export function instanceRow(page, name) {
  return page.locator('#pull-request-instances tr', { has: page.getByRole('link', { name, exact: true }) })
}

// Adds a GitHub or GitLab instance in the plugin settings, returns its id and
// the path of its webhook URL. Needs a logged in admin.
export async function createInstance(page, provider, { name, webUrl, apiUrl = '', token = '', secret = '', isDefault = false }) {
  await page.goto('/settings/plugin/redmine_pull_requests')
  await page.getByRole('link', { name: `New ${provider === 'gitlab' ? 'GitLab' : 'GitHub'} instance` }).click()
  await page.locator('#pull_request_instance_name').fill(name)
  await page.locator('#pull_request_instance_web_url').fill(webUrl)
  await page.locator('#pull_request_instance_api_url').fill(apiUrl)
  await page.locator('#pull_request_instance_token').fill(token)
  await page.locator('#pull_request_instance_webhook_secret').fill(secret)
  if (isDefault) await page.locator('#pull_request_instance_is_default').check()
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('#flash_notice')).toHaveText('Successful creation.')
  const row = instanceRow(page, name)
  const id = (await row.getAttribute('id')).replace('pull-request-instance-', '')
  const webhook = new URL(await row.locator('.pr-webhook-url').textContent()).pathname
  return { id, webhook }
}

// Deletes an instance in the plugin settings, also when that has to be
// confirmed on a page of its own. Needs a logged in admin.
export async function deleteInstance(page, name) {
  await page.goto('/settings/plugin/redmine_pull_requests')
  const row = instanceRow(page, name)
  if (!(await row.count())) return
  page.once('dialog', (dialog) => dialog.accept())
  await row.getByRole('link', { name: 'Delete' }).click()
  const confirm = page.locator('#pull-request-instance-destroy')
  await expect(confirm.or(page.locator('#flash_notice'))).toBeVisible()
  if (await confirm.isVisible()) {
    await confirm.getByRole('checkbox').check()
    await confirm.getByRole('button', { name: 'Delete' }).click()
  }
  await expect(page.locator('#flash_notice')).toHaveText('Successful deletion.')
}

// Opens the edit page of an instance. Needs a logged in admin.
export async function editInstance(page, name) {
  await page.goto('/settings/plugin/redmine_pull_requests')
  await instanceRow(page, name).getByRole('link', { name: 'Edit' }).click()
}

// Runs Ruby code in the Redmine container of the docker compose stack (bin/rails
// runner) and returns what it prints, for what the UI and the API can't do:
// records as an older version left them, the queries of an operation
export function runRails(code) {
  const cwd = dirname(dirname(fileURLToPath(import.meta.url)))
  return execFileSync('docker', ['compose', 'exec', '-T', 'redmine', 'bin/rails', 'runner', code], { cwd, encoding: 'utf8' })
}

export async function resetMockApi(request) {
  await request.post(`${MOCK_API_URL}/__reset`)
}

export async function updateGithubPullRequest(request, reference, attrs) {
  const [repo, number] = reference.split('#')
  const response = await request.put(`${MOCK_API_URL}/__fixtures/github/${repo}/${number}`, { data: attrs })
  expect(response.ok()).toBeTruthy()
  return response.json()
}

export async function updateGitlabMergeRequest(request, reference, attrs) {
  const [project, iid] = reference.split('!')
  const response = await request.put(`${MOCK_API_URL}/__fixtures/gitlab/${project}/${iid}`, { data: attrs })
  expect(response.ok()).toBeTruthy()
  return response.json()
}

// To the webhook URL of the default GitHub instance, or of another instance with url
export async function sendWebhook(request, payload, { secret = WEBHOOK_SECRET, event = 'pull_request', url = '/pull_requests/github/webhook' } = {}) {
  const body = JSON.stringify(payload)
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
  return request.post(url, {
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-Hub-Signature-256': signature },
    data: body,
  })
}

export async function sendGitlabWebhook(request, payload, { token = GITLAB_WEBHOOK_SECRET, event = 'Merge Request Hook', url = '/pull_requests/gitlab/webhook' } = {}) {
  return request.post(url, {
    headers: { 'Content-Type': 'application/json', 'X-Gitlab-Event': event, 'X-Gitlab-Token': token },
    data: JSON.stringify(payload),
  })
}

export function mergeRequestPayload(action, { project = 'acme/platform/web', iid, title, description = '', branch = 'feature-x', state = 'opened', draft = false, user = 'tanuki', oldrev, changes, mergeCommitSha } = {}) {
  const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    user: { username: user, name: user, avatar_url: `${MOCK_API_URL}/avatars/${user}.svg` },
    project: { path_with_namespace: project, web_url: `https://gitlab.com/${project}` },
    object_attributes: {
      iid,
      action,
      title,
      description,
      state,
      draft,
      source_branch: branch,
      target_branch: 'main',
      url: `https://gitlab.com/${project}/-/merge_requests/${iid}`,
      created_at: now,
      updated_at: now,
      ...(oldrev ? { oldrev } : {}),
      ...(mergeCommitSha ? { merge_commit_sha: mergeCommitSha } : {}),
    },
    ...(changes ? { changes } : {}),
  }
}

export function pullRequestPayload(action, { repo = 'acme/web', number, title, body = '', branch = 'feature/x', base = 'main', merged = false, state = 'open', draft = false, mergeCommitSha, createdAt } = {}) {
  const now = new Date().toISOString()
  return {
    action,
    number,
    repository: { full_name: repo },
    pull_request: {
      html_url: `https://github.com/${repo}/pull/${number}`,
      number,
      title,
      body,
      state,
      draft,
      merged,
      user: { login: 'octocat', avatar_url: `${MOCK_API_URL}/avatars/octocat.svg` },
      merged_by: merged ? { login: 'monalisa' } : null,
      created_at: createdAt || now,
      updated_at: now,
      merged_at: merged ? now : null,
      ...(mergeCommitSha ? { merge_commit_sha: mergeCommitSha } : {}),
      closed_at: state === 'closed' ? now : null,
      head: { ref: branch, sha: `${repo.replace('/', '-')}-${number}-sha` },
      base: { ref: base, repo: { full_name: repo } },
      commits: 2,
      additions: 25,
      deletions: 4,
      changed_files: 2,
    },
  }
}

export function reviewPayload(action, { repo = 'acme/web', number, id, state, body = null, user = 'monalisa' } = {}) {
  return {
    action,
    review: { id, state, body, user: { login: user } },
    pull_request: { number },
    repository: { full_name: repo },
  }
}

export function panel(page) {
  return page.locator('#pull-requests')
}

export async function linkPullRequests(page, urls) {
  const form = page.locator('#new-pull-request-form')
  // by data attribute and type, the screenshots are also taken in other languages
  if (!(await form.isVisible())) await panel(page).locator('[data-pr-link-toggle]').click()
  await page.locator('#pull_request_url').fill(urls.join(' '))
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/pull_requests')),
    form.locator('[type="submit"]').click(),
  ])
}

// Creates a project with the pull requests module (or the given modules),
// as a subproject of parent (id) if given, the manager as Manager and dev as
// Developer
let lastProject = 0
export async function createProject(request, { parent, modules = ['issue_tracking', 'pull_requests'] } = {}) {
  const headers = { 'X-Redmine-API-Key': ADMIN_API_KEY }
  const identifier = `e2e-${Date.now()}-${++lastProject}`
  const response = await request.post('/projects.json', {
    headers,
    data: {
      project: {
        name: identifier, identifier, is_public: false, enabled_module_names: modules, ...(parent ? { parent_id: parent, inherit_members: false } : {}),
      },
    },
  })
  expect(response.status()).toBe(201)
  const project = (await response.json()).project
  const roles = (await (await request.get('/roles.json', { headers })).json()).roles
  for (const [login, role] of [['manager', 'Manager'], ['dev', 'Developer']]) {
    const [user] = (await (await request.get(`/users.json?name=${login}`, { headers })).json()).users
    const membership = await request.post(`/projects/${identifier}/memberships.json`, {
      headers, data: { membership: { user_id: user.id, role_ids: [roles.find((r) => r.name === role).id] } },
    })
    expect(membership.status()).toBe(201)
  }
  return project
}

// Sets the allowed repositories of a project in its settings. Needs a logged
// in manager or admin.
export async function setAllowedRepositories(page, project, repositories) {
  await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
  await page.getByLabel('Allowed repositories').fill(repositories)
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.locator('#flash_notice')).toBeVisible()
}

// The row of a connection in the project settings
export function connectionRow(page, path) {
  return page.locator('#pull-request-connections tr', { has: page.getByRole('link', { name: path, exact: true }) })
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Adds a connection to a project in its settings, returns its id, the path
// of its webhook URL and its webhook secret (the given or the generated one).
// Needs a logged in manager or admin.
export async function createConnection(page, project, { instance = 'GitHub', path, includeSubprojects = false, token = '', secret = '' }) {
  await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
  await page.locator('#pull-request-connections').getByRole('link', { name: 'New connection' }).click()
  const option = page.locator('#pull_request_connection_instance_id option', { hasText: new RegExp(`^${escapeRegex(instance)} \\(`) })
  await page.locator('#pull_request_connection_instance_id').selectOption(await option.getAttribute('value'))
  await page.getByLabel('Path').fill(path)
  await page.getByLabel('Include subprojects').setChecked(includeSubprojects)
  await page.locator('#pull_request_connection_token').fill(token)
  await page.locator('#pull_request_connection_webhook_secret').fill(secret)
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('#flash_notice')).toHaveText('Successful creation.')
  const webhook = new URL(await page.locator('#pull_request_connection_webhook_url').textContent()).pathname
  const id = (await page.locator('#pull-request-connection-form').getAttribute('action')).split('/').pop()
  const generated = page.locator('#pull_request_connection_generated_secret')
  // url and secret are the options of sendWebhook
  return { id, webhook, url: webhook, secret: secret || (await generated.textContent()) }
}

// Opens the edit page of a connection. Needs a logged in manager or admin.
export async function editConnection(page, project, path) {
  await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
  await connectionRow(page, path).getByRole('link', { name: 'Edit' }).click()
}

export async function csrfToken(page) {
  return page.locator('meta[name=csrf-token]').getAttribute('content')
}

// Tokens of connections that create branches and merge requests in the mock
// API (see mock-api/server.mjs): the write tokens may push, the read-only ones
// get 403 like a token without write access
export const WRITE_TOKENS = { github: 'e2e-write-github-token', gitlab: 'e2e-write-gitlab-token' }
export const READONLY_TOKENS = { github: 'e2e-readonly-github-token', gitlab: 'e2e-readonly-gitlab-token' }

// The branch requests the mock API received since the last reset ("GET /orgs/acme/repos", ...)
export async function mockRequests(request) {
  return (await request.get(`${MOCK_API_URL}/__requests`)).json()
}

// The branches and merge requests created in the mock API since the last reset
export async function mockCreated(request) {
  return (await request.get(`${MOCK_API_URL}/__created`)).json()
}

// Opens the form that creates a branch in the issue's pull request panel
export async function openBranchForm(page) {
  await panel(page).locator('[data-pr-branch-toggle]').click()
  await expect(page.locator('#new-pull-request-branch-form')).toBeVisible()
}

// Fills in the form (repository by its label) and submits it
export async function submitBranchForm(page, { repository, base, name } = {}) {
  const form = page.locator('#new-pull-request-branch-form')
  if (repository) {
    const option = form.locator('#pull_request_branch_repository option', { hasText: new RegExp(`^${escapeRegex(repository)}$`) })
    await form.locator('#pull_request_branch_repository').selectOption(await option.getAttribute('value'))
  }
  if (base !== undefined) await form.locator('#pull_request_branch_base').fill(base)
  if (name !== undefined) await form.locator('#pull_request_branch_name').fill(name)
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/pull_request_branches')),
    form.locator('[type="submit"]').click(),
  ])
}

// Adds a user to a project with a role, by API
export async function addMember(request, project, login, roleName) {
  const headers = { 'X-Redmine-API-Key': ADMIN_API_KEY }
  const roles = (await (await request.get('/roles.json', { headers })).json()).roles
  const [user] = (await (await request.get(`/users.json?name=${login}`, { headers })).json()).users
  const response = await request.post(`/projects/${project.identifier}/memberships.json`, {
    headers, data: { membership: { user_id: user.id, role_ids: [roles.find((r) => r.name === roleName).id] } },
  })
  expect(response.status()).toBe(201)
}
