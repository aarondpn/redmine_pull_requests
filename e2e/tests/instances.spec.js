import { test, expect } from '@playwright/test'
import {
  ADMIN_API_KEY, API_KEYS, GHE, GITLAB_WEBHOOK_SECRET, USERS, WEBHOOK_SECRET, createConnection, createInstance, createIssue,
  createProject, deleteInstance, editInstance, getJournals, instanceRow, linkPullRequests, login, panel, pullRequestPayload,
  resetMockApi, runRails, sendGitlabWebhook, sendWebhook, uniqueNumber, updateGithubPullRequest,
} from './helpers.js'

// Several GitHub and GitLab instances: administration, linking, webhooks.
// Instances added here are deleted again, other tests expect one instance
// per provider (no instance names on the issue page).

const dev = { 'X-Redmine-API-Key': API_KEYS.dev }
const admin = { 'X-Redmine-API-Key': ADMIN_API_KEY }

async function linkedPullRequests(request, issue) {
  return (await (await request.get(`/issues/${issue.id}/pull_requests.json`, { headers: dev })).json()).pull_requests
}

test.beforeEach(async ({ page, request }) => {
  await resetMockApi(request)
  await login(page, USERS.admin)
  await deleteInstance(page, GHE.name)
})

// the page is still the admin's
test.afterEach(async ({ page }) => {
  await deleteInstance(page, GHE.name)
})

