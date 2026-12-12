import { test, expect } from '@playwright/test'
import {
  ADMIN_API_KEY, API_KEYS, MOCK_API_URL, USERS, WEBHOOK_SECRET, WRITE_TOKENS, connectionRow, createConnection, createInstance,
  createIssue, createProject, csrfToken, deleteInstance, editConnection, getIssue, getJournals, instanceRow, linkPullRequests, login,
  mergeRequestPayload, panel, pullRequestPayload, resetMockApi, runRails, sendGitlabWebhook, sendWebhook, setAllowedRepositories,
  setPluginSettings, uniqueNumber, updateGithubPullRequest, updateGitlabMergeRequest,
} from './helpers.js'

// Connections of projects: project webhooks and their scope, access tokens,
// the project settings. Every test uses projects of its own.

const ORBIT_GITLAB_TOKEN = 'e2e-orbit-gitlab-token' // see mock-api/server.mjs
const admin = { 'X-Redmine-API-Key': ADMIN_API_KEY }

async function linkedIssueIds(request, number, issues) {
  const ids = []
  for (const issue of issues) {
    const { pull_requests: pullRequests } = await (await request.get(`/issues/${issue.id}/pull_requests.json`, { headers: admin })).json()
    if (pullRequests.some((pr) => pr.number === number)) ids.push(issue.id)
  }
  return ids
}

async function pullRequestOf(request, issue, reference) {
  const { pull_requests: pullRequests } = await (await request.get(`/issues/${issue.id}/pull_requests.json`, { headers: admin })).json()
  return pullRequests.find((pr) => pr.reference === reference)
}

function refs(...issues) {
  return issues.map((issue) => `refs #${issue.id}`).join(', ')
}

test.beforeEach(async ({ request }) => {
  await resetMockApi(request)
})

