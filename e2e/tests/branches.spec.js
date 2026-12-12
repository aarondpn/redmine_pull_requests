import { test, expect } from '@playwright/test'
import {
  ADMIN_API_KEY, API_KEYS, READONLY_TOKENS, USERS, WRITE_TOKENS, addMember, createConnection, createIssue, createProject,
  csrfToken, getJournals, login, mergeRequestPayload, mockCreated, mockRequests, openBranchForm, panel,
  pullRequestPayload, resetMockApi, sendGitlabWebhook, sendWebhook, setAllowedRepositories, setPluginSettings, submitBranchForm,
  uniqueNumber,
} from './helpers.js'

// Creating branches (GitHub) and branches with draft merge requests (GitLab)
// from issues, with the access token of a connection. Every test uses
// projects of its own; the repositories are those of mock-api/server.mjs.

const admin = { 'X-Redmine-API-Key': ADMIN_API_KEY }
const ZWSP = '\u200B'

function apiCreate(request, issue, branch, key = API_KEYS.dev) {
  return request.post(`/issues/${issue.id}/pull_request_branches.json`, { headers: { 'X-Redmine-API-Key': key }, data: { branch } })
}

async function linkedPullRequests(request, issue) {
  return (await (await request.get(`/issues/${issue.id}/pull_requests.json`, { headers: admin })).json()).pull_requests
}

// A project whose manager connected it, with a write token unless given
async function connectedProject(page, request, connection, { parent } = {}) {
  const project = await createProject(request, parent ? { parent: parent.id } : {})
  await login(page, USERS.manager)
  const created = await createConnection(page, project, { token: WRITE_TOKENS[connection.instance === 'GitLab' ? 'gitlab' : 'github'], ...connection })
  return { project, connection: created }
}

test.beforeEach(async ({ request }) => {
  await resetMockApi(request)
})

test.describe('GitLab', () => {
  test('creates the branch and a draft merge request, linked by the user', async ({ page, browser, request }) => {
    const { project, connection } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Fix login for @alice' })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    // nothing is loaded from GitLab until the form is opened
    expect(await mockRequests(request)).toEqual([])

    await openBranchForm(dev)
    const form = dev.locator('#new-pull-request-branch-form')
    // the group's projects with subgroups, without archived ones
    await expect(form.locator('#pull_request_branch_repository option')).toHaveText(['acme/platform/flaky', 'acme/platform/tools/cli', 'acme/platform/web'])
    expect(await mockRequests(request)).toContain('GET /api/v4/groups/acme%2Fplatform/projects')
    await expect(form.locator('[type="submit"]')).toHaveValue('Create merge request')
    await expect(form.locator('#pull_request_branch_name')).toHaveValue(`${issue.id}-fix-login-for-alice`)

    await submitBranchForm(dev, { repository: 'acme/platform/web' })
    await expect(dev.locator('#new-pull-request-branch-form')).toHaveCount(0)
    const card = panel(dev).locator('.pr')
    await expect(card).toHaveCount(1)
    await expect(card).toHaveAttribute('data-status', 'draft')
    await expect(card.locator('.pr-title')).toHaveText(`Draft: ${issue.tracker.name} #${issue.id}: Fix login for @${ZWSP}alice`)
    await expect(card.locator('.pr-summary')).toContainText(`dana wants to merge 0 commits into main from ${issue.id}-fix-login-for-alice`)
    await expect(panel(dev).locator('.pr-branch-list')).toHaveCount(0)

    const [created] = (await mockCreated(request)).filter((entry) => entry.mergeRequest)
    expect(created).toMatchObject({ repository: 'acme/platform/web', source_branch: `${issue.id}-fix-login-for-alice`, target_branch: 'main' })
    // the mention of the subject doesn't notify anyone, the description references the issue
    expect(created.title).toBe(`Draft: ${issue.tracker.name} #${issue.id}: Fix login for @${ZWSP}alice`)
    expect(created.description).toBe(`Refs #${issue.id}\n\nhttp://localhost:3000/issues/${issue.id}`)

    const [pullRequest] = await linkedPullRequests(request, issue)
    expect(pullRequest).toMatchObject({
      reference: `acme/platform/web!${created.mergeRequest}`, draft: true, link_source: 'manual',
      linked_by: { name: 'Dana Tester' }, head_ref: `${issue.id}-fix-login-for-alice`, base_ref: 'main', author: { login: 'dana' },
    })

    // the webhook of the new merge request changes nothing
    const delivered = await sendGitlabWebhook(request, mergeRequestPayload('open', {
      project: 'acme/platform/web', iid: created.mergeRequest, title: created.title, description: created.description,
      branch: created.source_branch, draft: true, user: 'dana',
    }), { url: connection.webhook, token: connection.secret })
    expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [] })
    const pullRequests = await linkedPullRequests(request, issue)
    expect(pullRequests).toHaveLength(1)
    expect(pullRequests[0]).toMatchObject({ link_source: 'manual', linked_by: { name: 'Dana Tester' } })
  })

  test('no history note for the draft merge request', async ({ page, browser, request }) => {
    const { project, connection } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Quiet draft' })
    const adminPage = await browser.newPage()
    await login(adminPage, USERS.admin)
    await setPluginSettings(adminPage, { issue_notes: true })
    try {
      const response = await apiCreate(request, issue, { repository: 'acme/platform/web' })
      expect(response.status()).toBe(201)
      const { pull_request: pullRequest } = await response.json()
      const delivered = await sendGitlabWebhook(request, mergeRequestPayload('open', {
        project: 'acme/platform/web', iid: pullRequest.number, title: pullRequest.title, description: `Refs #${issue.id}`,
        branch: pullRequest.head_ref, draft: true,
      }), { url: connection.webhook, token: connection.secret })
      expect(await delivered.json()).toMatchObject({ status: 'processed', updated_issues: [] })
      expect(await getJournals(request, issue.id)).toEqual([])
    } finally {
      await setPluginSettings(adminPage, { issue_notes: false })
    }
  })

  test('a merge request that fails leaves the branch on the issue', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Flaky pipeline' })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    await submitBranchForm(dev, { repository: 'acme/platform/flaky' })

    const name = `${issue.id}-flaky-pipeline`
    await expect(panel(dev).locator('.pr-errors')).toHaveText(
      `The branch ${name} was created, but GitLab could not create the merge request (500 Internal Server Error). It can be created from the branch below.`)
    const row = panel(dev).locator('.pr--branch')
    await expect(row).toHaveClass(/pr--branch-failed/)
    await expect(row.locator('.pr-branch-title')).toHaveText(name)
    await expect(row.locator('.pr-branch-error')).toHaveText('GitLab could not create the merge request: 500 Internal Server Error')
    await expect(row.locator('.pr-state')).toHaveText('Merge request failed')
    const url = new URL(await row.getByRole('link', { name: 'Create merge request' }).getAttribute('href'))
    expect(url.origin + url.pathname).toBe('https://gitlab.com/acme/platform/flaky/-/merge_requests/new')
    expect(url.searchParams.get('merge_request[source_branch]')).toBe(name)
    expect(url.searchParams.get('merge_request[target_branch]')).toBe('main')
    expect(url.searchParams.get('merge_request[title]')).toBe(`Draft: ${issue.tracker.name} #${issue.id}: Flaky pipeline`)
    expect(url.searchParams.get('merge_request[description]')).toContain(`Refs #${issue.id}`)

    await dev.reload()
    await expect(panel(dev).locator('.pr--branch-failed')).toHaveCount(1)
    dev.once('dialog', (dialog) => dialog.accept())
    await panel(dev).getByRole('button', { name: 'Remove the branch from this issue' }).click()
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(0)
    await dev.reload()
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(0)
  })
})

