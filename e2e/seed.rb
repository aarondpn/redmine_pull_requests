# frozen_string_literal: true

# Prepares a fresh Redmine for the E2E tests:
#   docker compose exec redmine bin/rails runner plugins/redmine_pull_requests/e2e/seed.rb
Redmine::DefaultData::Loader.load('en') if Redmine::DefaultData::Loader.no_data?

ADMIN_API_KEY = 'e2e0000000000000000000000000000000000000'

def api_key(user, value)
  token = Token.find_or_create_by!(user: user, action: 'api')
  token.update_column(:value, value)
end

admin = User.find_by!(login: 'admin')
admin.password = admin.password_confirmation = 'admin12345'
admin.must_change_passwd = false
admin.save!
api_key(admin, ADMIN_API_KEY)

Setting.rest_api_enabled = '1'
Setting.host_name = 'localhost:3000'
Setting.default_language = 'en'
closed = IssueStatus.find_by!(name: 'Resolved')
Setting.commit_update_keywords = [{ 'keywords' => 'fixes,closes,resolves', 'status_id' => closed.id.to_s, 'done_ratio' => '100' },
                                  # a rule that sets no status
                                  { 'keywords' => 'progresses', 'done_ratio' => '50' }]
# The default instances (created by the migration) load from the mock API.
# Instances a test added and default flags it moved are what an interrupted
# test may have left behind.
PullRequestInstance.where.not(name: %w(GitHub GitLab)).destroy_all
{
  'github' => { api_url: 'http://mock-api:4010', token: 'e2e-github-token', webhook_secret: 'e2e-webhook-secret' },
  'gitlab' => { api_url: 'http://mock-api:4010/api/v4', token: 'e2e-gitlab-token', webhook_secret: 'e2e-gitlab-secret' }
}.each do |provider, attributes|
  name = RedminePullRequests.provider_name(provider)
  instance = PullRequestInstance.find_by(name: name) || PullRequestInstance.new(provider: provider)
  instance.update!(name: name, is_default: true, web_url: RedminePullRequests::DEFAULT_URLS[provider][:web], **attributes)
end
Setting.plugin_redmine_pull_requests = Setting.plugin_redmine_pull_requests.merge(
  # what an interrupted test may have left behind
  'apply_fix_keywords' => '1',
  'issue_notes' => '0',
  'bot_user_id' => '',
  'ready_status_id' => '',
  'merged_status_id' => '',
  'branch_name_template' => '',
  'title_template' => '',
  'description_template' => ''
)

Role.find_by!(name: 'Manager').tap do |r|
  r.add_permission!(:view_pull_requests, :manage_pull_requests, :manage_pull_request_settings, :create_pull_request_branches)
end
Role.find_by!(name: 'Developer').tap { |r| r.add_permission!(:view_pull_requests, :manage_pull_requests, :create_pull_request_branches) }
Role.find_by!(name: 'Reporter').tap { |r| r.add_permission!(:view_pull_requests) }
# may create branches, but not link pull requests (given in single projects by the tests)
Role.find_or_create_by!(name: 'Brancher') do |r|
  r.permissions = %i(view_issues view_pull_requests create_pull_request_branches)
  r.issues_visibility = 'all'
end

def user(login, firstname)
  User.find_by(login: login) || User.new.tap do |u|
    u.login = login
    u.firstname = firstname
    u.lastname = 'Tester'
    u.mail = "#{login}@example.com"
    u.password = u.password_confirmation = 'password123'
    u.save!
  end
end

developer = user('dev', 'Dana')
reporter = user('reporter', 'Remy')
manager = user('manager', 'Mia')
# author of the plugin's journals when set as bot user
bot = user('bot', 'Robo')
# The tests look for English labels, a language set by hand or by an
# interrupted screenshot run would break them
[admin, developer, reporter, manager].each { |u| u.update_column(:language, '') }

def project(identifier, name, modules)
  Project.find_by(identifier: identifier) || Project.new.tap do |p|
    p.identifier = identifier
    p.name = name
    p.is_public = false
    p.enabled_module_names = modules
    p.trackers = Tracker.all
    p.save!
  end
end

acme = project('acme', 'Acme Web', %w(issue_tracking pull_requests))
legacy = project('legacy', 'Legacy (module disabled)', %w(issue_tracking))
secret = project('secret', 'Secret (no members)', %w(issue_tracking pull_requests))
# the module is enabled, but no repository is allowed
unconfigured = project('unconfigured', 'Unconfigured', %w(issue_tracking pull_requests))
api_key(developer, 'e2e1000000000000000000000000000000000000')
api_key(reporter, 'e2e2000000000000000000000000000000000000')
api_key(manager, 'e2e3000000000000000000000000000000000000')

# Repositories whose pull requests may be linked (Project settings » Pull requests)
{
  acme => "# the repositories used by the tests\ngithub:acme/web\ngithub:acme/api\ngitlab:acme/platform/**",
  # would allow acme/web, but the module is disabled
  legacy => 'acme/web',
  secret => 'github:acme/secret',
  unconfigured => ''
}.each do |p, repositories|
  PullRequestProjectSetting.for(p).update!(repositories: repositories)
end

[acme, legacy, unconfigured].each do |p|
  { developer => 'Developer', reporter => 'Reporter', manager => 'Manager' }.each do |u, role|
    next if Member.exists?(project: p, user: u)

    Member.create!(project: p, principal: u, roles: [Role.find_by!(name: role)])
  end
end
# the workflow of the Developer role decides which status changes the bot user may make
Member.create!(project: acme, principal: bot, roles: [Role.find_by!(name: 'Developer')]) unless Member.exists?(project: acme, user: bot)
# Developers may reopen issues, so the tests show that the plugin doesn't
Tracker.all.each do |tracker|
  WorkflowTransition.find_or_create_by!(tracker: tracker, role: Role.find_by!(name: 'Developer'),
                                        old_status: IssueStatus.find_by!(name: 'Closed'),
                                        new_status: IssueStatus.find_by!(name: 'Feedback'))
end

puts 'seeded'
