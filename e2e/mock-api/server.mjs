// Minimal stand-in for the GitHub and GitLab APIs used by the E2E tests.
//
// GitHub
//   GET  /repos/:owner/:repo/pulls/:number                -> pull request
//   GET  /repos/:owner/:repo/pulls/:number/reviews        -> reviews
//   GET  /repos/:owner/:repo/commits/:sha/check-runs      -> check runs
//   GET  /repos/:owner/:repo/commits/:sha/status          -> combined commit status
//   POST /graphql                                         -> review threads (needs a token)
// Repository names are case-insensitive like on GitHub/GitLab. A fixture with
// an "error" status (e.g. { "error": 502 }) answers the pull request with it.
// GitHub Enterprise (a second GitHub instance, https://github.example.com)
//   The same under /ghe/api/v3 (GraphQL: /ghe/api/graphql), with fixtures of
//   its own. Every request needs its token, so the tests see which token is used.
// GitLab (all need PRIVATE-TOKEN)
//   GET  /api/v4/projects/:path/merge_requests/:iid[/commits|/reviewers|/approvals|/discussions]
// The "orbit" namespace stands for repositories only the token of a project's
// connection can read: on github.com and gitlab.com its requests need
// ORBIT_TOKENS instead of the instance's token, so the tests see which token is used.
// Creating branches and merge requests (only with the tokens of connections,
// WRITE_TOKENS may push, READONLY_TOKENS get 403 like a token without write access)
//   GitHub: GET  /repos/:owner/:repo, /repos/:owner/:repo/branches, /repos/:owner/:repo/git/ref/heads/:branch
//           POST /repos/:owner/:repo/git/refs               -> 422 if the branch exists
//           GET  /orgs/:org/repos (404 for users), /user, /user/repos, /users/:user/repos
//   GitLab: GET  /api/v4/projects/:path, /api/v4/groups/:path/projects, /api/v4/projects/:path/repository/branches
//           POST /api/v4/projects/:path/repository/branches -> 400 if the branch exists
//           POST /api/v4/projects/:path/merge_requests      -> 500 for acme/platform/flaky (after the branch)
// Test helpers
//   GET  /__requests                                      -> method and path of the branch requests so far
//   GET  /__created                                       -> branches and merge requests created so far
//   GET  /__next_iid                                      -> the IID of the next GitLab merge request created
//   GET  /avatars/:login.svg                              -> generated avatar
//   PUT  /__fixtures/github/:owner/:repo/:number          -> merge JSON into a fixture
//   PUT  /__fixtures/ghe/:owner/:repo/:number             -> the same for GitHub Enterprise
//   PUT  /__fixtures/gitlab/:path/:iid                    -> merge JSON into a fixture
//   POST /__reset                                         -> restore initial fixtures
import http from 'node:http'

const PUBLIC_URL = process.env.PUBLIC_URL || 'http://localhost:4010'
const GITHUB_TOKEN = 'e2e-github-token'
const GITLAB_TOKEN = 'e2e-gitlab-token'
const GHE_TOKEN = 'e2e-ghe-token'
const GHE_URL = 'https://github.example.com'
const ORBIT_TOKENS = { github: 'e2e-orbit-github-token', gitlab: 'e2e-orbit-gitlab-token' }
const isOrbit = (repo) => repo.toLowerCase().startsWith('orbit/')
const WRITE_TOKENS = { github: 'e2e-write-github-token', gitlab: 'e2e-write-gitlab-token' }
const READONLY_TOKENS = { github: 'e2e-readonly-github-token', gitlab: 'e2e-readonly-gitlab-token' }
// GitHub owners that are organizations, the others are users; the write token belongs to octo
const GITHUB_ORGS = ['acme']
const GITHUB_LOGIN = 'octo'
const daysAgo = (days) => new Date(Date.now() - days * 86400e3).toISOString()
const githubUser = (login, web = 'https://github.com') => ({ login, avatar_url: `${PUBLIC_URL}/avatars/${login}.svg`, html_url: `${web}/${login}` })
const gitlabUser = (username) => ({ username, name: username, avatar_url: `${PUBLIC_URL}/avatars/${username}.svg` })
const review = (login, state) => ({ user: githubUser(login), state, submitted_at: daysAgo(1) })
const checkRun = (name, status, conclusion = null) => ({ name, status, conclusion })

