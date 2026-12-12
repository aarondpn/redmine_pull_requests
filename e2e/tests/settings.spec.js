import { test, expect } from '@playwright/test'
import {
  API_KEYS, USERS, createInstance, createIssue, deleteInstance, editInstance, login, sendGitlabWebhook, sendWebhook,
} from './helpers.js'

const SECRETS = ['e2e-github-token', 'e2e-webhook-secret', 'e2e-gitlab-token', 'e2e-gitlab-secret']

async function gitlabPing(request) {
  return (await sendGitlabWebhook(request, { object_kind: 'push' }, { event: 'Push Hook' })).status()
}

test.describe('instance settings', () => {
  test('stored secrets are not shown and kept when left blank', async ({ page, request }) => {
    await login(page, USERS.admin)
    for (const name of ['GitHub', 'GitLab']) {
      await editInstance(page, name)
      const html = await page.content()
      for (const secret of SECRETS) expect(html).not.toContain(secret)
      for (const field of ['token', 'webhook_secret']) {
        await expect(page.locator(`#pull_request_instance_${field}`)).toHaveValue('')
      }
      await expect(page.locator('#pull_request_instance_token ~ .info').first()).toHaveText('A value is stored. Leave blank to keep it.')
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
    }
    expect((await sendWebhook(request, { zen: 'kept' }, { event: 'ping' })).status()).toBe(200)
    expect(await gitlabPing(request)).toBe(200)

    try {
      // "Remove" clears a secret
      await editInstance(page, 'GitLab')
      await page.locator('#clear_pull_request_instance_webhook_secret').check()
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
      await editInstance(page, 'GitLab')
      await expect(page.locator('#clear_pull_request_instance_webhook_secret')).toHaveCount(0)
      expect(await gitlabPing(request)).toBe(403)
    } finally {
      await editInstance(page, 'GitLab')
      await page.locator('#pull_request_instance_webhook_secret').fill('e2e-gitlab-secret')
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page.locator('#flash_notice')).toBeVisible()
    }
    expect(await gitlabPing(request)).toBe(200)
    await editInstance(page, 'GitLab')
    expect(await page.content()).not.toContain('e2e-gitlab-secret')
  })
})

test.describe('self-managed GitLab', () => {
  test('supports a relative URL root', async ({ page, request }) => {
    const name = 'Self-managed GitLab'
    await login(page, USERS.admin)
    const issue = await createIssue(request)
    await deleteInstance(page, name)
    await createInstance(page, 'gitlab', {
      name, webUrl: 'https://git.example.com/gitlab/', apiUrl: 'http://mock-api:4010/api/v4', token: 'e2e-gitlab-token',
    })
    try {
      const response = await request.post(`/issues/${issue.id}/pull_requests.json`, {
        headers: { 'X-Redmine-API-Key': API_KEYS.dev },
        data: { pull_request: { url: 'https://git.example.com/gitlab/acme/platform/web/-/merge_requests/12' } },
      })
      expect(response.status()).toBe(201)
      const [linked] = (await response.json()).pull_requests
      expect(linked.reference).toBe('acme/platform/web!12')
      expect(linked.instance.name).toBe(name)
    } finally {
      await deleteInstance(page, name)
    }
    // its merge request was deleted with it
    const list = await request.get(`/issues/${issue.id}/pull_requests.json`, { headers: { 'X-Redmine-API-Key': API_KEYS.dev } })
    expect((await list.json()).total_count).toBe(0)
  })
})