test.describe('project webhooks', () => {
  test('link only issues of their project, without its allowed repositories', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.manager)
    const { webhook, secret } = await createConnection(page, project, { path: 'acme' })
    // acme allows github:acme/web, the new project allows nothing
    const acmeIssue = await createIssue(request)
    const issue = await createIssue(request, { project: project.identifier })
    const number = uniqueNumber()
    const options = { number, title: 'Shared login fix', body: refs(acmeIssue, issue) }

    const delivered = await sendWebhook(request, pullRequestPayload('opened', options), { url: webhook, secret })
    expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    expect(await linkedIssueIds(request, number, [acmeIssue, issue])).toEqual([issue.id])

    // the webhook of the instance follows the allowed repositories, as before
    const instance = await sendWebhook(request, pullRequestPayload('edited', options))
    expect(await instance.json()).toMatchObject({ status: 'processed', linked_issues: [acmeIssue.id] })
    expect(await linkedIssueIds(request, number, [acmeIssue, issue])).toEqual([acmeIssue.id, issue.id])

    // the project webhook leaves the other link alone
    const again = await sendWebhook(request, pullRequestPayload('edited', options), { url: webhook, secret })
    expect(await again.json()).toMatchObject({ status: 'processed', linked_issues: [] })
    expect(await linkedIssueIds(request, number, [acmeIssue, issue])).toEqual([acmeIssue.id, issue.id])
  })

  test('reject other repositories, wrong secrets and unknown keys', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.manager)
    const github = await createConnection(page, project, { path: 'acme' })
    const gitlab = await createConnection(page, project, { instance: 'GitLab', path: 'acme/platform', secret: 'e2e-project-gitlab-secret' })
    const issue = await createIssue(request, { project: project.identifier })

    for (const repo of ['acme-other/web', 'acmeweb/web', 'other/acme']) {
      const response = await sendWebhook(request, pullRequestPayload('opened', { repo, number: uniqueNumber(), title: 'x', body: refs(issue) }), github)
      expect(response.status()).toBe(403)
      expect(await response.json()).toEqual({ error: `the repository ${repo} is not covered by this connection` })
    }
    // the path matches case-insensitively, by whole segments
    const covered = await sendWebhook(request, pullRequestPayload('opened', { repo: 'ACME/web', number: uniqueNumber(), title: 'x', body: refs(issue) }), github)
    expect(await covered.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    // also for review and checks events
    const checks = await sendWebhook(request, {
      action: 'completed', check_suite: { head_sha: 'x', pull_requests: [{ number: 1 }] }, repository: { full_name: 'evil/web' },
    }, { ...github, event: 'check_suite' })
    expect(checks.status()).toBe(403)

    // signed with the instance's secret
    expect((await sendWebhook(request, { zen: 'x' }, { event: 'ping', url: github.webhook, secret: WEBHOOK_SECRET })).status()).toBe(401)
    expect((await sendWebhook(request, { zen: 'x' }, { event: 'ping', ...github })).status()).toBe(200)
    // the key of a connection is no instance key and the other way round
    expect((await request.post(github.webhook.replace('/hooks/', '/webhooks/'), { data: '{}' })).status()).toBe(404)
    expect((await request.post('/pull_requests/hooks/0123456789abcdef0123', { data: '{}' })).status()).toBe(404)

    // GitLab: subgroups below the path, by its secret token
    const mr = (project, iid) => mergeRequestPayload('open', { project, iid, title: 'x', description: refs(issue) })
    const outside = await sendGitlabWebhook(request, mr('acme/platform-x/web', uniqueNumber()), { url: gitlab.webhook, token: gitlab.secret })
    expect(outside.status()).toBe(403)
    const below = await sendGitlabWebhook(request, mr('acme/platform/apps/web', uniqueNumber()), { url: gitlab.webhook, token: gitlab.secret })
    expect(await below.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    expect((await sendGitlabWebhook(request, mr('acme/platform/web', uniqueNumber()), { url: gitlab.webhook })).status()).toBe(401)

    // the project needs the module
    const disabled = await request.put(`/projects/${project.identifier}.json`, {
      headers: admin, data: { project: { enabled_module_names: ['issue_tracking'] } },
    })
    expect(disabled.ok()).toBeTruthy()
    const ping = await sendWebhook(request, { zen: 'x' }, { event: 'ping', ...github })
    expect(ping.status()).toBe(403)
    expect(await ping.json()).toEqual({ error: 'the project is not active or the pull requests module is disabled' })
  })

  test('reach subprojects at any depth if they are included', async ({ page, request }) => {
    const parent = await createProject(request)
    const child = await createProject(request, { parent: parent.id })
    const grandchild = await createProject(request, { parent: child.id })
    const disabled = await createProject(request, { parent: parent.id, modules: ['issue_tracking'] })
    const issues = await Promise.all([parent, child, grandchild, disabled].map((p) => createIssue(request, { project: p.identifier })))
    const [parentIssue, childIssue, grandchildIssue] = issues
    await login(page, USERS.manager)
    const connection = await createConnection(page, parent, { path: 'acme/web' })
    const deliver = async () => {
      const number = uniqueNumber()
      const response = await sendWebhook(request, pullRequestPayload('opened', { number, title: 'x', body: refs(...issues) }), connection)
      return (await response.json()).linked_issues.sort()
    }

    expect(await deliver()).toEqual([parentIssue.id])

    await editConnection(page, parent, 'acme/web')
    await page.getByLabel('Include subprojects').check()
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toHaveText('Successful update.')
    await expect(connectionRow(page, 'acme/web').locator('.pr-connections__subprojects .icon-checked')).toHaveCount(1)
    // not the subproject without the module
    expect(await deliver()).toEqual([parentIssue.id, childIssue.id, grandchildIssue.id].sort())

    // a subproject's own connection doesn't reach its parent
    const own = await createConnection(page, child, { path: 'acme/web', includeSubprojects: true })
    const number = uniqueNumber()
    const response = await sendWebhook(request, pullRequestPayload('opened', { number, title: 'x', body: refs(...issues) }), own)
    expect((await response.json()).linked_issues.sort()).toEqual([childIssue.id, grandchildIssue.id].sort())
  })

  test('apply fixing keywords and issue updates only within their project', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const connection = await createConnection(page, project, { path: 'acme/web' })
    const acmeIssue = await createIssue(request)
    const issue = await createIssue(request, { project: project.identifier })
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    const body = `fixes #${acmeIssue.id}, fixes #${issue.id}`

    // linked to the acme issue by the instance's webhook
    const opened = await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Fix the login', body }))
    expect(await opened.json()).toMatchObject({ linked_issues: [acmeIssue.id] })
    // the project webhook links its issue once the pull request could be read, but doesn't change the shared pull request
    await updateGithubPullRequest(request, reference, { title: 'Fix the login', body })
    const edited = await sendWebhook(request, pullRequestPayload('edited', { number, title: 'Changed by the project webhook', body }), connection)
    expect(await edited.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    expect((await pullRequestOf(request, acmeIssue, reference)).title).toBe('Fix the login')

    await setPluginSettings(page, { issue_notes: true })
    try {
      const merge = pullRequestPayload('closed', { number, title: 'Fix the login', body, state: 'closed', merged: true })
      const merged = await sendWebhook(request, merge, connection)
      expect(await merged.json()).toMatchObject({ fixed_issues: [issue.id], updated_issues: [issue.id] })
      expect((await getIssue(request, issue.id)).status.name).toBe('Resolved')
      expect((await getIssue(request, acmeIssue.id)).status.name).toBe('New')
      expect(await getJournals(request, acmeIssue.id)).toEqual([])
      // the status change of the fixing keyword and the history note
      expect(await getJournals(request, issue.id)).toHaveLength(2)
      // redelivered
      expect(await (await sendWebhook(request, merge, connection)).json()).toMatchObject({ fixed_issues: [], updated_issues: [] })

      // the acme issue by its own webhook, the project's issue isn't changed twice
      const instance = await sendWebhook(request, merge)
      expect(await instance.json()).toMatchObject({ fixed_issues: [acmeIssue.id], updated_issues: [acmeIssue.id] })
      expect((await getIssue(request, acmeIssue.id)).status.name).toBe('Resolved')
      expect(await getJournals(request, issue.id)).toHaveLength(2)
    } finally {
      await setPluginSettings(page, { issue_notes: false })
    }
    // both links stay
    expect(await linkedIssueIds(request, number, [acmeIssue, issue])).toEqual([acmeIssue.id, issue.id])
  })

  test('refresh only pull requests linked in their project', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.manager)
    const connection = await createConnection(page, project, { path: 'acme' })
    const acmeIssue = await createIssue(request)
    const issue = await createIssue(request, { project: project.identifier })
    const [elsewhere, here] = [uniqueNumber(), uniqueNumber()]
    await sendWebhook(request, pullRequestPayload('opened', { number: elsewhere, title: 'x', body: refs(acmeIssue) }))
    await sendWebhook(request, pullRequestPayload('opened', { number: here, title: 'x', body: refs(issue) }), connection)

    const checks = (number) => sendWebhook(request, {
      action: 'completed', check_suite: { head_sha: 'x', pull_requests: [{ number }] }, repository: { full_name: 'acme/web' },
    }, { ...connection, event: 'check_suite' })
    expect(await (await checks(elsewhere)).json()).toEqual({ status: 'ignored', pull_requests: [] })
    expect(await (await checks(here)).json()).toEqual({ status: 'queued', pull_requests: [`acme/web#${here}`] })
  })
})