// A GitHub fixture is { pr, reviews, checkRuns, statuses, threads }
function githubPr(repo, number, attrs, web = 'https://github.com') {
  const {
    ageDays = 3, author = 'octocat', reviews = [], checkRuns = [], statuses = [], threads = [], ...rest
  } = attrs
  const sha = `${repo.replace('/', '-')}-${number}-sha`
  return {
    pr: {
      url: `https://api.github.com/repos/${repo}/pulls/${number}`,
      html_url: `${web}/${repo}/pull/${number}`,
      number,
      state: 'open',
      draft: false,
      merged: false,
      user: githubUser(author, web),
      created_at: daysAgo(ageDays),
      closed_at: null,
      merged_at: null,
      merged_by: null,
      requested_reviewers: [],
      requested_teams: [],
      head: { ref: `feature/${number}`, sha, repo: { full_name: repo } },
      base: { ref: 'main', repo: { full_name: repo } },
      commits: 1,
      additions: 10,
      deletions: 2,
      changed_files: 1,
      comments: 0,
      review_comments: 0,
      ...rest,
    },
    reviews,
    checkRuns,
    statuses,
    threads,
  }
}

// A GitLab fixture is { mr, commits, reviewers, approvals, discussions }
function gitlabMr(project, iid, attrs) {
  const {
    ageDays = 3, author = 'tanuki', commits = 1, reviewers = [], approvedBy = [], approvalsLeft = 0,
    discussions = [], pipeline = null, ...rest
  } = attrs
  return {
    mr: {
      iid,
      web_url: `https://gitlab.com/${project}/-/merge_requests/${iid}`,
      state: 'opened',
      draft: false,
      author: gitlabUser(author),
      merge_user: null,
      created_at: daysAgo(ageDays),
      merged_at: null,
      closed_at: null,
      source_branch: `feature-${iid}`,
      target_branch: 'main',
      changes_count: '1',
      sha: `${project.replaceAll('/', '-')}-${iid}-sha`,
      user_notes_count: 0,
      reviewers: reviewers.map(([username]) => gitlabUser(username)),
      head_pipeline: pipeline && {
        status: pipeline, web_url: `https://gitlab.com/${project}/-/pipelines/${1000 + iid}`,
      },
      references: { full: `${project}!${iid}` },
      ...rest,
    },
    commits,
    reviewers: reviewers.map(([username, state]) => ({ user: gitlabUser(username), state })),
    approvals: { approved_by: approvedBy.map((u) => ({ user: gitlabUser(u) })), approvals_left: approvalsLeft },
    discussions: discussions.map((resolved, i) => ({ id: `d${i}`, notes: [{ resolvable: true, resolved }] })),
  }
}

