import { test, expect } from '@playwright/test'
import {
  API_KEYS, USERS, createIssue, getIssue, getJournals, setIssueStatus, login, mergeRequestPayload, pullRequestPayload, resetMockApi, reviewPayload,
  sendGitlabWebhook, sendWebhook, setPluginSettings, uniqueNumber, updateGithubPullRequest,
} from './helpers.js'

const SHA = '0123456789abcdef0123456789abcdef01234567'

test.beforeEach(async ({ request }) => {
  await resetMockApi(request)
})

async function notes(request, issue) {
  return (await getJournals(request, issue.id)).map((journal) => journal.notes)
}

// Turns history notes on for the test, written by the bot user
async function withHistoryNotes(page, callback) {
  await login(page, USERS.admin)
  await setPluginSettings(page, { issue_notes: true, bot_user_id: 'Robo Tester' })
  try {
    await callback()
  } finally {
    await setPluginSettings(page, { issue_notes: false, bot_user_id: 'Anonymous' })
  }
}

test.describe('history notes', () => {
  test('are off by default', async ({ request }) => {
    const issue = await createIssue(request)
    const number = uniqueNumber()
    const options = { number, title: 'Quiet', body: `refs #${issue.id}` }
    await sendWebhook(request, pullRequestPayload('opened', options))
    await sendWebhook(request, reviewPayload('submitted', { number, id: number, state: 'approved' }), { event: 'pull_request_review' })
    const merged = await sendWebhook(request, pullRequestPayload('closed', { ...options, state: 'closed', merged: true, mergeCommitSha: SHA }))
    expect(await merged.json()).toMatchObject({ status: 'processed', updated_issues: [] })
    expect(await getJournals(request, issue.id)).toEqual([])
  })

  test('follow a GitHub pull request once per activity', async ({ page, request }) => {
    await withHistoryNotes(page, async () => {
      const issue = await createIssue(request)
      const number = uniqueNumber()
      const reference = `acme/web#${number}`
      const options = { number, title: 'Login page', body: `refs #${issue.id}` }

      // drafts are not ready for review yet
      await sendWebhook(request, pullRequestPayload('opened', { ...options, draft: true }))
      expect(await notes(request, issue)).toEqual([])

      const ready = pullRequestPayload('ready_for_review', options)
      const readyResponse = await sendWebhook(request, ready)
      expect(await readyResponse.json()).toMatchObject({ status: 'processed', updated_issues: [issue.id] })
      // a redelivery adds nothing
      expect(await (await sendWebhook(request, ready)).json()).toMatchObject({ updated_issues: [] })

      const review = (attributes) => sendWebhook(request, reviewPayload('submitted', { number, ...attributes }), { event: 'pull_request_review' })
      await review({ id: number * 10 + 1, state: 'commented', body: 'Looks fine' })
      // macros and mentions in the review text are not for Redmine
      const longText = `Please rename {{{toc}}}, @admin\n${'x'.repeat(400)}`
      const changes = { id: number * 10 + 2, state: 'changes_requested', body: longText, user: 'sidney' }
      expect(await (await review(changes)).json()).toEqual({ status: 'queued', pull_requests: [reference] })
      await review(changes)
      await review({ id: number * 10 + 3, state: 'approved' })

      // branch names don't run macros either
      const merged = pullRequestPayload('closed', { ...options, base: 'release/{{toc}}', state: 'closed', merged: true, mergeCommitSha: SHA })
      await sendWebhook(request, merged)
      await sendWebhook(request, merged)
      // a late "opened" delivery doesn't make the merged pull request ready again
      await sendWebhook(request, pullRequestPayload('opened', options))

      const journals = await getJournals(request, issue.id)
      expect(journals.map((journal) => journal.notes)).toEqual([
        `${reference} is ready for review: https://github.com/acme/web/pull/${number}`,
        `sidney requested changes on ${reference}.\n\n> Please rename {!{{toc}}}, @\u200Badmin\n> ${'x'.repeat(300 - 32)}…`,
        `monalisa approved ${reference}.`,
        `${reference} was merged into release/!{{toc}} (01234567).`,
      ])
      for (const journal of journals) expect(journal.user.name).toBe('Robo Tester')
    })
  })

  test('note GitHub pull requests closed without merging', async ({ page, request }) => {
    await withHistoryNotes(page, async () => {
      const issue = await createIssue(request)
      const number = uniqueNumber()
      const options = { number, title: 'Abandoned', body: `refs #${issue.id}` }
      await sendWebhook(request, pullRequestPayload('opened', options))
      await sendWebhook(request, pullRequestPayload('closed', { ...options, state: 'closed' }))
      expect(await notes(request, issue)).toEqual([
        `acme/web#${number} is ready for review: https://github.com/acme/web/pull/${number}`,
        `acme/web#${number} was closed without merging.`,
      ])
    })
  })

  test('follow a GitLab merge request', async ({ page, request }) => {
    await withHistoryNotes(page, async () => {
      const issue = await createIssue(request)
      const merged = await createIssue(request)
      const iid = uniqueNumber()
      const reference = `acme/platform/web!${iid}`
      const options = { iid, title: 'Pipeline cache', description: `refs #${issue.id}` }

      await sendGitlabWebhook(request, mergeRequestPayload('open', { ...options, draft: true }))
      const ready = mergeRequestPayload('update', { ...options, changes: { draft: { previous: true, current: false } } })
      expect(await (await sendGitlabWebhook(request, ready)).json()).toMatchObject({ updated_issues: [issue.id] })
      await sendGitlabWebhook(request, ready)
      // GitLab sends "approval" while more approvals are required, otherwise "approved"
      const approval = mergeRequestPayload('approval', { ...options, user: 'sidney' })
      await sendGitlabWebhook(request, approval)
      await sendGitlabWebhook(request, approval)
      await sendGitlabWebhook(request, mergeRequestPayload('approved', { ...options, user: 'tanuki' }))
      await sendGitlabWebhook(request, mergeRequestPayload('close', { ...options, state: 'closed' }))
      expect(await notes(request, issue)).toEqual([
        `${reference} is ready for review: https://gitlab.com/acme/platform/web/-/merge_requests/${iid}`,
        `sidney approved ${reference}.`,
        `tanuki approved ${reference}.`,
        `${reference} was closed without merging.`,
      ])

      const mergedIid = uniqueNumber()
      const mergedOptions = { iid: mergedIid, title: 'Merged', description: `refs #${merged.id}` }
      await sendGitlabWebhook(request, mergeRequestPayload('open', mergedOptions))
      await sendGitlabWebhook(request, mergeRequestPayload('merge', { ...mergedOptions, state: 'merged', mergeCommitSha: SHA }))
      expect((await notes(request, merged)).at(-1)).toBe(`acme/platform/web!${mergedIid} was merged into main (01234567).`)
    })
  })
})