test.describe('GitHub', () => {
  test('creates the branch, the link to open the pull request stays until it is linked', async ({ page, browser, request }) => {
    const { project, connection } = await connectedProject(page, request, { path: 'acme' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Add dark mode' })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    const form = dev.locator('#new-pull-request-branch-form')
    // the organization's repositories, without archived ones and those the token may not push to
    await expect(form.locator('#pull_request_branch_repository option')).toHaveText(['acme/api', 'acme/web'])
    await expect(form.locator('[type="submit"]')).toHaveValue('Create branch')
    await expect(form.locator('#pull_request_branch_base')).toHaveValue('trunk')

    // another repository: its default branch, its branches as suggestions
    const option = form.locator('#pull_request_branch_repository option', { hasText: 'acme/web' })
    await form.locator('#pull_request_branch_repository').selectOption(await option.getAttribute('value'))
    await expect(form.locator('#pull_request_branch_base')).toHaveValue('main')
    await expect(form.locator('#pull-request-branch-bases option')).toHaveCount(3)
    expect(await form.locator('#pull-request-branch-bases option').evaluateAll((options) => options.map((o) => o.value)))
      .toEqual(['main', 'develop', 'release/1.0'])

    const name = `${issue.id}-add-dark-mode`
    await submitBranchForm(dev, { base: 'develop' })
    const row = panel(dev).locator('.pr--branch')
    await expect(row.locator('.pr-branch-title')).toHaveText(name)
    await expect(row.locator('.pr-summary')).toHaveText(/^Dana Tester created the branch from develop .* ago\. Push a commit, then open the pull request\.$/)
    await expect(row.locator('.pr-state')).toHaveText('No pull request yet')
    expect(await mockCreated(request)).toEqual([{ provider: 'github', repository: 'acme/web', branch: name, sha: 'acme-web-develop-sha' }])

    // survives a reload
    await dev.reload()
    const link = panel(dev).locator('.pr--branch').getByRole('link', { name: 'Open pull request' })
    const url = new URL(await link.getAttribute('href'))
    expect(url.origin + url.pathname).toBe(`https://github.com/acme/web/compare/develop...${name}`)
    expect(url.searchParams.get('quick_pull')).toBe('1')
    expect(url.searchParams.get('title')).toBe(`${issue.tracker.name} #${issue.id}: Add dark mode`)
    expect(url.searchParams.get('body')).toBe(`Refs #${issue.id}\n\nhttp://localhost:3000/issues/${issue.id}`)

    // the webhook links the pull request by its branch name, the branch row goes
    const number = uniqueNumber()
    const delivered = await sendWebhook(request, pullRequestPayload('opened', {
      repo: 'acme/web', number, title: 'Dark mode', body: '', branch: name, base: 'develop',
    }), connection)
    expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    await dev.reload()
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(0)
    await expect(panel(dev).locator('.pr .pr-number')).toHaveText([`#${number}`])
  })

  test('the confirmation of deleting the instance counts the branches, they stay on GitHub', async ({ page: manager, browser, request }) => {
    const { project } = await connectedProject(manager, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Kept branch' })
    expect((await apiCreate(request, issue, { repository: 'acme/web' })).status()).toBe(201)

    // the default GitHub instance has the branches of the other tests as well
    const page = await browser.newPage()
    await login(page, USERS.admin)
    await page.goto('/settings/plugin/redmine_pull_requests')
    await page.locator('#pull-request-instances tr[data-provider="github"]').getByRole('link', { name: 'Delete' }).click()
    await expect(page.locator('#pull-request-instance-destroy .warning')).toContainText(
      /(1 branch created from an issue is|\d+ branches created from issues are) removed from Redmine as well, (it stays|they stay) on GitHub\. This can't be undone\./)
    await page.getByRole('link', { name: 'Cancel' }).click()
    await expect(page.locator('#pull-request-instances tr[data-provider="github"]')).toHaveCount(1)
  })

  test('owners that are no organization offer the repositories of the user', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'octo' })
    const issue = await createIssue(request, { project: project.identifier })
    await page.goto(`/issues/${issue.id}`)
    await openBranchForm(page)
    // with private ones, the token belongs to the user
    await expect(page.locator('#pull_request_branch_repository option')).toHaveText(['octo/dotfiles', 'octo/notes'])
  })
})

test.describe('templates', () => {
  test('the project overrides the global default, subprojects use the global default', async ({ page, request }) => {
    const parent = await createProject(request)
    const child = await createProject(request, { parent: parent.id })
    await login(page, USERS.admin)
    await page.goto('/settings/plugin/redmine_pull_requests')
    // the built-in defaults as placeholders
    await expect(page.locator('#pull_request_branch_name_template')).toHaveAttribute('placeholder', '{{issue.id}}-{{issue.subject}}')
    await expect(page.locator('#pull_request_title_template')).toHaveAttribute('placeholder', '{{issue.tracker}} #{{issue.id}}: {{issue.subject}}')
    try {
      await page.locator('#pull_request_branch_name_template').fill('feature/{{issue.id}}-{{issue.subject}}')
      await page.locator('#pull_request_title_template').fill('{{issue.subject}} ({{project.identifier}})')
      await page.getByRole('button', { name: 'Apply' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()

      for (const p of [parent, child]) await createConnection(page, p, { path: 'acme/web', token: WRITE_TOKENS.github })
      await page.goto(`/projects/${parent.identifier}/settings/pull_requests`)
      // the global default as placeholder
      await expect(page.locator('#pull_request_branch_name_template')).toHaveAttribute('placeholder', 'feature/{{issue.id}}-{{issue.subject}}')
      await page.locator('#pull_request_branch_name_template').fill('{{user.login}}/{{issue.id}}-{{issue.priority}}-{{issue.subject}}')
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
      await expect(page.locator('#pull_request_branch_name_template')).toHaveValue('{{user.login}}/{{issue.id}}-{{issue.priority}}-{{issue.subject}}')

      const issue = await createIssue(request, { project: parent.identifier, subject: 'Export to CSV' })
      const childIssue = await createIssue(request, { project: child.identifier, subject: 'Export to CSV' })
      const created = await (await apiCreate(request, issue, { repository: 'acme/web' })).json()
      expect(created.branch).toMatchObject({ name: `dev/${issue.id}-normal-export-to-csv`, title: `Export to CSV (${parent.identifier})` })
      const createdInChild = await (await apiCreate(request, childIssue, { repository: 'acme/web' })).json()
      expect(createdInChild.branch).toMatchObject({ name: `feature/${childIssue.id}-export-to-csv`, title: `Export to CSV (${child.identifier})` })
    } finally {
      await page.goto('/settings/plugin/redmine_pull_requests')
      await page.locator('#pull_request_branch_name_template').fill('')
      await page.locator('#pull_request_title_template').fill('')
      await page.getByRole('button', { name: 'Apply' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
    }
  })

  test('unknown variables and invalid branch names are not saved', async ({ page, browser, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    await page.goto('/settings/plugin/redmine_pull_requests')
    await page.locator('#pull_request_branch_name_template').fill('{{issue.id}}-{{issue.summary}}')
    await page.locator('#pull_request_description_template').fill('Refs #{{issue.id}} by {{ author }}')
    await page.locator('#settings_link_bare_refs').setChecked(false)
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText([
      'Branch name: unknown variables {{issue.summary}}', 'Description: unknown variables {{author}}',
    ])
    // shown as entered, nothing saved
    await expect(page.locator('#pull_request_branch_name_template')).toHaveValue('{{issue.id}}-{{issue.summary}}')
    await page.goto('/settings/plugin/redmine_pull_requests')
    await expect(page.locator('#pull_request_branch_name_template')).toHaveValue('')
    await expect(page.locator('#settings_link_bare_refs')).toBeChecked()

    const manager = await browser.newPage()
    await login(manager, USERS.manager)
    await manager.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await manager.locator('#pull_request_branch_name_template').fill('feature branch/{{issue.id}}')
    await manager.locator('#pull_request_title_template').fill('{{issue.subject}} {{issue.labels}}')
    await manager.getByRole('button', { name: 'Save' }).click()
    await expect(manager.locator('#errorExplanation li')).toHaveText([
      'Branch name does not result in a valid branch name', 'Title: unknown variables {{issue.labels}}',
    ])
  })

  test('branch names are slugs of the subject, titles and descriptions neutralise mentions', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const create = async (subject) => {
      const issue = await createIssue(request, { project: project.identifier, subject })
      const response = await apiCreate(request, issue, { repository: 'acme/web' })
      expect(response.status()).toBe(201)
      return [issue, (await response.json()).branch]
    }

    let [issue, branch] = await create('Größe der Übersicht: Fehler (v2.1)!')
    expect(branch.name).toBe(`${issue.id}-grosse-der-ubersicht-fehler-v2-1`)
    ;[issue, branch] = await create('日本語のタイトル')
    expect(branch.name).toBe(String(issue.id))
    ;[issue, branch] = await create('Login 失败 when @bob clicks "Save" & fixes #1')
    expect(branch.name).toBe(`${issue.id}-login-when-bob-clicks-save-fixes-1`)
    expect(branch.title).toBe(`${issue.tracker.name} #${issue.id}: Login 失败 when @${ZWSP}bob clicks "Save" & fixes #${ZWSP}1`)
    ;[issue, branch] = await create('Refactor the session handling of the authentication middleware so that tokens expire')
    expect(branch.name).toBe(`${issue.id}-refactor-the-session-handling-of-the-authentication`)
    expect(branch.name.length).toBeLessThanOrEqual(60)
  })

  test('branch names typed by the user are checked, not changed', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Typed names' })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    const errors = dev.locator('#pull-request-branch-errors')

    for (const name of ['my branch', 'feature/../x', 'release.lock', '/leading', 'what?']) {
      await submitBranchForm(dev, { name })
      await expect(errors).toContainText(`“${name}” is not a valid branch name`)
    }
    // exists on GitHub
    await submitBranchForm(dev, { name: 'develop' })
    await expect(errors).toHaveText('The branch develop already exists in acme/web (GitHub: 422 Reference already exists).')
    await expect(dev.locator('#pull_request_branch_name')).toHaveValue('develop')
    expect(await mockCreated(request)).toEqual([])

    // slashes are fine
    await submitBranchForm(dev, { name: `feature/${issue.id}-typed` })
    await expect(panel(dev).locator('.pr--branch .pr-branch-title')).toHaveText(`feature/${issue.id}-typed`)
  })
})

test.describe('errors of GitHub and GitLab', () => {
  test('a token without write access', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform/web', token: READONLY_TOKENS.gitlab })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Read only' })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    // a GitLab project path offers the project
    await expect(dev.locator('#pull_request_branch_repository option')).toHaveText(['acme/platform/web'])
    await submitBranchForm(dev)
    await expect(dev.locator('#pull-request-branch-errors')).toHaveText(
      'The access token of the connection GitLab: acme/platform/web has no write access to acme/platform/web ' +
      '(GitLab: 403 insufficient_scope: The request requires higher privileges than provided by the access token.). ' +
      'Creating branches needs a token with write access: on GitHub Contents, read and write; on GitLab the api scope and at least the Developer role.')
    // only users who may change the connection get a link to it
    await expect(dev.locator('#pull-request-branch-errors a')).toHaveCount(0)
  })

  test('shown in the language of the user', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Sprache' })
    const { users: [user] } = await (await request.get('/users.json?name=dev', { headers: admin })).json()
    const language = (value) => request.put(`/users/${user.id}.json`, { headers: admin, data: { user: { language: value } } })
    await language('de')
    try {
      const dev = await browser.newPage()
      await login(dev, USERS.dev)
      await dev.goto(`/issues/${issue.id}`)
      await openBranchForm(dev)
      await expect(dev.locator('#new-pull-request-branch-form [type="submit"]')).toHaveValue('Branch erstellen')
      await submitBranchForm(dev, { name: 'develop' })
      await expect(dev.locator('#pull-request-branch-errors')).toHaveText(
        'Der Branch develop existiert bereits in acme/web (GitHub: 422 Reference already exists).')
    } finally {
      await language('')
    }
  })
})