function initialFixtures() {
  return {
    github: {
      'acme/web/42': githubPr('acme/web', 42, {
        title: 'Add OAuth login with GitHub and Google', head: { ref: 'feature/oauth-login', sha: 'acme-web-42-sha' },
        commits: 7, additions: 1312, deletions: 48, changed_files: 23, ageDays: 2, comments: 5, review_comments: 7,
        requested_reviewers: [githubUser('sidney')],
        reviews: [review('hubot', 'COMMENTED'), review('monalisa', 'APPROVED')],
        checkRuns: [checkRun('build', 'completed', 'success'), checkRun('lint', 'completed', 'success'),
          checkRun('unit', 'completed', 'success'), checkRun('e2e', 'in_progress')],
        threads: [false, true, false],
      }),
      'acme/api/108': githubPr('acme/api', 108, {
        title: 'Rate-limit public API endpoints', author: 'hubot', head: { ref: 'rate-limit', sha: 'acme-api-108-sha' },
        state: 'closed', merged: true, merged_at: daysAgo(1), closed_at: daysAgo(1), merged_by: githubUser('monalisa'),
        commits: 3, additions: 214, deletions: 31, changed_files: 6, ageDays: 5, comments: 3, review_comments: 4,
        reviews: [review('monalisa', 'APPROVED'), review('sidney', 'APPROVED')],
        checkRuns: ['build', 'lint', 'unit', 'e2e', 'security'].map((n) => checkRun(n, 'completed', 'success')),
        statuses: [{ context: 'ci/jenkins', state: 'success' }],
        threads: [true, true],
      }),
      'acme/web/57': githubPr('acme/web', 57, {
        title: 'WIP: Redesign account settings page', author: 'monalisa', draft: true,
        head: { ref: 'settings-redesign', sha: 'acme-web-57-sha' }, commits: 12, additions: 860, deletions: 702,
        changed_files: 31, ageDays: 1, comments: 2,
        checkRuns: [checkRun('build', 'completed', 'success'), checkRun('lint', 'completed', 'failure'),
          checkRun('unit', 'completed', 'skipped')],
      }),
      // only readable with the token of a connection (ORBIT_TOKENS)
      'orbit/web/7': githubPr('orbit/web', 7, {
        title: 'Ship the telemetry opt-out', author: 'monalisa', head: { ref: 'telemetry-opt-out', sha: 'orbit-web-7-sha' },
        commits: 3, additions: 96, deletions: 14, changed_files: 4, ageDays: 1,
      }),
      'acme/web/61': githubPr('acme/web', 61, {
        title: 'Switch session store to Redis', author: 'hubot', head: { ref: 'redis-sessions', sha: 'acme-web-61-sha' },
        state: 'closed', closed_at: daysAgo(2), commits: 2, additions: 40, deletions: 12, changed_files: 3, ageDays: 9,
        comments: 1,
      }),
    },
    // GitHub Enterprise: the same repository and number as on github.com, another pull request
    ghe: {
      'acme/web/42': githubPr('acme/web', 42, {
        title: 'Add SAML single sign-on', author: 'mona', head: { ref: 'saml-sso', sha: 'ghe-acme-web-42-sha' },
        commits: 4, additions: 380, deletions: 12, changed_files: 9, ageDays: 1, comments: 1,
        checkRuns: [checkRun('build', 'completed', 'success')],
      }, GHE_URL),
    },
    gitlab: {
      'acme/platform/web/12': gitlabMr('acme/platform/web', 12, {
        title: 'Migrate CI to GitLab pipelines', source_branch: 'ci-migration', commits: 4, changes_count: '9', ageDays: 2,
        user_notes_count: 4, pipeline: 'running', reviewers: [['sidney', 'requested_changes'], ['hubot', 'unreviewed']],
        approvalsLeft: 1, discussions: [true, false],
      }),
      'acme/platform/web/15': gitlabMr('acme/platform/web', 15, {
        title: 'Cache dependency downloads', author: 'sidney', source_branch: 'cache-deps', state: 'merged',
        merged_at: daysAgo(1), merge_user: gitlabUser('tanuki'), commits: 2, ageDays: 4, user_notes_count: 2,
        pipeline: 'success', reviewers: [['tanuki', 'approved']], approvedBy: ['tanuki'],
      }),
      // only readable with the token of a connection (ORBIT_TOKENS)
      'orbit/platform/web/5': gitlabMr('orbit/platform/web', 5, {
        title: 'Add release dashboards', author: 'sidney', source_branch: 'release-dashboards', commits: 5, ageDays: 2,
        pipeline: 'success',
      }),
      'acme/platform/web/21': gitlabMr('acme/platform/web', 21, {
        title: 'Add review apps', author: 'sidney', source_branch: 'review-apps', commits: 6, ageDays: 1,
        pipeline: 'failed', approvalsLeft: 1,
      }),
    },
  }
}