test.describe('administration', () => {
  test('only administrators can manage instances', async ({ page, browser }) => {
    await editInstance(page, 'GitHub')
    const editPath = new URL(page.url()).pathname

    const manager = await browser.newPage()
    await login(manager, USERS.manager)
    for (const path of ['/pull_request_instances/new?provider=github', editPath]) {
      expect((await manager.goto(path)).status()).toBe(403)
    }
    await manager.goto('/settings/plugin/redmine_pull_requests')
    await expect(manager.locator('#pull-request-instances')).toHaveCount(0)
  })

  test('validates the instance and derives the API URL', async ({ page }) => {
    await page.goto('/pull_request_instances/new?provider=github')
    await expect(page.locator('h2')).toHaveText('Plugins » Pull Requests » New GitHub instance')
    await page.locator('#pull_request_instance_name').fill('github')
    await page.locator('#pull_request_instance_web_url').fill('https://GitHub.com/')
    await page.locator('#pull_request_instance_api_url').fill('ftp://api.example.com')
    await page.locator('#pull_request_instance_token').fill('typed-token')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText([
      'Name has already been taken', 'API URL is invalid', 'URL is already used by GitHub',
    ])
    // a typed token isn't sent back to the browser either
    await expect(page.locator('#pull_request_instance_token')).toHaveValue('')

    await page.locator('#pull_request_instance_name').fill(GHE.name)
    await page.locator('#pull_request_instance_web_url').fill('javascript:alert(1)')
    await page.locator('#pull_request_instance_api_url').fill('')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(['URL is invalid'])

    await page.locator('#pull_request_instance_web_url').fill(`${GHE.webUrl}/`)
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.locator('#flash_notice')).toHaveText('Successful creation.')
    const row = instanceRow(page, GHE.name)
    await expect(row.locator('.pr-instances__default .icon-checked')).toHaveCount(0)
    await expect(row.locator('.pr-instances__count')).toHaveText('0')
    await row.getByRole('link', { name: 'Edit' }).click()
    await expect(page.locator('#pull_request_instance_api_url')).toHaveValue(`${GHE.webUrl}/api/v3`)

    // the provider can't be changed
    await page.evaluate(() => {
      const input = document.createElement('input')
      Object.assign(input, { type: 'hidden', name: 'pull_request_instance[provider]', value: 'gitlab' })
      document.getElementById('pull-request-instance-form').append(input)
    })
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    await expect(instanceRow(page, GHE.name)).toHaveAttribute('data-provider', 'github')

    // without pull requests, deleting is confirmed in a dialog
    page.once('dialog', (dialog) => dialog.accept())
    await instanceRow(page, GHE.name).getByRole('link', { name: 'Delete' }).click()
    await expect(page.locator('#flash_notice')).toHaveText('Successful deletion.')
    await expect(instanceRow(page, GHE.name)).toHaveCount(0)
  })

  test('deleting a default instance or one with pull requests is confirmed on a page', async ({ page, request, baseURL }) => {
    await page.goto('/settings/plugin/redmine_pull_requests')
    await instanceRow(page, 'GitLab').getByRole('link', { name: 'Delete' }).click()
    const warning = page.locator('#pull-request-instance-destroy .warning')
    await expect(warning).toContainText(`It is the default GitLab instance: webhooks sent to ${new URL('/pull_requests/gitlab/webhook', baseURL).href}`)
    await expect(warning).toContainText("This can't be undone.")
    // not without ticking the checkbox
    await page.getByRole('button', { name: 'Delete' }).click()
    await expect(page.getByRole('checkbox', { name: 'Yes, delete GitLab' })).toBeVisible()
    await page.getByRole('link', { name: 'Cancel' }).click()
    await expect(instanceRow(page, 'GitLab')).toHaveCount(1)

    const { id } = await createInstance(page, 'github', GHE)
    const issues = [await createIssue(request), await createIssue(request)]
    for (const issue of issues) {
      const linked = await request.post(`/issues/${issue.id}/pull_requests.json`, {
        headers: dev, data: { pull_request: { url: `${GHE.webUrl}/acme/web/pull/42` } },
      })
      expect(linked.status()).toBe(201)
    }
    const project = await createProject(request)
    await createConnection(page, project, { instance: GHE.name, path: 'acme' })
    await createConnection(page, project, { instance: GHE.name, path: 'mona' })
    const journals = await Promise.all(issues.map((issue) => getJournals(request, issue.id)))

    await page.goto('/settings/plugin/redmine_pull_requests')
    await expect(instanceRow(page, GHE.name).locator('.pr-instances__count')).toHaveText('1')
    // a forged deletion without confirmation only shows the confirmation
    const forged = await page.request.delete(`/pull_request_instances/${id}`, {
      headers: { 'X-CSRF-Token': await page.locator('meta[name=csrf-token]').getAttribute('content') },
    })
    expect(await forged.text()).toContain('1 pull request is linked to 2 issues.')
    await expect(instanceRow(page, GHE.name)).toHaveCount(1)

    // what is removed from Redmine and what is not, nothing about the default instance
    await instanceRow(page, GHE.name).getByRole('link', { name: 'Delete' }).click()
    await expect(warning.locator('p')).toHaveText([
      `${GHE.name} (GitHub, ${GHE.webUrl})`,
      '1 pull request is linked to 2 issues. Deleting the instance removes these pull requests and their links from Redmine. ' +
        'The issues and the pull requests on GitHub are not changed. 2 project connections are removed as well. ' +
        "This can't be undone.",
      `Yes, delete ${GHE.name}`,
    ])

    await deleteInstance(page, GHE.name)
    for (const [index, issue] of issues.entries()) {
      expect(await linkedPullRequests(request, issue)).toEqual([])
      // the issues themselves are not changed
      expect(await getJournals(request, issue.id)).toEqual(journals[index])
    }
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await expect(page.locator('#pull-request-connections tbody tr')).toHaveCount(0)
  })

  test('the confirmation is shown in the language of the admin', async ({ page, request }) => {
    await deleteInstance(page, 'Self-managed GitLab')
    const { id } = await createInstance(page, 'gitlab', { name: 'Self-managed GitLab', webUrl: 'https://git.example.com' })
    const project = await createProject(request)
    await createConnection(page, project, { instance: 'Self-managed GitLab', path: 'acme' })
    const { users: [user] } = await (await request.get('/users.json?name=admin', { headers: admin })).json()
    const language = (value) => request.put(`/users/${user.id}.json`, { headers: admin, data: { user: { language: value } } })
    await language('de')
    try {
      await page.goto(`/pull_request_instances/${id}/edit`)
      await page.getByRole('link', { name: 'Löschen' }).click()
      await expect(page.locator('#pull-request-instance-destroy .warning p').nth(1))
        .toHaveText('1 Projektverbindung wird ebenfalls entfernt. Das kann nicht rückgängig gemacht werden.')
      await expect(page.getByRole('checkbox', { name: 'Ja, Self-managed GitLab löschen' })).toBeVisible()
    } finally {
      await language('')
      await deleteInstance(page, 'Self-managed GitLab')
    }
  })
})