test.describe('permissions', () => {
  test('need the permission in the issue\'s project and a connection with a token', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier })
    await addMember(request, project, 'reporter', 'Reporter')

    const reporter = await browser.newPage()
    await login(reporter, USERS.reporter)
    await reporter.goto(`/issues/${issue.id}`)
    await expect(panel(reporter).locator('[data-pr-branch-toggle]')).toHaveCount(0)
    expect((await apiCreate(request, issue, { repository: 'acme/web' }, API_KEYS.reporter)).status()).toBe(403)
    expect((await reporter.goto(`/issues/${issue.id}/pull_request_branches/new`)).status()).toBe(403)

    // without a token the connection can't create
    const noToken = await createProject(request)
    await createConnection(page, noToken, { path: 'acme/web' })
    const noTokenIssue = await createIssue(request, { project: noToken.identifier })
    await page.goto(`/issues/${noTokenIssue.id}`)
    await expect(panel(page).locator('[data-pr-branch-toggle]')).toHaveCount(0)
    await expect(panel(page).locator('.pr-branches-hint')).toHaveText(
      'To create branches from issues, add a connection with an access token in the project settings. Configure connections')
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${noTokenIssue.id}`)
    await expect(panel(dev).locator('[data-pr-branch-toggle]')).toHaveCount(0)
    await expect(panel(dev).locator('.pr-branches-hint')).toHaveCount(0)
    const rejected = await apiCreate(request, noTokenIssue, { repository: 'acme/web' })
    expect(rejected.status()).toBe(422)
    expect((await rejected.json()).errors).toEqual(['acme/web is not covered by a connection with an access token in this project.'])
  })

  test('in a subproject with the connection of its parent', async ({ page, browser, request }) => {
    const { project: parent } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform/web', includeSubprojects: true })
    const child = await createProject(request, { parent: parent.id })
    const parentIssue = await createIssue(request, { project: parent.identifier })
    const childIssue = await createIssue(request, { project: child.identifier, subject: 'Inherited connection' })
    // reporter may only view in the parent, but create branches in the subproject
    await addMember(request, parent, 'reporter', 'Reporter')
    await addMember(request, child, 'reporter', 'Brancher')

    const reporter = await browser.newPage()
    await login(reporter, USERS.reporter)
    await reporter.goto(`/issues/${parentIssue.id}`)
    await expect(panel(reporter).locator('[data-pr-branch-toggle]')).toHaveCount(0)
    expect((await apiCreate(request, parentIssue, { repository: 'acme/platform/web' }, API_KEYS.reporter)).status()).toBe(403)

    await reporter.goto(`/issues/${childIssue.id}`)
    // no link form without "Manage pull requests"
    await expect(panel(reporter).locator('[data-pr-link-toggle]')).toHaveCount(0)
    await openBranchForm(reporter)
    await submitBranchForm(reporter)
    await expect(panel(reporter).locator('.pr')).toHaveCount(1)
    await expect(panel(reporter).locator('.pr-title')).toContainText('Inherited connection')
    expect((await linkedPullRequests(request, childIssue))[0]).toMatchObject({ link_source: 'manual', linked_by: { name: 'Remy Tester' } })
  })

  test('repositories no connection covers are rejected, also when posted by hand', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    // a GitHub repository path offers the repository
    const options = dev.locator('#pull_request_branch_repository option')
    await expect(options).toHaveText(['acme/web'])
    const [instanceId] = (await options.first().getAttribute('value')).split(':')

    for (const repository of [`${instanceId}:acme/api`, `${instanceId}:evil/web`, `${instanceId}:acme/web/../api`, '999999:acme/web', 'acme/web']) {
      const response = await dev.request.post(`/issues/${issue.id}/pull_request_branches`, {
        headers: { 'X-CSRF-Token': await csrfToken(dev) }, form: { repository, base: 'main', name: 'forged' },
      })
      expect(response.status()).toBe(422)
      expect(await response.text()).toContain('is not covered by a connection with an access token in this project.')
    }
    for (const branch of [{ repository: 'acme/api' }, { repository: 'acme/web', instance_id: 999999 }, { repository: ['acme/web'] }]) {
      const response = await apiCreate(request, issue, branch)
      expect(response.status()).toBe(422)
    }
    expect(await mockCreated(request)).toEqual([])
  })
})

test.describe('REST API', () => {
  test('GitHub: the branch with the link to open the pull request', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'API branch' })
    const response = await apiCreate(request, issue, { repository: 'acme/web', base: 'release/1.0' })
    expect(response.status()).toBe(201)
    const { branch } = await response.json()
    expect(branch).toMatchObject({
      provider: 'github', instance: { name: 'GitHub' }, repository: 'acme/web', name: `${issue.id}-api-branch`, base: 'release/1.0',
      branch_url: `https://github.com/acme/web/tree/${issue.id}-api-branch`, created_by: { name: 'Dana Tester' }, error: null,
    })
    expect(branch.url).toMatch(new RegExp(`^https://github.com/acme/web/compare/release/1.0\\.\\.\\.${issue.id}-api-branch\\?`))

    const listed = await (await request.get(`/issues/${issue.id}/pull_request_branches.json`, { headers: { 'X-Redmine-API-Key': API_KEYS.dev } })).json()
    expect(listed.branches.map((b) => b.id)).toEqual([branch.id])
    const xml = await (await request.get(`/issues/${issue.id}/pull_request_branches.xml`, { headers: admin })).text()
    expect(xml).toContain(`<name>${issue.id}-api-branch</name>`)

    expect((await request.delete(`/issues/${issue.id}/pull_request_branches/${branch.id}.json`, { headers: { 'X-Redmine-API-Key': API_KEYS.dev } })).status()).toBe(204)
    expect((await (await request.get(`/issues/${issue.id}/pull_request_branches.json`, { headers: admin })).json()).branches).toEqual([])
  })

  test('GitLab: the merge request', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'API merge request' })
    const response = await apiCreate(request, issue, { repository: 'acme/platform/web', base: 'release/1.0', name: 'feature/api-mr' })
    expect(response.status()).toBe(201)
    const { pull_request: pullRequest } = await response.json()
    expect(pullRequest).toMatchObject({
      provider: 'gitlab', repository: 'acme/platform/web', status: 'draft', head_ref: 'feature/api-mr', base_ref: 'release/1.0',
      title: `Draft: ${issue.tracker.name} #${issue.id}: API merge request`, link_source: 'manual', linked_by: { name: 'Dana Tester' },
    })
    expect((await linkedPullRequests(request, issue)).map((pr) => pr.id)).toEqual([pullRequest.id])

    // the failed merge request: 422 with the reason, the branch stays on the issue
    const failed = await apiCreate(request, issue, { repository: 'acme/platform/flaky' })
    expect(failed.status()).toBe(422)
    expect((await failed.json()).errors[0]).toMatch(/^The branch \d+-api-merge-request was created, but GitLab could not create the merge request/)
    const { branches } = await (await request.get(`/issues/${issue.id}/pull_request_branches.json`, { headers: admin })).json()
    expect(branches).toMatchObject([{ repository: 'acme/platform/flaky', error: '500 Internal Server Error' }])
  })
})