test.describe('access tokens', () => {
  const MR = 'https://gitlab.com/orbit/platform/web/-/merge_requests/5'
  const link = (request, issue) => request.post(`/issues/${issue.id}/pull_requests.json`, {
    headers: { 'X-Redmine-API-Key': API_KEYS.dev }, data: { pull_request: { url: MR } },
  })

  test('links and refreshes with the token of a connection of the project', async ({ page, request }) => {
    const project = await createProject(request)
    const subproject = await createProject(request, { parent: project.id })
    const other = await createProject(request)
    await login(page, USERS.manager)
    for (const p of [project, subproject, other]) await setAllowedRepositories(page, p, 'gitlab:orbit/**')
    // the most specific path of the project counts
    await createConnection(page, project, { instance: 'GitLab', path: 'orbit', token: 'e2e-wrong-token', includeSubprojects: true })
    await createConnection(page, project, { instance: 'GitLab', path: 'orbit/platform', token: ORBIT_GITLAB_TOKEN })

    const issue = await createIssue(request, { project: project.identifier })
    const linked = await link(request, issue)
    expect(linked.status()).toBe(201)
    const [pullRequest] = (await linked.json()).pull_requests
    expect(pullRequest).toMatchObject({ reference: 'orbit/platform/web!5', title: 'Add release dashboards', commits_count: 5 })

    await updateGitlabMergeRequest(request, 'orbit/platform/web!5', { title: 'Add release dashboards and alerts' })
    const refreshed = await request.post(`/issues/${issue.id}/pull_requests/${pullRequest.id}/refresh.json`, {
      headers: { 'X-Redmine-API-Key': API_KEYS.dev },
    })
    expect((await refreshed.json()).pull_request.title).toBe('Add release dashboards and alerts')

    // never the token of another project: the instance's can't read the repository
    const otherIssue = await createIssue(request, { project: other.identifier })
    const rejected = await link(request, otherIssue)
    expect(rejected.status()).toBe(422)
    expect((await rejected.json()).errors).toEqual(['Could not load orbit/platform/web!5 from GitLab (401 Unauthorized).'])

    // a subproject uses the connections of its parents that include it: only "orbit" with its wrong token
    const subIssue = await createIssue(request, { project: subproject.identifier })
    expect((await link(request, subIssue)).status()).toBe(422)
    await editConnection(page, project, 'orbit/platform')
    await page.getByLabel('Include subprojects').check()
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    expect((await link(request, subIssue)).status()).toBe(201)
  })

  test('a project webhook loads the details with the token of its connection', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.manager)
    const connection = await createConnection(page, project, { instance: 'GitLab', path: 'orbit', token: ORBIT_GITLAB_TOKEN })
    const issue = await createIssue(request, { project: project.identifier })
    const payload = mergeRequestPayload('open', { project: 'orbit/platform/web', iid: 5, title: 'Release dashboards', description: refs(issue) })
    const delivered = await sendGitlabWebhook(request, payload, { url: connection.webhook, token: connection.secret })
    expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    // the commits are only known to the API
    await expect.poll(async () => (await pullRequestOf(request, issue, 'orbit/platform/web!5')).commits_count, { timeout: 15_000 }).toBe(5)
  })
})