test.describe('environment variables', () => {
  test('override the stored token of the default instance only', async ({ page, request }) => {
    const mr = 'https://gitlab.com/acme/platform/web/-/merge_requests/12'
    const link = async (url) => request.post(`/issues/${(await createIssue(request)).id}/pull_requests.json`, {
      headers: dev, data: { pull_request: { url } },
    })
    const setToken = async (token) => {
      await editInstance(page, 'GitLab')
      await page.locator('#pull_request_instance_token').fill(token)
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
    }

    await editInstance(page, 'GitLab')
    await expect(page.locator('.pr-instance-env')).toHaveText('Set by REDMINE_PR_GITLAB_TOKEN, the stored value is not used.')
    await setToken('wrong-token')
    try {
      expect((await link(mr)).status()).toBe(201)
    } finally {
      await setToken('e2e-gitlab-token')
    }

    // another GitLab instance needs a token of its own
    const name = 'Self-managed GitLab'
    await createInstance(page, 'gitlab', { name, webUrl: 'https://git.example.com', apiUrl: 'http://mock-api:4010/api/v4' })
    try {
      await editInstance(page, name)
      await expect(page.locator('.pr-instance-env')).toHaveCount(0)
      const response = await link('https://git.example.com/acme/platform/web/-/merge_requests/12')
      expect(response.status()).toBe(422)
      expect((await response.json()).errors).toEqual([`Could not load acme/platform/web!12 from ${name} (401 Unauthorized).`])
    } finally {
      await deleteInstance(page, name)
    }
  })
})