test.describe('the panel', () => {
  test('explains linking by URL in projects with connections but no allowed repositories', async ({ page, browser, request }) => {
    const project = await createProject(request)
    const issue = await createIssue(request, { project: project.identifier })
    await login(page, USERS.manager)
    await page.goto(`/issues/${issue.id}`)
    await expect(panel(page).locator('.pr-repositories-hint').first()).toContainText("No repositories are allowed in this project yet, so pull requests can't be linked.")

    await createConnection(page, project, { path: 'acme' })
    await page.goto(`/issues/${issue.id}`)
    await expect(panel(page).locator('.pr-repositories-hint').first()).toHaveText(
      "The project's connections link pull requests by webhook. To link them by URL as well, allow their repositories. Configure repositories")
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await expect(panel(dev).locator('.pr-repositories-hint')).toHaveText(
      "The project's connections link pull requests by webhook. Linking them by URL needs allowed repositories, which a project manager can set in the project settings.")

    // also with the connection of a parent project
    const child = await createProject(request, { parent: project.id })
    const childIssue = await createIssue(request, { project: child.identifier })
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await page.locator('#pull-request-connections').getByRole('link', { name: 'Edit' }).click()
    await page.getByLabel('Include subprojects').check()
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    await dev.goto(`/issues/${childIssue.id}`)
    await expect(panel(dev).locator('.pr-repositories-hint')).toContainText("The project's connections link pull requests by webhook.")
  })

  test('the form works without JavaScript', async ({ browser, page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'No script' })
    const context = await browser.newContext({ javaScriptEnabled: false })
    const dev = await context.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await panel(dev).getByRole('link', { name: 'Create branch' }).click()
    await expect(dev).toHaveURL(new RegExp(`/issues/${issue.id}/pull_request_branches/new$`))
    // without tooltips updated by the script, the description is shown below the form
    await expect(dev.locator('#pull_request_branch_hint')).toHaveText(new RegExp('^Creates the branch on GitHub\\. .*“Bug #' + issue.id + ': No script”'))
    await dev.locator('#pull_request_branch_name').fill('bad name')
    await dev.getByRole('button', { name: 'Create branch' }).click()
    await expect(dev.locator('#pull-request-branch-errors')).toContainText('“bad name” is not a valid branch name')
    await expect(dev.locator('#pull_request_branch_name')).toHaveValue('bad name')
    await dev.locator('#pull_request_branch_name').fill(`${issue.id}-no-script`)
    await dev.getByRole('button', { name: 'Create branch' }).click()
    await expect(dev.locator('#flash_notice')).toHaveText(`The branch ${issue.id}-no-script was created.`)
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(1)
    await context.close()
  })
})