// Repositories branches can be created in, see branches.spec.js
function initialRepositories() {
  const repo = (defaultBranch, branches, attrs = {}) => ({ default_branch: defaultBranch, branches: [...branches], ...attrs })
  return {
    github: {
      'acme/web': repo('main', ['main', 'develop', 'release/1.0']),
      'acme/api': repo('trunk', ['trunk']),
      'acme/archive': repo('main', ['main'], { archived: true }),
      // the token may only read it
      'acme/docs': repo('main', ['main'], { push: false }),
      'octo/dotfiles': repo('main', ['main']),
      'octo/notes': repo('main', ['main'], { private: true }),
    },
    gitlab: {
      'acme/platform/web': repo('main', ['main', 'release/1.0']),
      'acme/platform/tools/cli': repo('main', ['main']),
      // merge requests fail after the branch was created
      'acme/platform/flaky': repo('main', ['main']),
      'acme/platform/old': repo('main', ['main'], { archived: true }),
      // long paths for the layout of the form
      'northwind/commerce-platform/checkout-service': repo('main', ['main', 'develop']),
      'northwind/commerce-platform/payment-gateway-adapters': repo('main', ['main']),
      // an empty project has no default branch
      'tundra/empty': repo(null, []),
      // its branches can't be listed (403), like with a role without access to the repository
      'tundra/locked': repo('main', ['main'], { listing: 403 }),
    },
  }
}

let fixtures = initialFixtures()
let repositories = initialRepositories()
let branchRequests = []
let created = []
let lastIid = 500

const COLORS = ['#8250df', '#1f883d', '#bf3989', '#0969da', '#bc4c00', '#6639ba']
function avatar(login) {
  const color = COLORS[[...login].reduce((sum, c) => sum + c.charCodeAt(0), 0) % COLORS.length]
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${color}"/>` +
    `<text x="20" y="26" font-family="sans-serif" font-size="18" font-weight="600" fill="#fff" text-anchor="middle">` +
    `${login[0].toUpperCase()}</text></svg>`
}

function send(res, status, body, { type = 'application/json', headers = {} } = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', ...headers })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
  return true
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => (data += chunk))
    req.on('end', () => {
      if (!data) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch (error) {
        reject(error)
      }
    })
  })
}

const notFound = (res, message = 'Not Found') => send(res, 404, { message })
const githubBySha = (namespace, repo, sha) => Object.entries(fixtures[namespace])
  .find(([key, f]) => key.startsWith(`${repo}/`) && f.pr.head.sha === sha)?.[1]