test.describe('several instances', () => {
  test('the same repository and number on two instances are two pull requests', async ({ page: admin, browser, request }) => {
    await createInstance(admin, 'github', GHE)
    const issue = await createIssue(request)
    const page = await browser.newPage()
    await login(page, USERS.dev)
    await page.goto(`/issues/${issue.id}`)
    await linkPullRequests(page, [
      'https://github.com/acme/web/pull/42', `${GHE.webUrl}/acme/web/pull/42`, 'https://gitlab.com/acme/platform/web/-/merge_requests/12',
    ])
    const rows = panel(page).locator('.pr')
    await expect(rows).toHaveCount(3)

    // two GitHub instances: their pull requests are named by instance, the GitLab one is not
    const github = rows.filter({ hasText: 'Add OAuth login with GitHub and Google' })
    const enterprise = rows.filter({ hasText: 'Add SAML single sign-on' })
    await expect(github.locator('.pr-compact-repo')).toHaveText('GitHubacme/web')
    await expect(enterprise.locator('.pr-compact-repo')).toHaveText(`${GHE.name}acme/web`)
    await expect(rows.filter({ hasText: '!12' }).locator('.pr-instance')).toHaveCount(0)
    await enterprise.getByRole('button', { name: 'Show details' }).click()
    await expect(enterprise.getByRole('link', { name: `${GHE.name}: acme/web`, exact: true })).toHaveAttribute('href', `${GHE.webUrl}/acme/web`)
    await expect(enterprise.getByRole('link', { name: `Refresh from ${GHE.name}` })).toBeVisible()

    const pullRequests = await linkedPullRequests(request, issue)
    const byInstance = Object.fromEntries(pullRequests.map((pr) => [pr.instance.name, pr]))
    expect(Object.keys(byInstance).sort()).toEqual(['GitHub', GHE.name, 'GitLab'])
    expect(byInstance.GitHub).toMatchObject({ provider: 'github', reference: 'acme/web#42', title: 'Add OAuth login with GitHub and Google' })
    expect(byInstance[GHE.name]).toMatchObject({ provider: 'github', reference: 'acme/web#42', url: `${GHE.webUrl}/acme/web/pull/42` })
    expect(byInstance.GitHub.id).not.toBe(byInstance[GHE.name].id)

    // refreshed with the token of its instance (the mock API checks it)
    await updateGithubPullRequest(request, 'acme/web#42', { title: 'Changed on github.com only' })
    const refreshed = await request.post(`/issues/${issue.id}/pull_requests/${byInstance[GHE.name].id}/refresh.json`, { headers: dev })
    expect((await refreshed.json()).pull_request.title).toBe('Add SAML single sign-on')
  })

  test('a pasted URL needs an instance with its host and path', async ({ page, request }) => {
    const issue = await createIssue(request)
    const url = `${GHE.webUrl}/acme/web/pull/42`
    const link = () => request.post(`/issues/${issue.id}/pull_requests.json`, { headers: dev, data: { pull_request: { url } } })
    const rejected = await link()
    expect(rejected.status()).toBe(422)
    expect((await rejected.json()).errors).toEqual([`${url} is not a GitHub pull request or GitLab merge request URL.`])

    await createInstance(page, 'github', GHE)
    expect((await link()).status()).toBe(201)
    // github.com still goes to its own instance
    const other = await request.post(`/issues/${issue.id}/pull_requests.json`, {
      headers: dev, data: { pull_request: { url: 'https://github.com/acme/web/pull/42' } },
    })
    expect((await other.json()).pull_requests[0].instance.name).toBe('GitHub')
  })

  test('each instance has its own webhook URL and secret', async ({ page, request }) => {
    const { webhook } = await createInstance(page, 'github', GHE)
    const issue = await createIssue(request)
    const number = uniqueNumber()
    const options = { number, title: 'Enterprise change', body: `refs #${issue.id}` }
    const payload = pullRequestPayload('opened', options)
    payload.pull_request.html_url = `${GHE.webUrl}/acme/web/pull/${number}`

    // signed with the secret of another instance
    expect((await sendWebhook(request, payload, { url: webhook })).status()).toBe(401)
    const delivered = await sendWebhook(request, payload, { url: webhook, secret: GHE.secret })
    expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    // the same pull request on github.com, by the old URL of the default instance
    const legacy = await sendWebhook(request, pullRequestPayload('opened', options), { secret: WEBHOOK_SECRET })
    expect(await legacy.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })

    const pullRequests = await linkedPullRequests(request, issue)
    expect(pullRequests).toHaveLength(2)
    expect(pullRequests.map((pr) => [pr.instance.name, pr.url])).toEqual(expect.arrayContaining([
      ['GitHub', `https://github.com/acme/web/pull/${number}`],
      [GHE.name, `${GHE.webUrl}/acme/web/pull/${number}`],
    ]))

    // review and checks events only refresh the pull request of their instance
    const checked = await sendWebhook(request, {
      action: 'completed', check_suite: { head_sha: 'x', pull_requests: [{ number }] }, repository: { full_name: 'acme/web' },
    }, { url: webhook, secret: GHE.secret, event: 'check_suite' })
    expect(await checked.json()).toEqual({ status: 'queued', pull_requests: [`acme/web#${number}`] })

    // GitLab webhooks are verified by token, also on an instance URL
    const gitlab = await createInstance(page, 'gitlab', {
      name: 'Self-managed GitLab', webUrl: 'https://git.example.com', apiUrl: 'http://mock-api:4010/api/v4', secret: 'e2e-self-managed-secret',
    })
    try {
      const ping = (token, url) => sendGitlabWebhook(request, { object_kind: 'push' }, { event: 'Push Hook', token, url })
      expect((await ping(GITLAB_WEBHOOK_SECRET, gitlab.webhook)).status()).toBe(401)
      expect((await ping('e2e-self-managed-secret', gitlab.webhook)).status()).toBe(200)
      expect((await ping(GITLAB_WEBHOOK_SECRET)).status()).toBe(200)
    } finally {
      await deleteInstance(page, 'Self-managed GitLab')
    }
    expect((await request.post('/pull_requests/webhooks/0123456789abcdef0123', { data: '{}' })).status()).toBe(404)
  })

  test('the default instance receives the webhooks of the old URL', async ({ page, request }) => {
    await createInstance(page, 'github', { ...GHE, isDefault: true })
    try {
      await page.goto('/settings/plugin/redmine_pull_requests')
      await expect(instanceRow(page, 'GitHub').locator('.pr-instances__default .icon-checked')).toHaveCount(0)
      await expect(instanceRow(page, GHE.name).locator('.pr-instances__default .icon-checked')).toHaveCount(1)
      const ping = (secret) => sendWebhook(request, { zen: 'default' }, { event: 'ping', secret })
      expect((await ping(WEBHOOK_SECRET)).status()).toBe(401)
      expect((await ping(GHE.secret)).status()).toBe(200)
    } finally {
      await editInstance(page, 'GitHub')
      await page.locator('#pull_request_instance_is_default').check()
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
    }
    expect((await sendWebhook(request, { zen: 'default' }, { event: 'ping' })).status()).toBe(200)
  })
})