test.describe('the form', () => {
  // Place and size of the fields and buttons of the form
  function boxes(form) {
    return form.locator('.pr-branch-form__field, [type="submit"], a.pr-button').evaluateAll((elements) => elements.map((element) => {
      const box = element.getBoundingClientRect()
      return { top: Math.round(box.top), left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width), height: Math.round(box.height) }
    }))
  }

  // What makes a field look like the field of the link form
  function look(locator) {
    return locator.evaluate((element) => {
      const style = getComputedStyle(element)
      return [style.height, style.borderTopWidth, style.borderTopStyle, style.borderTopColor, style.borderTopLeftRadius,
        style.paddingInlineStart, style.backgroundColor, style.fontFamily, style.fontSize].join(' ')
    })
  }

  test('is one row like the link form, the button describes what it creates in its tooltip', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme' })
    await createConnection(page, project, { instance: 'GitLab', path: 'acme/platform', token: WRITE_TOKENS.gitlab })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Export the report' })
    // no transitions of the border colour
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(`/issues/${issue.id}`)
    await panel(page).locator('[data-pr-link-toggle]').click()
    await page.locator('#pull_request_url').blur()
    const reference = await look(page.locator('#new-pull-request-form .pr-link-form__field'))
    const font = await page.locator('#pull_request_url').evaluate((element) => getComputedStyle(element).font)
    await page.locator('#new-pull-request-form').getByRole('link', { name: 'Cancel' }).click()

    await openBranchForm(page)
    const form = page.locator('#new-pull-request-branch-form')
    await expect(form.getByLabel('Repository', { exact: true })).toBeFocused()
    await form.getByLabel('Repository', { exact: true }).blur()
    // the same field as the link form's, the same font, no monospace
    const fields = form.locator('.pr-branch-form__field')
    await expect(fields).toHaveCount(3)
    for (const field of await fields.all()) expect(await look(field)).toBe(reference)
    for (const control of await form.locator('select, input[type="text"]').all()) {
      expect(await control.evaluate((element) => getComputedStyle(element).font)).toBe(font)
    }
    // fields and buttons on one line, as high as the link form's
    const placed = await boxes(form)
    expect(placed).toHaveLength(5)
    expect(new Set(placed.map((box) => box.top)).size).toBe(1)
    expect(new Set(placed.map((box) => box.height))).toEqual(new Set([32]))

    // the description is the tooltip and accessible description of the button, not shown below it
    const submit = form.locator('[type="submit"]')
    const title = `${issue.tracker.name} #${issue.id}: Export the report`
    const github = `Creates the branch on GitHub. A pull request needs commits: push to the branch, then open the pull request “${title}” from the link that appears here. The webhook links it to this issue.`
    await expect(form.locator('#pull_request_branch_hint')).toBeHidden()
    await expect(submit).toHaveValue('Create branch')
    await expect(submit).toHaveAttribute('title', github)
    await expect(submit).toHaveAccessibleDescription(github)
    // the hint about linking by URL is left out while only this form is open
    const hint = panel(page).locator('.pr-repositories-hint')
    await expect(hint).toBeHidden()

    // GitLab: the merge request, with its title in the description
    const select = form.locator('#pull_request_branch_repository')
    await select.selectOption(await select.locator('option', { hasText: /^acme\/platform\/tools\/cli$/ }).getAttribute('value'))
    const gitlab = `Creates the branch and the draft merge request “Draft: ${title}” on GitLab and links it to this issue.`
    await expect(submit).toHaveValue('Create merge request')
    await expect(submit).toHaveAttribute('title', gitlab)
    await expect(submit).toHaveAccessibleDescription(gitlab)
    await expect(select).toHaveAttribute('title', 'acme/platform/tools/cli')

    // the keyboard follows the row
    await select.focus()
    for (const control of [form.getByLabel('Base branch', { exact: true }), form.getByLabel('Branch name', { exact: true }), submit, form.getByRole('link', { name: 'Cancel' })]) {
      await page.keyboard.press('Tab')
      await expect(control).toBeFocused()
    }

    // the hint is back with the link form and once the form is closed
    await panel(page).locator('[data-pr-link-toggle]').click()
    await expect(hint).toBeVisible()
    await page.locator('#new-pull-request-form').getByRole('link', { name: 'Cancel' }).click()
    await expect(hint).toBeHidden()
    await form.getByRole('link', { name: 'Cancel' }).click()
    await expect(hint).toBeVisible()
    await expect(panel(page).locator('[data-pr-branch-toggle]')).toBeFocused()
  })

  test('shows that the form and the branches of another repository are loaded', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme' })
    const issue = await createIssue(request, { project: project.identifier })
    await page.goto(`/issues/${issue.id}`)
    let answerForm
    const formAnswered = new Promise((resolve) => { answerForm = resolve })
    await page.route('**/pull_request_branches/new*', async (route) => { await formAnswered; await route.continue() })
    await panel(page).locator('[data-pr-branch-toggle]').click()
    const loading = panel(page).locator('.pr-branch-form--loading')
    await expect(loading).toHaveText('Loading...')
    await expect(loading).toHaveAttribute('role', 'status')
    // in place of Redmine's indicator
    await expect(page.locator('#ajax-indicator')).toBeHidden()
    answerForm()
    await expect(page.locator('#new-pull-request-branch-form')).toBeVisible()
    await expect(loading).toHaveCount(0)
    await expect(page.locator('#pull_request_branch_repository')).toBeFocused()

    let answerBranches
    const branchesAnswered = new Promise((resolve) => { answerBranches = resolve })
    await page.route('**/pull_request_branches/branches*', async (route) => { await branchesAnswered; await route.continue() })
    const select = page.locator('#pull_request_branch_repository')
    await select.selectOption(await select.locator('option', { hasText: /^acme\/web$/ }).getAttribute('value'))
    const base = page.locator('#pull_request_branch_base')
    await expect(base).toHaveValue('main')
    await expect(base).toHaveAttribute('aria-busy', 'true')
    await expect(page.locator('.pr-branch-form__field--base')).toHaveClass(/is-loading/)
    answerBranches()
    await expect(page.locator('#pull-request-branch-bases option')).toHaveCount(3)
    await expect(base).not.toHaveAttribute('aria-busy')
    await expect(page.locator('.pr-branch-form__field--base')).not.toHaveClass(/is-loading/)
  })

  test('long names take the rest of the row, small screens stack the fields', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { instance: 'GitLab', path: 'northwind' })
    const issue = await createIssue(request, {
      project: project.identifier, subject: 'Export the monthly time report as CSV with per-project totals and overtime',
    })
    await page.goto(`/issues/${issue.id}`)
    await openBranchForm(page)
    const form = page.locator('#new-pull-request-branch-form')
    await expect(form.locator('#pull_request_branch_repository option')).toHaveText([
      'northwind/commerce-platform/checkout-service', 'northwind/commerce-platform/payment-gateway-adapters',
    ])
    expect((await form.locator('#pull_request_branch_name').inputValue()).length).toBeGreaterThan(50)
    // still one row, the long path is cut, its tooltip is the whole path
    const row = await form.locator('.pr-branch-form__row').boundingBox()
    const placed = await boxes(form)
    expect(new Set(placed.map((box) => box.top)).size).toBe(1)
    const [repository, base, name, submit] = placed
    expect(name.width).toBeGreaterThan(base.width)
    expect(repository.width).toBeLessThan(name.width + base.width)
    // up to the buttons
    expect(submit.left - name.right).toBeGreaterThanOrEqual(0)
    expect(submit.left - name.right).toBeLessThanOrEqual(10)
    expect(placed[4].right).toBeLessThanOrEqual(Math.round(row.x + row.width))
    await expect(form.locator('#pull_request_branch_repository')).toHaveAttribute('title', 'northwind/commerce-platform/checkout-service')

    await page.setViewportSize({ width: 420, height: 800 })
    const stacked = await boxes(form)
    // one field per line, as wide as the form, the buttons side by side below
    for (let i = 1; i < 4; i++) expect(stacked[i].top).toBeGreaterThan(stacked[i - 1].top)
    expect(stacked[4].top).toBe(stacked[3].top)
    expect(new Set(stacked.slice(0, 3).map((box) => box.width)).size).toBe(1)
    const { scrollWidth, clientWidth } = await form.evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }))
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
  })
})