test.describe('project settings', () => {
  test('managers add connections, a generated secret is shown once', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.manager)
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await expect(page.locator('#pull-request-connections .nodata')).toBeVisible()
    await expect(page.locator('#pull-request-inherited-connections')).toHaveCount(0)

    const token = 'e2e-connection-token-value'
    const connection = await createConnection(page, project, { instance: 'GitLab', path: ' /Acme/Platform/ ', token, includeSubprojects: true })
    await expect(page.locator('h2')).toHaveText('Settings » Pull requests » GitLab: Acme/Platform')
    expect(connection.secret).toMatch(/^[0-9a-f]{40}$/)
    await expect(page.locator('#pull_request_connection_webhook_url')).toHaveText(new RegExp(`/pull_requests/hooks/[0-9a-f]{20}$`))
    await expect(page.getByRole('link', { name: 'Group Acme/Platform', exact: true })).toHaveAttribute('href', 'https://gitlab.com/groups/Acme/Platform/-/hooks')
    await expect(page.getByRole('link', { name: 'Project Acme/Platform', exact: true })).toHaveAttribute('href', 'https://gitlab.com/Acme/Platform/-/hooks')
    await expect(page.getByRole('link', { name: 'Personal access token, read_api (prefilled)' }))
      .toHaveAttribute('href', `https://gitlab.com/-/user_settings/personal_access_tokens?name=Redmine+${project.identifier}&scopes=read_api`)
    await expect(page.getByRole('link', { name: 'Personal access token, api (prefilled)' }))
      .toHaveAttribute('href', `https://gitlab.com/-/user_settings/personal_access_tokens?name=Redmine+${project.identifier}&scopes=api`)
    expect(await page.content()).not.toContain(token)

    // never shown again
    await page.reload()
    await expect(page.locator('#pull_request_connection_generated_secret')).toHaveCount(0)
    await expect(page.locator('#pull_request_connection_token')).toHaveValue('')
    for (const html of [await page.content(), await (await page.request.get(`/projects/${project.identifier}/settings/pull_requests`)).text()]) {
      expect(html).not.toContain(connection.secret)
      expect(html).not.toContain(token)
    }
    const ping = (token) => sendGitlabWebhook(request, { object_kind: 'push' }, { event: 'Push Hook', url: connection.webhook, token })
    expect((await ping(connection.secret)).status()).toBe(200)

    // a new secret replaces the old one
    await page.getByLabel('Generate a new secret').check()
    await page.getByRole('button', { name: 'Save' }).click()
    const secret = await page.locator('#pull_request_connection_generated_secret').textContent()
    expect(secret).not.toBe(connection.secret)
    expect((await ping(connection.secret)).status()).toBe(401)
    expect((await ping(secret)).status()).toBe(200)

    // an own secret isn't shown, the token can be removed
    await page.locator('#pull_request_connection_webhook_secret').fill('e2e-own-secret')
    await page.locator('#clear_pull_request_connection_token').check()
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toHaveText('Successful update.')
    await expect(page).toHaveURL(new RegExp(`/projects/${project.identifier}/settings/pull_requests$`))
    expect(await page.content()).not.toContain('e2e-own-secret')
    await expect(connectionRow(page, 'Acme/Platform').locator('.pr-connections__token')).toHaveText('Token of the instance')
    expect((await ping('e2e-own-secret')).status()).toBe(200)

    page.once('dialog', (dialog) => dialog.accept())
    await connectionRow(page, 'Acme/Platform').getByRole('link', { name: 'Delete' }).click()
    await expect(page.locator('#flash_notice')).toHaveText('Successful deletion.')
    await expect(connectionRow(page, 'Acme/Platform')).toHaveCount(0)
    expect((await ping('e2e-own-secret')).status()).toBe(404)
  })

  test('validates the instance and the path', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.manager)
    await createConnection(page, project, { instance: 'GitLab', path: 'acme/platform' })

    const form = async ({ instance, path }) => {
      await page.goto(`/projects/${project.identifier}/pull_request_connections/new`)
      if (instance) {
        const option = page.locator('#pull_request_connection_instance_id option', { hasText: new RegExp(`^${instance} \\(`) })
        await page.locator('#pull_request_connection_instance_id').selectOption(await option.getAttribute('value'))
      }
      await page.getByLabel('Path').fill(path)
    }
    await form({ instance: 'GitLab', path: 'ACME/Platform' })
    await page.locator('#pull_request_connection_webhook_secret').fill('typed-secret')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(['Path is already connected in this project'])
    // nothing typed is sent back
    await expect(page.locator('#pull_request_connection_webhook_secret')).toHaveValue('')
    expect(await page.content()).not.toContain('typed-secret')

    await form({ instance: 'GitHub', path: 'acme/web/extra' })
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(['Path must be an owner or owner/repository, e.g. acme or acme/web'])
    await form({ instance: 'GitLab', path: 'acme/../web' })
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(['Path must be a group, subgroup or project path, e.g. acme/platform'])

    // only instances that exist
    await form({ path: 'acme' })
    await page.locator('#pull_request_connection_instance_id').evaluate((select) => { select.options[0].value = '999999' })
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(['Instance cannot be blank'])
  })

  test('subprojects show the connections they inherit, read-only', async ({ page, request }) => {
    const parent = await createProject(request)
    const child = await createProject(request, { parent: parent.id })
    const grandchild = await createProject(request, { parent: child.id })
    await login(page, USERS.manager)
    const token = 'e2e-inherited-token'
    const connection = await createConnection(page, parent, { path: 'acme', token, secret: 'e2e-inherited-secret', includeSubprojects: true })
    await createConnection(page, parent, { instance: 'GitLab', path: 'acme/not-included' })
    const key = connection.webhook.split('/').pop()

    for (const p of [child, grandchild]) {
      await page.goto(`/projects/${p.identifier}/settings/pull_requests`)
      const inherited = page.locator('#pull-request-inherited-connections')
      await expect(inherited.locator('tbody tr')).toHaveCount(1)
      await expect(inherited.locator('tbody td')).toHaveText(['GitHub', 'acme', parent.name])
      await expect(inherited.getByRole('link')).toHaveText([parent.name])
      const html = await page.content()
      for (const secret of [token, 'e2e-inherited-secret', key]) expect(html).not.toContain(secret)
      await expect(page.locator('#pull-request-connections .nodata')).toBeVisible()
    }

    await editConnection(page, parent, 'acme')
    await page.getByLabel('Include subprojects').uncheck()
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    await page.goto(`/projects/${child.identifier}/settings/pull_requests`)
    await expect(page.locator('#pull-request-inherited-connections')).toHaveCount(0)
  })

  test('need the "Manage pull request settings" permission in the project', async ({ page, browser, request }) => {
    const project = await createProject(request)
    const other = await createProject(request)
    await login(page, USERS.manager)
    const { id } = await createConnection(page, project, { path: 'acme' })
    const editPath = `/projects/${project.identifier}/pull_request_connections/${id}/edit`
    // the setup of a GitHub owner
    await expect(page.getByRole('link', { name: 'Organization acme', exact: true }))
      .toHaveAttribute('href', 'https://github.com/organizations/acme/settings/hooks/new')
    await expect(page.getByRole('link', { name: 'Fine-grained token, read-only (prefilled)' })).toHaveAttribute('href',
      `https://github.com/settings/personal-access-tokens/new?name=Redmine+${project.identifier}&pull_requests=read&statuses=read&target_name=acme`)

    // a connection of another project isn't found there
    expect((await page.goto(`/projects/${other.identifier}/pull_request_connections/${id}/edit`)).status()).toBe(404)
    const forged = await page.request.patch(`/projects/${other.identifier}/pull_request_connections/${id}`, {
      headers: { 'X-CSRF-Token': await csrfToken(page) }, form: { 'pull_request_connection[path]': 'evil' },
    })
    expect(forged.status()).toBe(404)
    // not a member of the project
    expect((await page.goto('/projects/secret/pull_request_connections/new')).status()).toBe(403)

    // developers may link pull requests, but not manage connections
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    for (const path of [`/projects/${project.identifier}/pull_request_connections/new`, editPath]) {
      expect((await dev.goto(path)).status()).toBe(403)
    }
    await dev.goto(`/projects/${project.identifier}/issues`)
    const created = await dev.request.post(`/projects/${project.identifier}/pull_request_connections`, {
      headers: { 'X-CSRF-Token': await csrfToken(dev) }, form: { 'pull_request_connection[path]': 'acme', 'pull_request_connection[instance_id]': '1' },
    })
    expect(created.status()).toBe(403)
    const deleted = await dev.request.delete(`/projects/${project.identifier}/pull_request_connections/${id}`, {
      headers: { 'X-CSRF-Token': await csrfToken(dev) },
    })
    expect(deleted.status()).toBe(403)
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await expect(connectionRow(page, 'acme')).toHaveCount(1)
  })
})