test.describe('the default instance', () => {
  test("can't be unticked, only moved to another instance", async ({ page }) => {
    await editInstance(page, 'GitHub')
    const checkbox = page.locator('#pull_request_instance_is_default')
    await expect(checkbox).toBeChecked()
    await expect(checkbox).toBeDisabled()
    await expect(checkbox).toHaveAccessibleDescription('The default GitHub instance. To change that, make another GitHub instance the default.')
    // saving keeps it the default
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    await expect(instanceRow(page, 'GitHub').locator('.pr-instances__default .icon-checked')).toHaveCount(1)

    // nor by a form changed by hand
    await editInstance(page, 'GitHub')
    await page.evaluate(() => {
      for (const input of document.querySelectorAll('[name="pull_request_instance[is_default]"]')) input.disabled = false
      document.getElementById('pull_request_instance_is_default').checked = false
    })
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(["The default instance can't be unticked: make another GitHub instance the default instead."])
    await page.goto('/settings/plugin/redmine_pull_requests')
    await expect(instanceRow(page, 'GitHub').locator('.pr-instances__default .icon-checked')).toHaveCount(1)

    // a new instance isn't the default unless ticked, its checkbox can be changed
    await createInstance(page, 'github', { name: GHE.name, webUrl: GHE.webUrl, apiUrl: GHE.apiUrl })
    await editInstance(page, GHE.name)
    await expect(page.locator('#pull_request_instance_is_default')).toBeEnabled()
    await expect(page.locator('#pull_request_instance_default_locked')).toHaveCount(0)
  })
})

test.describe('deleting an instance', () => {
  test('deletes its pull requests, links and activities in one statement each', async ({ page, request }) => {
    const { id, webhook } = await createInstance(page, 'github', { name: GHE.name, webUrl: GHE.webUrl, apiUrl: GHE.apiUrl, token: GHE.token, secret: GHE.secret })
    const issue = await createIssue(request)
    for (let i = 0; i < 3; i++) {
      const number = uniqueNumber()
      const payload = pullRequestPayload('opened', { number, title: `Bulk ${i}`, body: `refs #${issue.id}` })
      payload.pull_request.html_url = `${GHE.webUrl}/acme/web/pull/${number}`
      expect(await (await sendWebhook(request, payload, { secret: GHE.secret, url: webhook })).json()).toMatchObject({ linked_issues: [issue.id] })
    }
    expect(await linkedPullRequests(request, issue)).toHaveLength(3)

    const output = runRails(`
      deletes = Hash.new(0)
      subscriber = ActiveSupport::Notifications.subscribe('sql.active_record') do |*, payload|
        table = payload[:sql][/\\A\\s*DELETE FROM\\s+["\`]?(\\w+)/i, 1]
        deletes[table] += 1 if table
      end
      PullRequestInstance.find(${id}).destroy!
      ActiveSupport::Notifications.unsubscribe(subscriber)
      puts({ deletes: deletes, left: PullRequest.where(instance_id: ${id}).count }.to_json)
    `)
    const { deletes, left } = JSON.parse(output.trim().split('\n').pop())
    expect(left).toBe(0)
    for (const table of ['pull_requests', 'issue_pull_requests', 'pull_request_activities', 'pull_request_branches']) {
      expect(deletes[table], table).toBe(1)
    }
    expect(await linkedPullRequests(request, issue)).toEqual([])
  })
})