function github(req, res, path, namespace = 'github') {
  let m
  if (namespace === 'github' && (m = path.match(/^\/repos\/([\w.-]+\/[\w.-]+)\//)) && isOrbit(m[1]) &&
      req.headers.authorization !== `Bearer ${ORBIT_TOKENS.github}`) {
    return send(res, 401, { message: 'Bad credentials' })
  }
  if ((m = path.match(/^\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)(\/reviews)?$/))) {
    const fixture = fixtures[namespace][`${m[1].toLowerCase()}/${m[2]}`]
    if (!fixture) return notFound(res)
    if (fixture.pr.error) return send(res, fixture.pr.error, { message: 'Server Error' })
    return send(res, 200, m[3] ? fixture.reviews : fixture.pr)
  }
  if ((m = path.match(/^\/repos\/([\w.-]+\/[\w.-]+)\/commits\/([\w-]+)\/(check-runs|status)$/))) {
    const fixture = githubBySha(namespace, m[1].toLowerCase(), m[2])
    if (!fixture) return notFound(res, 'No commit found for SHA')
    if (m[3] === 'check-runs') return send(res, 200, { total_count: fixture.checkRuns.length, check_runs: fixture.checkRuns })
    return send(res, 200, { state: fixture.statuses.length ? 'success' : 'pending', total_count: fixture.statuses.length, statuses: fixture.statuses })
  }
}

function gitlab(req, res, path) {
  const m = path.match(/^\/api\/v4\/projects\/([^/]+)\/merge_requests\/(\d+)(?:\/(commits|reviewers|approvals|discussions))?$/)
  if (!m) return
  const project = decodeURIComponent(m[1]).toLowerCase()
  // merge requests created from Redmine are also read with the token of the connection that created them
  const tokens = isOrbit(project) ? [ORBIT_TOKENS.gitlab] : [GITLAB_TOKEN, WRITE_TOKENS.gitlab, READONLY_TOKENS.gitlab]
  if (!tokens.includes(req.headers['private-token'])) {
    return send(res, 401, { message: '401 Unauthorized' })
  }
  const fixture = fixtures.gitlab[`${project}/${m[2]}`]
  if (!fixture) return notFound(res, '404 Not found')
  switch (m[3]) {
    case undefined: return send(res, 200, fixture.mr)
    case 'commits': {
      const commits = Array.from({ length: fixture.commits }, (_, i) => ({ id: `c${i}` }))
      return send(res, 200, commits, { headers: { 'X-Total': String(fixture.commits) } })
    }
    default: return send(res, 200, fixture[m[3]])
  }
}

const githubRepository = (name, data) => ({
  full_name: name, default_branch: data.default_branch, archived: !!data.archived, private: !!data.private,
  permissions: { pull: true, push: data.push !== false },
})
const page = (req, list) => (new URL(req.url, PUBLIC_URL).searchParams.get('page') || '1') === '1' ? list : []

// GitHub: repositories, branches and refs, with the token of a connection
async function githubBranches(req, res, path) {
  let m
  if (!path.match(/^\/(repos\/[\w.-]+\/[\w.-]+(\/branches|\/git\/.*)?|orgs\/[\w.-]+\/repos|users?(\/.*)?)$/)) return
  if (path.match(/^\/repos\/[\w.-]+\/[\w.-]+\/(pulls|commits)\//)) return
  branchRequests.push(`${req.method} ${path}`)
  const token = (req.headers.authorization || '').replace(/^Bearer /, '')
  if (![WRITE_TOKENS.github, READONLY_TOKENS.github].includes(token)) return send(res, 401, { message: 'Bad credentials' })
  if (req.method === 'GET' && (m = path.match(/^\/orgs\/([\w.-]+)\/repos$/))) {
    if (!GITHUB_ORGS.includes(m[1].toLowerCase())) return notFound(res)
    const list = Object.entries(repositories.github).filter(([name]) => name.startsWith(`${m[1].toLowerCase()}/`))
    return send(res, 200, page(req, list.map(([name, data]) => githubRepository(name, data))))
  }
  if (req.method === 'GET' && path === '/user') return send(res, 200, { login: GITHUB_LOGIN })
  if (req.method === 'GET' && (path === '/user/repos' || (m = path.match(/^\/users\/([\w.-]+)\/repos$/)))) {
    const owner = m ? m[1].toLowerCase() : GITHUB_LOGIN
    const list = Object.entries(repositories.github)
      .filter(([name, data]) => name.startsWith(`${owner}/`) && (!m || !data.private))
    return send(res, 200, page(req, list.map(([name, data]) => githubRepository(name, data))))
  }
  m = path.match(/^\/repos\/([\w.-]+\/[\w.-]+)(\/branches|\/git\/ref\/heads\/(.+)|\/git\/refs)?$/)
  if (!m) return notFound(res)
  const name = m[1].toLowerCase()
  const repository = repositories.github[name]
  if (!repository) return notFound(res)
  if (req.method === 'GET' && !m[2]) return send(res, 200, githubRepository(name, repository))
  if (req.method === 'GET' && m[2] === '/branches') {
    return send(res, 200, page(req, repository.branches.map((branch) => ({ name: branch }))))
  }
  if (req.method === 'GET' && m[3]) {
    const branch = decodeURIComponent(m[3])
    if (!repository.branches.includes(branch)) return notFound(res)
    return send(res, 200, { ref: `refs/heads/${branch}`, object: { sha: `${name.replace('/', '-')}-${branch}-sha`, type: 'commit' } })
  }
  if (req.method === 'POST' && m[2] === '/git/refs') {
    const body = await readBody(req)
    if (token !== WRITE_TOKENS.github || repository.push === false) {
      return send(res, 403, { message: 'Resource not accessible by personal access token' })
    }
    const branch = String(body.ref).replace(/^refs\/heads\//, '')
    if (repository.branches.includes(branch)) return send(res, 422, { message: 'Reference already exists' })
    repository.branches.push(branch)
    created.push({ provider: 'github', repository: name, branch, sha: body.sha })
    return send(res, 201, { ref: body.ref, object: { sha: body.sha, type: 'commit' } })
  }
  return notFound(res)
}

// GitLab: projects, groups, branches and merge requests, with the token of a connection
async function gitlabBranches(req, res, path) {
  const m = path.match(/^\/api\/v4\/(projects|groups)\/([^/]+)(\/projects|\/repository\/branches|\/merge_requests)?$/)
  if (!m || (m[1] === 'groups') !== (m[3] === '/projects')) return
  branchRequests.push(`${req.method} ${path}`)
  const token = req.headers['private-token']
  if (![WRITE_TOKENS.gitlab, READONLY_TOKENS.gitlab].includes(token)) return send(res, 401, { message: '401 Unauthorized' })
  const id = decodeURIComponent(m[2]).toLowerCase()
  if (m[1] === 'groups') {
    const list = Object.entries(repositories.gitlab).filter(([name, data]) => name.startsWith(`${id}/`) && !data.archived)
    if (!list.length) return notFound(res, '404 Group Not Found')
    return send(res, 200, page(req, list.map(([name, data]) => ({ path_with_namespace: name, default_branch: data.default_branch }))))
  }
  const project = repositories.gitlab[id]
  if (!project) return notFound(res, '404 Project Not Found')
  if (req.method === 'GET' && !m[3]) {
    return send(res, 200, { path_with_namespace: id, default_branch: project.default_branch, archived: !!project.archived })
  }
  if (req.method === 'GET' && m[3] === '/repository/branches') {
    if (project.listing) return send(res, project.listing, { message: '403 Forbidden' })
    return send(res, 200, page(req, project.branches.map((name) => ({ name }))))
  }
  const body = await readBody(req)
  if (token !== WRITE_TOKENS.gitlab) {
    return send(res, 403, {
      error: 'insufficient_scope', scope: 'api',
      error_description: 'The request requires higher privileges than provided by the access token.',
    })
  }
  if (req.method === 'POST' && m[3] === '/repository/branches') {
    if (!project.branches.includes(body.ref)) return send(res, 400, { message: `Invalid reference name: ${body.ref}` })
    if (project.branches.includes(body.branch)) return send(res, 400, { message: 'Branch already exists' })
    project.branches.push(body.branch)
    created.push({ provider: 'gitlab', repository: id, branch: body.branch, ref: body.ref })
    return send(res, 201, { name: body.branch, commit: { id: `${id}-${body.ref}-sha` } })
  }
  if (req.method === 'POST' && m[3] === '/merge_requests') {
    if (id === 'acme/platform/flaky') return send(res, 500, { message: '500 Internal Server Error' })
    const iid = ++lastIid
    const fixture = gitlabMr(id, iid, {
      title: body.title, description: body.description, draft: body.title.startsWith('Draft:'), author: 'dana',
      source_branch: body.source_branch, target_branch: body.target_branch, commits: 0, ageDays: 0,
    })
    fixtures.gitlab[`${id}/${iid}`] = fixture
    created.push({ provider: 'gitlab', repository: id, mergeRequest: iid, ...body })
    return send(res, 201, fixture.mr)
  }
  return notFound(res)
}

http.createServer(async (req, res) => {
  try {
  const url = new URL(req.url, PUBLIC_URL)
  // keep %2F encoded GitLab project paths intact
  const path = req.url.split('?')[0]
  let m

  if (req.method === 'GET' && url.pathname === '/__requests') return send(res, 200, branchRequests)
  if (req.method === 'GET' && url.pathname === '/__created') return send(res, 200, created)
  if (req.method === 'GET' && url.pathname === '/__next_iid') return send(res, 200, { iid: lastIid + 1 })
  if (await githubBranches(req, res, path)) return
  if (await gitlabBranches(req, res, path)) return
  if (req.method === 'GET' && path.startsWith('/repos/')) return github(req, res, path) ?? notFound(res)
  if (path.startsWith('/ghe/api/') && req.headers.authorization !== `Bearer ${GHE_TOKEN}`) {
    return send(res, 401, { message: 'Bad credentials' })
  }
  if (req.method === 'GET' && path.startsWith('/ghe/api/v3/repos/')) {
    return github(req, res, path.slice('/ghe/api/v3'.length), 'ghe') ?? notFound(res)
  }
  if (req.method === 'POST' && path === '/ghe/api/graphql') {
    const { variables: { owner, name, number } } = await readBody(req)
    const fixture = fixtures.ghe[`${owner}/${name}/${number}`]
    const pullRequest = fixture && { reviewThreads: { nodes: fixture.threads.map((isResolved) => ({ isResolved })) } }
    return send(res, 200, { data: { repository: { pullRequest } } })
  }
  if (req.method === 'GET' && path.startsWith('/api/v4/')) return gitlab(req, res, path) ?? notFound(res)
  if (req.method === 'POST' && path === '/graphql') {
    const { variables: { owner, name, number } } = await readBody(req)
    const token = isOrbit(`${owner}/`) ? ORBIT_TOKENS.github : GITHUB_TOKEN
    if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { message: 'Bad credentials' })
    const fixture = fixtures.github[`${owner}/${name}/${number}`]
    const pullRequest = fixture && { reviewThreads: { nodes: fixture.threads.map((isResolved) => ({ isResolved })) } }
    return send(res, 200, { data: { repository: { pullRequest } } })
  }
  if (req.method === 'GET' && (m = path.match(/^\/avatars\/([\w-]+)\.svg$/))) {
    return send(res, 200, avatar(m[1]), { type: 'image/svg+xml' })
  }
  if (req.method === 'PUT' && (m = url.pathname.match(/^\/__fixtures\/(github|ghe)\/(.+)\/(\d+)$/))) {
    const [, namespace, repo, number] = m
    const key = `${repo.toLowerCase()}/${number}`
    const { reviews, checkRuns, statuses, threads, ...attrs } = await readBody(req)
    const fixture = fixtures[namespace][key] || githubPr(repo, Number(number), {}, namespace === 'ghe' ? GHE_URL : undefined)
    fixtures[namespace][key] = {
      pr: { ...fixture.pr, ...attrs },
      reviews: reviews ?? fixture.reviews,
      checkRuns: checkRuns ?? fixture.checkRuns,
      statuses: statuses ?? fixture.statuses,
      threads: threads ?? fixture.threads,
    }
    return send(res, 200, fixtures[namespace][key].pr)
  }
  if (req.method === 'PUT' && (m = url.pathname.match(/^\/__fixtures\/gitlab\/(.+)\/(\d+)$/))) {
    const key = `${m[1].toLowerCase()}/${m[2]}`
    const { commits, reviewers, approvals, discussions, ...attrs } = await readBody(req)
    const fixture = fixtures.gitlab[key] || gitlabMr(m[1], Number(m[2]), {})
    fixtures.gitlab[key] = {
      mr: { ...fixture.mr, ...attrs },
      commits: commits ?? fixture.commits,
      reviewers: reviewers ?? fixture.reviewers,
      approvals: approvals ?? fixture.approvals,
      discussions: discussions ?? fixture.discussions,
    }
    return send(res, 200, fixtures.gitlab[key].mr)
  }
  if (req.method === 'POST' && url.pathname === '/__reset') {
    fixtures = initialFixtures()
    repositories = initialRepositories()
    branchRequests = []
    created = []
    return send(res, 200, { status: 'ok' })
  }
  notFound(res)
  } catch (error) {
    if (!res.headersSent) send(res, error instanceof SyntaxError ? 400 : 500, { message: error.message })
  }
}).listen(4010, () => console.log('mock GitHub/GitLab API listening on :4010'))