test.describe('deletion', () => {
  test('connections are deleted with their instance or project', async ({ page, request }) => {
    const name = 'Self-managed GitLab'
    const project = await createProject(request)
    await login(page, USERS.admin)
    await deleteInstance(page, name)
    await createInstance(page, 'gitlab', { name, webUrl: 'https://git.example.com', apiUrl: 'http://mock-api:4010/api/v4' })
    try {
      const ping = (connection) => sendGitlabWebhook(request, { object_kind: 'push' }, { event: 'Push Hook', url: connection.webhook, token: connection.secret })
      const selfManaged = await createConnection(page, project, { instance: name, path: 'platform' })
      const gitlab = await createConnection(page, project, { instance: 'GitLab', path: 'acme' })
      expect((await ping(selfManaged)).status()).toBe(200)

      // the confirmation lists the connections
      page.once('dialog', (dialog) => dialog.accept())
      await page.goto('/settings/plugin/redmine_pull_requests')
      await instanceRow(page, name).getByRole('link', { name: 'Delete' }).click()
      await expect(page.locator('#pull-request-instance-destroy .warning')).toContainText('1 project connection is removed as well.')
      await page.getByRole('checkbox').check()
      await page.getByRole('button', { name: 'Delete' }).click()
      await expect(page.locator('#flash_notice')).toHaveText('Successful deletion.')
      expect((await ping(selfManaged)).status()).toBe(404)
      await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
      await expect(page.locator('#pull-request-connections tbody tr')).toHaveCount(1)

      expect((await ping(gitlab)).status()).toBe(200)
      expect((await request.delete(`/projects/${project.identifier}.json`, { headers: admin })).ok()).toBeTruthy()
      await expect.poll(async () => (await ping(gitlab)).status()).toBe(404)
    } finally {
      await deleteInstance(page, name)
    }
  })
})