test.describe('pull requests of created branches', () => {
  // "123-a-..." is no reference by branch name (a plain number needs a word of two letters)
  async function createdBranch(page, browser, request, { path = 'acme/web', allow } = {}) {
    const { project, connection } = await connectedProject(page, request, { path })
    if (allow) await setAllowedRepositories(page, project, allow)
    const issue = await createIssue(request, { project: project.identifier, subject: "A user can't log in" })
    const response = await apiCreate(request, issue, { repository: 'acme/web' })
    expect(response.status()).toBe(201)
    const { branch } = await response.json()
    expect(branch.name).toBe(`${issue.id}-a-user-can-t-log-in`)
    return { project, connection, issue, name: branch.name }
  }

  test('are linked to the issue whatever the branch name, also without linking by branch name', async ({ page, browser, request }) => {
    const { connection, issue, name } = await createdBranch(page, browser, request, { path: 'acme' })
    const admin = await browser.newPage()
    await login(admin, USERS.admin)
    await setPluginSettings(admin, { link_branch_refs: false })
    try {
      // another repository with the same branch name isn't the branch
      const other = await sendWebhook(request, pullRequestPayload('opened', { repo: 'acme/api', number: uniqueNumber(), title: 'Other', branch: name }), connection)
      expect(await other.json()).toMatchObject({ status: 'ignored' })
      // the repository in another case is
      const number = uniqueNumber()
      const delivered = await sendWebhook(request, pullRequestPayload('opened', { repo: 'Acme/Web', number, title: 'Login', branch: name }), connection)
      expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [issue.id] })
    } finally {
      await setPluginSettings(admin, { link_branch_refs: true })
    }
    const [pullRequest] = await linkedPullRequests(request, issue)
    // linked like by hand by the user who created the branch, not a mention
    expect(pullRequest).toMatchObject({ link_source: 'manual', linked_by: { name: 'Dana Tester' }, head_ref: name })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(0)
    await expect(panel(dev).locator('.pr')).toHaveCount(1)
  })

  test('not from a fork', async ({ page, browser, request }) => {
    const { connection, issue, name } = await createdBranch(page, browser, request)
    const payload = pullRequestPayload('opened', { repo: 'acme/web', number: uniqueNumber(), title: 'From a fork', branch: name })
    payload.pull_request.head.repo = { full_name: 'mallory/web' }
    expect(await (await sendWebhook(request, payload, connection)).json()).toMatchObject({ status: 'ignored' })
    expect(await linkedPullRequests(request, issue)).toEqual([])
    // GitLab tells forks by the project ids
    const { project: gitlabProject, connection: gitlab } = await connectedProject(await browser.newPage(), request, { instance: 'GitLab', path: 'acme/platform/web' })
    const gitlabIssue = await createIssue(request, { project: gitlabProject.identifier, subject: "A user can't log in" })
    const created = await apiCreate(request, gitlabIssue, { repository: 'acme/platform/web' })
    expect(created.status()).toBe(201)
    const mergeRequest = mergeRequestPayload('open', { iid: uniqueNumber(), title: 'From a fork', branch: `${gitlabIssue.id}-a-user-can-t-log-in` })
    Object.assign(mergeRequest.object_attributes, { source_project_id: 2, target_project_id: 1 })
    expect(await (await sendGitlabWebhook(request, mergeRequest, { url: gitlab.webhook, token: gitlab.secret })).json()).toMatchObject({ status: 'ignored' })
  })

  test("by the instance's webhook only in projects that allow the repository", async ({ page, browser, request }) => {
    const { issue, name } = await createdBranch(page, browser, request)
    const options = { repo: 'acme/web', number: uniqueNumber(), title: 'Login', branch: name }
    // the branch was created with the connection's token, the instance's webhook still doesn't reach the project
    expect(await (await sendWebhook(request, pullRequestPayload('opened', options))).json()).toMatchObject({ status: 'ignored' })
    expect(await linkedPullRequests(request, issue)).toEqual([])

    const allowed = await createdBranch(await browser.newPage(), browser, request, { allow: 'acme/web' })
    const delivered = await sendWebhook(request, pullRequestPayload('opened', { ...options, number: uniqueNumber(), branch: allowed.name }))
    expect(await delivered.json()).toMatchObject({ status: 'processed', linked_issues: [allowed.issue.id] })
  })
})