test.describe('status sync', () => {
  // The bot user is a Developer in acme: its workflow allows New, In Progress,
  // Resolved and Feedback => In Progress, Resolved, Feedback and Closed, and
  // Closed => Feedback
  async function withStatuses(page, { notes = true, ready = 'Feedback', merged = 'Closed' } = {}, callback) {
    await login(page, USERS.admin)
    await setPluginSettings(page, { issue_notes: notes, bot_user_id: 'Robo Tester', ready_status_id: ready, merged_status_id: merged })
    try {
      await callback()
    } finally {
      await setPluginSettings(page, { issue_notes: false, bot_user_id: 'Anonymous', ready_status_id: 'none', merged_status_id: 'none' })
    }
  }

  function statusChange(journal) {
    return journal.details.find((detail) => detail.name === 'status_id')
  }

  test('moves the referenced issues along with the note', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      const referenced = await createIssue(request)
      const fixed = await createIssue(request)
      const number = uniqueNumber()
      const options = { number, title: 'Two issues', body: `refs #${referenced.id}, fixes #${fixed.id}` }
      await sendWebhook(request, pullRequestPayload('opened', options))
      for (const issue of [referenced, fixed]) expect((await getIssue(request, issue.id)).status.name).toBe('Feedback')

      const [ready] = await getJournals(request, referenced.id)
      expect(ready.notes).toBe(`acme/web#${number} is ready for review: https://github.com/acme/web/pull/${number}`)
      expect(statusChange(ready)).toBeTruthy()

      // the merge status applies, but the issue with a fixing keyword follows the keyword (Resolved)
      const merged = await sendWebhook(request, pullRequestPayload('closed', { ...options, state: 'closed', merged: true, mergeCommitSha: SHA }))
      const result = await merged.json()
      expect(result.fixed_issues).toEqual([fixed.id])
      expect(result.updated_issues.sort()).toEqual([referenced.id, fixed.id].sort())
      const statuses = async () => Promise.all([referenced, fixed].map(async (issue) => (await getIssue(request, issue.id)).status.name))
      expect(await statuses()).toEqual(['Closed', 'Resolved'])
      // a late "opened" delivery doesn't move the issues back
      await sendWebhook(request, pullRequestPayload('opened', options))
      expect(await statuses()).toEqual(['Closed', 'Resolved'])
      const journals = await getJournals(request, fixed.id)
      expect(journals.map((journal) => journal.notes)).toEqual([
        `acme/web#${number} is ready for review: https://github.com/acme/web/pull/${number}`,
        `Applied in pull request acme/web#${number}.`,
        `acme/web#${number} was merged into main (01234567).`,
      ])
      expect(journals.map((journal) => !!statusChange(journal))).toEqual([true, true, false])
    })
  })

  test('only notes the issue when the workflow does not allow the status', async ({ page, request }) => {
    // no transition of the Developer role leads to New
    await withStatuses(page, { ready: 'New' }, async () => {
      const issue = await createIssue(request, { status: 'In Progress' })
      const iid = uniqueNumber()
      await sendGitlabWebhook(request, mergeRequestPayload('open', { iid, title: 'In progress', description: `refs #${issue.id}` }))
      expect((await getIssue(request, issue.id)).status.name).toBe('In Progress')
      const journal = (await getJournals(request, issue.id)).at(-1)
      expect(journal.notes).toBe(`acme/platform/web!${iid} is ready for review: https://gitlab.com/acme/platform/web/-/merge_requests/${iid}`)
      expect(statusChange(journal)).toBeUndefined()
    })
  })

  test('only notes issues that the pull request mentions', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      const issues = {}
      for (const name of ['mentioned', 'url', 'branch', 'manual', 'dropped', 'adopted', 'kept']) issues[name] = await createIssue(request)
      const statuses = async () => {
        const names = {}
        for (const [name, issue] of Object.entries(issues)) names[name] = (await getIssue(request, issue.id)).status.name
        return names
      }

      const number = uniqueNumber()
      const link = async (issue) => {
        const response = await request.post(`/issues/${issue.id}/pull_requests.json`, {
          headers: { 'X-Redmine-API-Key': API_KEYS.dev },
          data: { pull_request: { urls: [`https://github.com/acme/web/pull/${number}`] } },
        })
        expect(response.status()).toBe(201)
      }
      await updateGithubPullRequest(request, `acme/web#${number}`, { title: 'Mentions' })
      await link(issues.manual)

      // a plain "#123" and the URL of an issue are mentions, a keyword, the branch name and a manual link are not
      const options = {
        number, title: 'Mentions', branch: `feature/${issues.branch.id}-login`,
        body: `Follow-up to #${issues.mentioned.id}, #${issues.manual.id} and #${issues.adopted.id}, ` +
          `see http://localhost:3000/issues/${issues.url.id}, refs #${issues.dropped.id}, #${issues.kept.id}`,
      }
      await sendWebhook(request, pullRequestPayload('opened', options))
      expect(await statuses()).toEqual({
        mentioned: 'New', url: 'New', branch: 'Feedback', manual: 'Feedback', dropped: 'Feedback', adopted: 'New', kept: 'Feedback',
      })
      const note = `acme/web#${number} is ready for review: https://github.com/acme/web/pull/${number}`
      for (const issue of [issues.mentioned, issues.url]) expect(await notes(request, issue)).toEqual([note])

      // linked by hand after the mention and after the reference
      await link(issues.adopted)
      await link(issues.kept)
      // the description gets a keyword for the first issue and loses the other references
      const edited = { ...options, body: `refs #${issues.mentioned.id}` }
      await sendWebhook(request, pullRequestPayload('edited', edited))
      await sendWebhook(request, pullRequestPayload('closed', { ...edited, state: 'closed', merged: true, mergeCommitSha: SHA }))
      expect(await statuses()).toEqual({
        mentioned: 'Closed', url: 'New', branch: 'Closed', manual: 'Closed', dropped: 'Feedback', adopted: 'Closed', kept: 'Closed',
      })
    })
  })

  test('follows the description at the time of the merge', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      const first = await createIssue(request)
      const second = await createIssue(request)
      const number = uniqueNumber()
      await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Swapped', body: `refs #${first.id}, see #${second.id}` }))
      // no "edited" delivery arrived for the new description
      const body = `see #${first.id}, refs #${second.id}`
      await sendWebhook(request, pullRequestPayload('closed', { number, title: 'Swapped', body, state: 'closed', merged: true, mergeCommitSha: SHA }))
      expect((await getIssue(request, first.id)).status.name).toBe('Feedback')
      expect((await getIssue(request, second.id)).status.name).toBe('Closed')
    })
  })

  test('sets the merge status when no fixing keyword sets one', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      // the rule of "progresses" only sets the done ratio
      const progressed = await createIssue(request)
      const number = uniqueNumber()
      const options = { number, title: 'Progress', body: `progresses #${progressed.id}` }
      await sendWebhook(request, pullRequestPayload('opened', options))
      await sendWebhook(request, pullRequestPayload('closed', { ...options, state: 'closed', merged: true, mergeCommitSha: SHA }))
      expect(await getIssue(request, progressed.id)).toMatchObject({ status: { name: 'Closed' }, done_ratio: 50 })

      // fixing keywords are not applied
      await setPluginSettings(page, { apply_fix_keywords: false })
      try {
        const fixed = await createIssue(request)
        const other = { number: uniqueNumber(), title: 'Not applied', body: `fixes #${fixed.id}` }
        await sendWebhook(request, pullRequestPayload('opened', other))
        const merged = await sendWebhook(request, pullRequestPayload('closed', { ...other, state: 'closed', merged: true, mergeCommitSha: SHA }))
        expect(await merged.json()).toMatchObject({ fixed_issues: [], updated_issues: [fixed.id] })
        expect(await getIssue(request, fixed.id)).toMatchObject({ status: { name: 'Closed' }, done_ratio: 0 })
      } finally {
        await setPluginSettings(page, { apply_fix_keywords: true })
      }
    })
  })

  test('waits with the merge status for other open pull requests', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      const issue = await createIssue(request)
      const status = async () => (await getIssue(request, issue.id)).status.name
      const first = { number: uniqueNumber(), title: 'First part', body: `refs #${issue.id}` }
      const second = { number: uniqueNumber(), title: 'Second part', body: `refs #${issue.id}` }
      const other = { number: uniqueNumber(), title: 'Something else', body: `See also #${issue.id}` }
      for (const options of [first, second, other]) await sendWebhook(request, pullRequestPayload('opened', options))
      expect(await status()).toBe('Feedback')

      const merge = (options) => sendWebhook(request, pullRequestPayload('closed', { ...options, state: 'closed', merged: true, mergeCommitSha: SHA }))
      // the second pull request is still open
      expect(await (await merge(first)).json()).toMatchObject({ updated_issues: [issue.id] })
      expect(await status()).toBe('Feedback')
      expect((await notes(request, issue)).at(-1)).toBe(`acme/web#${first.number} was merged into main (01234567).`)
      // the third one is open too, but only mentions the issue
      await merge(second)
      expect(await status()).toBe('Closed')
    })
  })

  test('sets the merge status when the last open pull request is closed', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      const issue = await createIssue(request)
      const unmerged = await createIssue(request)
      const status = async (i) => (await getIssue(request, i.id)).status.name
      // GitHub keeps the creation time of a pull request in all of its events
      const createdAt = new Date(Date.now() - 60_000).toISOString()
      const body = `refs #${issue.id}`
      const first = { number: uniqueNumber(), title: 'First part', body, createdAt }
      const second = { number: uniqueNumber(), title: 'Second part', body, createdAt }
      const draft = { number: uniqueNumber(), title: 'Third part', body, createdAt, draft: true }
      const lone = { number: uniqueNumber(), title: 'Abandoned', body: `refs #${unmerged.id}`, createdAt }
      for (const options of [first, second, draft, lone]) await sendWebhook(request, pullRequestPayload('opened', options))
      const close = (options, merged = false) => sendWebhook(request, pullRequestPayload('closed', {
        ...options, state: 'closed', merged, ...(merged ? { mergeCommitSha: SHA } : {}),
      }))

      await close(first, true)
      expect(await status(issue)).toBe('Feedback')
      // the draft is still open
      await close(second)
      expect(await status(issue)).toBe('Feedback')
      await close(draft)
      expect(await status(issue)).toBe('Closed')
      const last = (await getJournals(request, issue.id)).at(-1)
      expect(last.notes).toBe(`acme/web#${draft.number} was closed without merging.`)
      expect(statusChange(last)).toBeTruthy()

      // nothing was merged for the other issue
      await close(lone)
      expect(await status(unmerged)).toBe('Feedback')
    })
  })

  test('keeps the status when a pull request for later work is closed', async ({ page, request }) => {
    await withStatuses(page, { merged: 'Resolved' }, async () => {
      const issue = await createIssue(request)
      const status = async () => (await getIssue(request, issue.id)).status.name
      const first = { number: uniqueNumber(), title: 'Feature', body: `refs #${issue.id}`, createdAt: new Date(Date.now() - 60_000).toISOString() }
      await sendWebhook(request, pullRequestPayload('opened', first))
      await sendWebhook(request, pullRequestPayload('closed', { ...first, state: 'closed', merged: true, mergeCommitSha: SHA }))
      expect(await status()).toBe('Resolved')

      // the issue comes back, the pull request for the rework is given up
      await setIssueStatus(request, issue.id, 'In Progress')
      const rework = { number: uniqueNumber(), title: 'Rework', body: `refs #${issue.id}`, createdAt: new Date().toISOString() }
      await sendWebhook(request, pullRequestPayload('opened', rework))
      expect(await status()).toBe('Feedback')
      await sendWebhook(request, pullRequestPayload('closed', { ...rework, state: 'closed' }))
      expect(await status()).toBe('Feedback')
    })
  })

  test('only notes closed issues', async ({ page, request }) => {
    await withStatuses(page, {}, async () => {
      // the workflow would allow Closed => Feedback
      const issue = await createIssue(request, { status: 'Closed' })
      const number = uniqueNumber()
      await sendWebhook(request, pullRequestPayload('opened', { number, title: 'Follow-up', body: `refs #${issue.id}` }))
      expect((await getIssue(request, issue.id)).status.name).toBe('Closed')
      const journal = (await getJournals(request, issue.id)).at(-1)
      expect(journal.notes).toBe(`acme/web#${number} is ready for review: https://github.com/acme/web/pull/${number}`)
      expect(statusChange(journal)).toBeUndefined()
    })
  })

  test('works without history notes', async ({ page, request }) => {
    await withStatuses(page, { notes: false }, async () => {
      const issue = await createIssue(request)
      const options = { number: uniqueNumber(), title: 'Silent', body: `refs #${issue.id}` }
      // a draft is not ready for review
      await sendWebhook(request, pullRequestPayload('opened', { ...options, draft: true }))
      expect(await getJournals(request, issue.id)).toEqual([])
      const ready = pullRequestPayload('ready_for_review', options)
      await sendWebhook(request, ready)
      const [journal] = await getJournals(request, issue.id)
      expect(journal.notes).toBeFalsy()
      expect(journal.user.name).toBe('Robo Tester')
      expect(statusChange(journal)).toMatchObject({ old_value: '1', new_value: String((await getIssue(request, issue.id)).status.id) })

      // someone moves the issue back, a redelivery doesn't change it again
      await setIssueStatus(request, issue.id, 'New')
      await sendWebhook(request, ready)
      expect((await getIssue(request, issue.id)).status.name).toBe('New')
      expect(await getJournals(request, issue.id)).toHaveLength(2)
    })
  })
})