test.describe('payloads of project webhooks', () => {
  // A connection of a new project, the issue of the project and one of acme (which allows acme/*)
  async function setUp(page, request, connection = { path: 'acme/web' }) {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const created = await createConnection(page, project, connection)
    const issue = await createIssue(request, { project: project.identifier })
    const acmeIssue = await createIssue(request)
    return { project, connection: created, issue, acmeIssue }
  }

  function forgedMerge(number, issue, action = 'closed') {
    return pullRequestPayload(action, { number, title: 'Forged', body: refs(issue), state: 'closed', merged: true })
  }

  test("a forged merge is replaced by the instance's webhook, no other project sees it", async ({ page, request }) => {
    const { connection, issue, acmeIssue } = await setUp(page, request)
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    // no mock API fixture yet, so the background RefreshJob can't overwrite the forged merge first
    const forged = await sendWebhook(request, forgedMerge(number, issue), connection)
    expect(await forged.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    // within the connection the payload counts until verified details replace it
    expect((await pullRequestOf(request, issue, reference)).state).toBe('merged')

    await setPluginSettings(page, { issue_notes: true, bot_user_id: 'Robo Tester', merged_status_id: 'Closed' })
    try {
      const opened = await sendWebhook(request, pullRequestPayload('edited', { number, title: 'Real title', body: refs(acmeIssue) }))
      expect(await opened.json()).toMatchObject({ status: 'processed', linked_issues: [acmeIssue.id] })
      // the verified details, all of them: not merged, the URL of the instance
      const verified = await pullRequestOf(request, acmeIssue, reference)
      expect(verified).toMatchObject({ state: 'open', title: 'Real title', merged_on: null, url: `https://github.com/acme/web/pull/${number}` })
      expect(verified.merged_by).toBeUndefined()
      expect((await pullRequestOf(request, issue, reference)).state).toBe('open')
      // the status on merge isn't set by the forged merge
      expect((await getIssue(request, acmeIssue.id)).status.name).toBe('New')
      expect((await getJournals(request, acmeIssue.id)).map((journal) => journal.notes).join()).not.toContain('merged')
    } finally {
      await setPluginSettings(page, { issue_notes: false, bot_user_id: 'Anonymous', merged_status_id: 'none' })
    }
  })

  test('a forged merge is replaced by the API, for another project linking by URL too', async ({ page, browser, request }) => {
    const { connection, issue, acmeIssue } = await setUp(page, request)
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    await sendWebhook(request, forgedMerge(number, issue), connection)
    expect((await pullRequestOf(request, issue, reference)).state).toBe('merged')
    await updateGithubPullRequest(request, reference, { title: 'Real title' })

    const dev = await browser.newPage()
    try {
      await login(dev, USERS.dev)
      await dev.goto(`/issues/${acmeIssue.id}`)
      await linkPullRequests(dev, [`https://github.com/acme/web/pull/${number}`])
      await expect(panel(dev).locator('.pr')).toHaveAttribute('data-status', 'open')
      await expect(panel(dev).locator('.pr-title')).toHaveText('Real title')
      expect(await pullRequestOf(request, acmeIssue, reference)).toMatchObject({ state: 'open', title: 'Real title', author: { login: 'octocat' } })
      // and for the connection's project
      expect(await pullRequestOf(request, issue, reference)).toMatchObject({ state: 'open', title: 'Real title' })
    } finally {
      await dev.close()
    }
  })

  test('also when the pull request was known without links', async ({ page, browser, request }) => {
    const { connection, issue, acmeIssue } = await setUp(page, request)
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Real title', body: refs(acmeIssue) }))
    const { id } = await pullRequestOf(request, acmeIssue, reference)
    expect((await request.delete(`/issues/${acmeIssue.id}/pull_requests/${id}.json`, { headers: admin })).ok()).toBeTruthy()

    // no other project sees it now, the connection's payload is stored (an edit links, a merge doesn't)
    expect(await (await sendWebhook(request, forgedMerge(number, issue, 'edited'), connection)).json()).toMatchObject({ linked_issues: [issue.id] })
    expect((await pullRequestOf(request, issue, reference)).state).toBe('merged')
    await updateGithubPullRequest(request, reference, { title: 'Real title' })
    const dev = await browser.newPage()
    try {
      await login(dev, USERS.dev)
      await dev.goto(`/issues/${acmeIssue.id}`)
      await linkPullRequests(dev, [`https://github.com/acme/web/pull/${number}`])
      await expect(panel(dev).locator('.pr')).toHaveAttribute('data-status', 'open')
      expect(await pullRequestOf(request, acmeIssue, reference)).toMatchObject({ state: 'open', title: 'Real title' })
    } finally {
      await dev.close()
    }
  })

  test('a forged GitLab merge request is replaced by the one created from an issue', async ({ page, request }) => {
    const { issue, connection } = await setUp(page, request, { instance: 'GitLab', path: 'acme/platform/web' })
    const other = await createProject(request)
    await createConnection(page, other, { instance: 'GitLab', path: 'acme/platform/web', token: WRITE_TOKENS.gitlab })
    const otherIssue = await createIssue(request, { project: other.identifier, subject: 'Created here' })
    const { iid } = await (await request.get(`${MOCK_API_URL}/__next_iid`)).json()
    const hook = { url: connection.webhook, token: connection.secret }
    const options = { iid, title: 'Forged', description: refs(issue), user: 'mallory' }
    await sendGitlabWebhook(request, mergeRequestPayload('open', options), hook)
    await sendGitlabWebhook(request, mergeRequestPayload('merge', { ...options, state: 'merged' }), hook)

    const created = await request.post(`/issues/${otherIssue.id}/pull_request_branches.json`, {
      headers: { 'X-Redmine-API-Key': API_KEYS.dev }, data: { branch: { repository: 'acme/platform/web' } },
    })
    expect(created.status()).toBe(201)
    const { pull_request: pullRequest } = await created.json()
    expect(pullRequest).toMatchObject({ reference: `acme/platform/web!${iid}`, state: 'open', draft: true, author: { login: 'dana' } })
    expect(await pullRequestOf(request, otherIssue, `acme/platform/web!${iid}`)).toMatchObject({
      state: 'open', title: `Draft: Bug #${otherIssue.id}: Created here`, merged_on: null, author: { login: 'dana' },
    })
  })

  test("are only linked to a pull request of other projects once the project's token could read it", async ({ page, request }) => {
    const { connection, issue, acmeIssue } = await setUp(page, request)
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Shared', body: refs(acmeIssue) }))
    // not on GitHub (nor readable with the instance's token): nothing is linked
    const edited = pullRequestPayload('edited', { number, title: 'Shared', body: refs(issue) })
    expect(await (await sendWebhook(request, edited, connection)).json()).toMatchObject({ status: 'processed', linked_issues: [] })
    expect(await linkedIssueIds(request, number, [acmeIssue, issue])).toEqual([acmeIssue.id])

    await updateGithubPullRequest(request, reference, { title: 'Shared' })
    expect(await (await sendWebhook(request, edited, connection)).json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    expect(await linkedIssueIds(request, number, [acmeIssue, issue])).toEqual([acmeIssue.id, issue.id])
  })

  test("links nobody proved are removed once another project's token reads the pull request", async ({ page, request }) => {
    // the orbit namespace is only readable with the orbit token, not with the instance's
    const { connection, issue } = await setUp(page, request, { path: 'orbit/app' })
    const other = await createProject(request)
    const otherConnection = await createConnection(page, other, { path: 'orbit/app', token: 'e2e-orbit-github-token' })
    const otherIssue = await createIssue(request, { project: other.identifier })
    const number = uniqueNumber()
    const reference = `orbit/app#${number}`
    const options = { repo: 'orbit/app', number, title: 'Guessed' }
    await updateGithubPullRequest(request, reference, { title: 'Secret plans' })
    // a project without a token claims the number, its payload is all it has
    expect(await (await sendWebhook(request, pullRequestPayload('opened', { ...options, body: refs(issue) }), connection)).json())
      .toMatchObject({ linked_issues: [issue.id] })
    expect((await pullRequestOf(request, issue, reference)).title).toBe('Guessed')

    // the other project's token reads the pull request: what it loads is not for the first project
    expect(await (await sendWebhook(request, pullRequestPayload('edited', { ...options, body: refs(otherIssue) }), otherConnection)).json())
      .toMatchObject({ linked_issues: [otherIssue.id] })
    expect((await pullRequestOf(request, otherIssue, reference)).title).toBe('Secret plans')
    expect(await linkedIssueIds(request, number, [issue, otherIssue])).toEqual([otherIssue.id])

    // and it can't link the pull request again without a token that reads it
    expect(await (await sendWebhook(request, pullRequestPayload('edited', { ...options, body: refs(issue) }), connection)).json())
      .toMatchObject({ status: 'processed', linked_issues: [] })
    await new Promise((resolve) => setTimeout(resolve, 5000)) // a refresh job would have run by now
    expect(await linkedIssueIds(request, number, [issue, otherIssue])).toEqual([otherIssue.id])
  })

  test('also when the other project links the merge request by URL or creates it', async ({ page, request }) => {
    const { connection, issue } = await setUp(page, request, { instance: 'GitLab', path: 'orbit' })
    const other = await createProject(request)
    await setAllowedRepositories(page, other, 'gitlab:orbit/**')
    await createConnection(page, other, { instance: 'GitLab', path: 'orbit/platform', token: ORBIT_GITLAB_TOKEN })
    const otherIssue = await createIssue(request, { project: other.identifier })
    const iid = uniqueNumber()
    const reference = `orbit/platform/web!${iid}`
    await updateGitlabMergeRequest(request, reference, { title: 'Secret dashboards' })
    const forged = mergeRequestPayload('open', { project: 'orbit/platform/web', iid, title: 'Guessed', description: refs(issue) })
    expect(await (await sendGitlabWebhook(request, forged, { url: connection.webhook, token: connection.secret })).json())
      .toMatchObject({ linked_issues: [issue.id] })

    const linked = await request.post(`/issues/${otherIssue.id}/pull_requests.json`, {
      headers: { 'X-Redmine-API-Key': API_KEYS.dev },
      data: { pull_request: { url: `https://gitlab.com/orbit/platform/web/-/merge_requests/${iid}` } },
    })
    expect(linked.status()).toBe(201)
    expect((await linked.json()).pull_requests[0]).toMatchObject({ reference, title: 'Secret dashboards' })
    expect(await linkedIssueIds(request, iid, [issue, otherIssue])).toEqual([otherIssue.id])
  })

  test('links stay if the instance can read the pull request as well', async ({ page, request }) => {
    const { connection, issue } = await setUp(page, request)
    const other = await createProject(request)
    const otherConnection = await createConnection(page, other, { path: 'acme/web', token: 'e2e-github-token' })
    const otherIssue = await createIssue(request, { project: other.identifier })
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    await updateGithubPullRequest(request, reference, { title: 'Real title' })
    await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Payload title', body: refs(issue) }), connection)
    expect(await (await sendWebhook(request, pullRequestPayload('edited', { number, title: 'Payload title', body: refs(otherIssue) }), otherConnection)).json())
      .toMatchObject({ linked_issues: [otherIssue.id] })
    expect(await linkedIssueIds(request, number, [issue, otherIssue])).toEqual([issue.id, otherIssue.id])
    expect((await pullRequestOf(request, issue, reference)).title).toBe('Real title')
  })

  test("a pull request nobody links any more starts over, without what another project's token loaded", async ({ page, request }) => {
    const { connection, issue } = await setUp(page, request, { path: 'orbit/app' })
    const other = await createProject(request)
    const otherConnection = await createConnection(page, other, { path: 'orbit/app', token: 'e2e-orbit-github-token' })
    const otherIssue = await createIssue(request, { project: other.identifier })
    const number = uniqueNumber()
    const reference = `orbit/app#${number}`
    const options = { repo: 'orbit/app', number }
    const mergedAt = new Date().toISOString()
    await updateGithubPullRequest(request, reference, {
      title: 'Secret plans', state: 'closed', merged: true, merged_at: mergedAt, closed_at: mergedAt, merged_by: { login: 'hubot' },
      reviews: [{ user: { login: 'monalisa' }, state: 'APPROVED' }],
    })
    await sendWebhook(request, pullRequestPayload('opened', { ...options, title: 'Secret plans', body: refs(otherIssue) }), otherConnection)
    // loaded with the other project's token: merged, with its reviewers
    await expect.poll(async () => (await pullRequestOf(request, otherIssue, reference)).state, { timeout: 15_000 }).toBe('merged')
    const verified = await pullRequestOf(request, otherIssue, reference)
    expect(verified.reviewers.map((reviewer) => reviewer.login)).toEqual(['monalisa'])
    expect((await request.delete(`/issues/${otherIssue.id}/pull_requests/${verified.id}.json`, { headers: admin })).ok()).toBeTruthy()

    const guessed = pullRequestPayload('edited', { ...options, title: 'Guessed', body: refs(issue) })
    expect(await (await sendWebhook(request, guessed, connection)).json()).toMatchObject({ linked_issues: [issue.id] })
    const adopted = await pullRequestOf(request, issue, reference)
    expect(adopted).toMatchObject({ title: 'Guessed', state: 'open', merged_on: null, reviewers: [] })
    expect(adopted.merged_by).toBeUndefined()
  })
})

test.describe('fixing keywords of project webhooks', () => {
  test('pull requests merged before the upgrade count as done', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const connection = await createConnection(page, project, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier })
    const number = uniqueNumber()
    const options = { number, title: 'Old merge', body: `fixes #${issue.id}` }
    await updateGithubPullRequest(request, `acme/web#${number}`, { title: 'Old merge', state: 'closed', merged: true })
    await sendWebhook(request, pullRequestPayload('opened', options), connection)
    // as version 1.2 left it: merged, the keywords applied by the instance's webhook, without its record
    runRails(`PullRequest.where(repository: 'acme/web', number: ${number}).update_all(state: 'merged', merged_at: Time.now, verified: true, merge_fixes_applied_at: Time.now)`)

    const merged = await sendWebhook(request, pullRequestPayload('closed', { ...options, state: 'closed', merged: true }), connection)
    expect(await merged.json()).toMatchObject({ status: 'processed', fixed_issues: [] })
    expect((await getIssue(request, issue.id)).status.name).toBe('New')
  })

  test("a project webhook fixes its issues after the instance's webhook fixed others", async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const connection = await createConnection(page, project, { path: 'acme/web' })
    const acmeIssue = await createIssue(request)
    const issue = await createIssue(request, { project: project.identifier })
    const number = uniqueNumber()
    const options = { number, title: 'Fix both', body: `fixes #${acmeIssue.id}, fixes #${issue.id}` }
    await updateGithubPullRequest(request, `acme/web#${number}`, { title: 'Fix both', body: options.body })
    await sendWebhook(request, pullRequestPayload('opened', options))
    expect(await (await sendWebhook(request, pullRequestPayload('edited', options), connection)).json()).toMatchObject({ linked_issues: [issue.id] })

    const merge = pullRequestPayload('closed', { ...options, state: 'closed', merged: true })
    expect(await (await sendWebhook(request, merge)).json()).toMatchObject({ fixed_issues: [acmeIssue.id] })
    expect(await (await sendWebhook(request, merge, connection)).json()).toMatchObject({ fixed_issues: [issue.id] })
    expect((await getIssue(request, issue.id)).status.name).toBe('Resolved')
    // once
    expect(await (await sendWebhook(request, merge, connection)).json()).toMatchObject({ fixed_issues: [] })
  })
})