test.describe('unsafe names', () => {
  test('branch names with < > " \' & or ` are rejected, the messages are escaped', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Escaping' })
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    const repository = await dev.locator('#pull_request_branch_repository').inputValue()
    const name = '<svg/onload=window.xss=1>'
    // a page of its own like without JavaScript
    const response = await dev.request.post(`/issues/${issue.id}/pull_request_branches`, {
      form: { repository, name }, headers: { 'X-CSRF-Token': await csrfToken(dev), Accept: 'text/html' },
    })
    expect(response.status()).toBe(422)
    const html = await response.text()
    expect(html).toContain('“&lt;svg/onload=window.xss=1&gt;” is not a valid branch name: &lt; &gt; &quot; &#39; &amp; and ` are not allowed.')
    expect(html).not.toContain('<svg/onload')
    for (const unsafe of ['a"b', "it's", 'a&b', 'a`b']) {
      await submitBranchForm(dev, { name: unsafe })
      await expect(dev.locator('#pull-request-branch-errors')).toHaveText(`“${unsafe}” is not a valid branch name: < > " ' & and \` are not allowed.`)
    }
    expect(await mockCreated(request)).toEqual([])
    expect(await dev.evaluate(() => window.xss)).toBeUndefined()

    // nor in the literal parts of a template
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await page.locator('#pull_request_branch_name_template').fill('{{issue.id}}-<b>')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#errorExplanation li')).toHaveText(['Branch name must not contain < > " \' & or `'])
  })
})

test.describe('branch name templates', () => {
  test('shortening keeps the issue ID, the longest value is shortened first', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await page.locator('#pull_request_branch_name_template').fill('{{project.identifier}}/{{issue.subject}}-{{issue.id}}')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    const issue = await createIssue(request, { project: project.identifier, subject: 'Refactor the session handling of the authentication middleware so that tokens expire' })
    const response = await apiCreate(request, issue, { repository: 'acme/web' })
    expect(response.status()).toBe(201)
    const { branch } = await response.json()
    expect(branch.name.length).toBeLessThanOrEqual(60)
    // the subject is cut at a hyphen, the identifier (the shorter value) and the ID stay
    expect(branch.name).toMatch(new RegExp(`^${project.identifier}/refactor-the-[a-z-]*[a-z]-${issue.id}$`))
  })

  test('must contain the issue ID and give a valid name with empty values', async ({ page }) => {
    await login(page, USERS.admin)
    const errors = page.locator('#errorExplanation li')
    const save = async (template) => {
      await page.goto('/settings/plugin/redmine_pull_requests')
      await page.locator('#pull_request_branch_name_template').fill(template)
      await page.getByRole('button', { name: 'Apply' }).click()
    }
    try {
      await save('{{issue.subject}}')
      await expect(errors).toHaveText(['Branch name must contain {{issue.id}}'])
      // a subject without Latin letters is empty as a slug: "123." is no branch name
      await save('{{issue.id}}.{{issue.subject}}')
      await expect(errors).toHaveText(['Branch name does not result in a valid branch name when a value is empty, e.g. a subject without Latin letters'])
      await page.goto('/settings/plugin/redmine_pull_requests')
      await expect(page.locator('#pull_request_branch_name_template')).toHaveValue('')
      // empty path segments are left out: "/123" is "123"
      await save('{{issue.subject}}/{{issue.id}}')
      await expect(page.locator('#flash_notice')).toBeVisible()
    } finally {
      await save('')
      await expect(page.locator('#flash_notice')).toBeVisible()
    }
  })

  test('without a host name the URL of the issue is left out with its blank lines', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await page.locator('#pull_request_description_template').fill('Refs #{{issue.id}}\n\n{{issue.url}}\n\nCreated by {{user.name}}')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()
    const issue = await createIssue(request, { project: project.identifier, subject: 'No host' })
    const admin = await page.context().browser().newPage()
    await login(admin, USERS.admin)
    const hostName = async (value) => {
      await admin.goto('/settings?tab=general')
      await admin.locator('#settings_host_name').fill(value)
      await admin.locator('#tab-content-general').getByRole('button', { name: 'Save' }).click()
      await expect(admin.locator('#flash_notice')).toBeVisible()
    }
    await hostName('')
    let branch
    try {
      const response = await apiCreate(request, issue, { repository: 'acme/web' })
      expect(response.status()).toBe(201)
      branch = (await response.json()).branch
    } finally {
      await hostName('localhost:3000')
    }
    expect(new URL(branch.url).searchParams.get('body')).toBe(`Refs #${issue.id}\n\nCreated by Dana Tester`)
  })

  test('an empty GitLab project needs a base branch', async ({ page, browser, request }) => {
    const { project } = await connectedProject(page, request, { instance: 'GitLab', path: 'tundra/empty' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'First commit' })
    const response = await apiCreate(request, issue, { repository: 'tundra/empty' })
    expect(response.status()).toBe(422)
    expect(await response.json()).toEqual({ errors: [
      'tundra/empty has no default branch on GitLab, it is probably empty. Push a first commit or enter an existing base branch.',
    ] })
    expect(await mockCreated(request)).toEqual([])
  })

  test('values neutralise references to other repositories', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Port acme/api#12 and group/project!7 (see #3)' })
    const response = await apiCreate(request, issue, { repository: 'acme/web' })
    expect(response.status()).toBe(201)
    const { branch } = await response.json()
    expect(branch.title).toBe(`${issue.tracker.name} #${issue.id}: Port acme/api#${ZWSP}12 and group/project!${ZWSP}7 (see #${ZWSP}3)`)
  })
})

test.describe('tokens without write access', () => {
  test('the message links managers to the connection', async ({ page, request }) => {
    const { project, connection } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform/web', token: READONLY_TOKENS.gitlab })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Read only' })
    await page.goto(`/issues/${issue.id}`)
    await openBranchForm(page)
    await submitBranchForm(page)
    const errors = page.locator('#pull-request-branch-errors')
    await expect(errors).toContainText('The access token of the connection GitLab: acme/platform/web has no write access to acme/platform/web')
    const link = errors.getByRole('link', { name: 'Change the access token of GitLab: acme/platform/web' })
    await expect(link).toHaveAttribute('href', `/projects/${project.identifier}/pull_request_connections/${connection.id}/edit`)
  })

  test('also when the branches of the repository can\'t be listed', async ({ page, browser, request }) => {
    const { project, connection } = await connectedProject(page, request, { instance: 'GitLab', path: 'tundra/locked' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Locked' })
    const url = `/projects/${project.identifier}/pull_request_connections/${connection.id}/edit`
    await page.goto(`/issues/${issue.id}`)
    await openBranchForm(page)
    const errors = page.locator('#pull-request-branch-errors')
    await expect(errors).toContainText('The access token of the connection GitLab: tundra/locked has no write access to tundra/locked (GitLab: 403 Forbidden).')
    await expect(errors.getByRole('link', { name: 'Change the access token of GitLab: tundra/locked' })).toHaveAttribute('href', url)
    const repository = await page.locator('#pull_request_branch_repository').inputValue()
    const listed = await page.request.get(`/issues/${issue.id}/pull_request_branches/branches?repository=${encodeURIComponent(repository)}`)
    expect(listed.status()).toBe(403)
    expect(await listed.json()).toMatchObject({ connection_url: url })

    // users who can't change the connection get the message without the link
    const dev = await browser.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await openBranchForm(dev)
    await expect(dev.locator('#pull-request-branch-errors')).toContainText('has no write access to tundra/locked')
    await expect(dev.locator('#pull-request-branch-errors a')).toHaveCount(0)
  })
})

test.describe('without JavaScript', () => {
  test('a branch is removed from the issue with ×', async ({ browser, page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Dismiss' })
    expect((await apiCreate(request, issue, { repository: 'acme/web' })).status()).toBe(201)
    const context = await browser.newContext({ javaScriptEnabled: false })
    const dev = await context.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}`)
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(1)
    await panel(dev).getByRole('button', { name: 'Remove the branch from this issue' }).click()
    await expect(dev).toHaveURL(new RegExp(`/issues/${issue.id}$`))
    await expect(panel(dev).locator('.pr--branch')).toHaveCount(0)
    await context.close()
  })

  test('another repository gets its own default branch after an error', async ({ browser, page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme' })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Other repository' })
    const context = await browser.newContext({ javaScriptEnabled: false })
    const dev = await context.newPage()
    await login(dev, USERS.dev)
    await dev.goto(`/issues/${issue.id}/pull_request_branches/new`)
    const select = dev.locator('#pull_request_branch_repository')
    await expect(select.locator('option:checked')).toHaveText('acme/api')
    await expect(dev.locator('#pull_request_branch_base')).toHaveValue('trunk')
    await select.selectOption({ label: 'acme/web' })
    await dev.locator('#pull_request_branch_name').fill('bad name')
    await dev.getByRole('button', { name: 'Create branch' }).click()
    await expect(dev.locator('#pull-request-branch-errors')).toContainText('“bad name” is not a valid branch name')
    await expect(select.locator('option:checked')).toHaveText('acme/web')
    // not the default branch of acme/api
    await expect(dev.locator('#pull_request_branch_base')).toHaveValue('main')
    // a base branch entered for the same repository is kept
    await dev.locator('#pull_request_branch_base').fill('develop')
    await dev.getByRole('button', { name: 'Create branch' }).click()
    await expect(dev.locator('#pull_request_branch_base')).toHaveValue('develop')
    await context.close()
  })
})

test.describe('branch form and API edge cases', () => {
  test('switching away from a 403 repository clears the stale error', async ({ page, request }) => {
    const project = await createProject(request)
    await login(page, USERS.admin)
    await createConnection(page, project, { instance: 'GitLab', path: 'tundra/locked', token: WRITE_TOKENS.gitlab })
    await createConnection(page, project, { instance: 'GitHub', path: 'acme/web', token: WRITE_TOKENS.github })
    const issue = await createIssue(request, { project: project.identifier, subject: 'Switch repos' })

    await page.goto(`/issues/${issue.id}`)
    await openBranchForm(page)
    const select = page.locator('#pull_request_branch_repository')
    await select.selectOption({ label: 'tundra/locked' })
    await expect(page.locator('#pull-request-branch-errors')).toBeVisible()
    await expect(page.locator('#pull-request-branch-errors')).toContainText('has no write access to tundra/locked')

    await select.selectOption({ label: 'acme/web' })
    await expect(page.locator('#pull-request-branch-errors')).toBeHidden()
  })

  test('GitLab title template starting with Draft: is not prefixed twice', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { instance: 'GitLab', path: 'acme/platform/web', token: WRITE_TOKENS.gitlab })
    await page.goto(`/projects/${project.identifier}/settings/pull_requests`)
    await page.locator('#pull_request_title_template').fill('Draft: {{issue.subject}}')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.locator('#flash_notice')).toBeVisible()

    const issue = await createIssue(request, { project: project.identifier, subject: 'Already draft' })
    const res = await apiCreate(request, issue, { repository: 'acme/platform/web' })
    expect(res.status()).toBe(201)
    expect((await res.json()).pull_request.title).toBe('Draft: Already draft')
  })

  test('branch API DELETE enforces permission and issue scoping', async ({ page, request }) => {
    const { project } = await connectedProject(page, request, { path: 'acme/web' })
    await addMember(request, project, 'reporter', 'Reporter')
    const issue = await createIssue(request, { project: project.identifier, subject: 'Branch owner' })
    const other = await createIssue(request, { project: project.identifier, subject: 'Other issue' })
    const created = await (await apiCreate(request, issue, { repository: 'acme/web' })).json()
    const id = created.branch.id

    // reporter can view the issue, but lacks create_pull_request_branches
    expect((await request.delete(`/issues/${issue.id}/pull_request_branches/${id}.json`, { headers: { 'X-Redmine-API-Key': API_KEYS.reporter } })).status()).toBe(403)
    // branch does not belong to other issue
    expect((await request.delete(`/issues/${other.id}/pull_request_branches/${id}.json`, { headers: { 'X-Redmine-API-Key': API_KEYS.dev } })).status()).toBe(404)
    // dev can delete on its own issue
    expect((await request.delete(`/issues/${issue.id}/pull_request_branches/${id}.json`, { headers: { 'X-Redmine-API-Key': API_KEYS.dev } })).status()).toBe(204)
  })

  test('non-manager with only create_pull_request_branches sees no empty panel without connections', async ({ browser, request }) => {
    const project = await createProject(request)
    await addMember(request, project, 'reporter', 'Brancher')
    const issue = await createIssue(request, { project: project.identifier, subject: 'No connections' })
    const userPage = await browser.newPage()
    try {
      await login(userPage, USERS.reporter)
      await userPage.goto(`/issues/${issue.id}`)
      await expect(panel(userPage)).toHaveCount(0)
    } finally {
      await userPage.close()
    }
  })
})