test.describe('security and edge cases', () => {
  test('tokens and webhook secrets are encrypted in the database', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const token = 'e2e-plain-token-check'
    const secret = 'e2e-plain-secret-check'
    const { id } = await createConnection(page, project, { path: 'acme/web', token, secret })
    const raw = runRails(`
      row = PullRequestConnection.connection.select_one("SELECT token, webhook_secret FROM pull_request_connections WHERE id = ${id}")
      puts row.to_json
    `).trim().split('\n').pop()
    const stored = JSON.parse(raw)
    expect(stored.token).toBeTruthy()
    expect(stored.token).not.toContain(token)
    expect(stored.webhook_secret).toBeTruthy()
    expect(stored.webhook_secret).not.toContain(secret)
  })

  test('unsaved token is not reported as stored after validation failure', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    await page.goto(`/projects/${project.identifier}/pull_request_connections/new`)
    await page.getByLabel('Path').fill('bad path with spaces')
    await page.locator('#pull_request_connection_token').fill('e2e-unsaved-token')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation')).toBeVisible()
    await expect(page.locator('#pull_request_connection_token')).not.toHaveAttribute('placeholder', '••••••••')
    await expect(page.locator('#clear_pull_request_connection_token')).toHaveCount(0)
  })

  test('malformed detail webhook payloads return 422 instead of 500', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const gh = await createConnection(page, project, { instance: 'GitHub', path: 'acme/web' })
    const gl = await createConnection(page, project, { instance: 'GitLab', path: 'acme/platform' })
    const ghRes = await sendWebhook(request, { repository: 'not-an-object' }, { ...gh, event: 'check_suite' })
    expect(ghRes.status()).toBe(422)
    const glRes = await sendGitlabWebhook(request, { project: 123 }, { event: 'Pipeline Hook', url: gl.webhook, token: gl.secret })
    expect(glRes.status()).toBe(422)
  })

  test('a project webhook cannot overwrite a verified merge on a non-shared pull request', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    const connection = await createConnection(page, project, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier })
    const number = uniqueNumber()
    const reference = `acme/web#${number}`
    await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Verified', body: `refs #${issue.id}` }), connection)
    runRails(`PullRequest.where(repository: 'acme/web', number: ${number}).update_all(state: 'merged', merged_at: Time.now, verified: true, payload_connection_id: nil)`)

    await sendWebhook(request, pullRequestPayload('edited', { number, title: 'Reverted', state: 'open', body: `refs #${issue.id}` }), connection)
    const pr = await pullRequestOf(request, issue, reference)
    expect(pr.state).toBe('merged')
    expect(pr.title).toBe('Verified')
  })
})
