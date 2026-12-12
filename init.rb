# frozen_string_literal: true

Redmine::Plugin.register :redmine_pull_requests do
  name 'Pull Requests'
  author 'Aaron Döppner'
  description 'Link GitHub pull requests and GitLab merge requests to Redmine issues and keep their state in sync.'
  version '1.2.0'
  url 'https://github.com/aarondpn/redmine_pull_requests'
  requires_redmine version_or_higher: '5.0.0'

  # GitHub and GitLab are configured as instances (PullRequestInstance),
  # which are listed in the settings
  settings partial: 'settings/pull_requests_settings',
           default: {
             'link_bare_refs' => '1',
             'link_branch_refs' => '1',
             'apply_fix_keywords' => '1',
             'bot_user_id' => '',
             'issue_notes' => '0',
             'ready_status_id' => '',
             'merged_status_id' => '',
             # blank for the built-in templates (RedminePullRequests::Templates)
             'branch_name_template' => '',
             'title_template' => '',
             'description_template' => ''
           }

  project_module :pull_requests do
    permission :view_pull_requests, { pull_requests: [:index, :show], pull_request_branches: :index }, read: true
    permission :manage_pull_requests, { pull_requests: [:create, :destroy, :refresh] }
    # in the issue's project, with a connection that has an access token
    permission :create_pull_request_branches, { pull_request_branches: [:new, :branches, :create, :destroy] }
    permission :manage_pull_request_settings, { projects: :settings, pull_request_settings: :update,
                                                pull_request_connections: [:new, :create, :edit, :update, :destroy] },
               require: :member
  end
end

# Keeps access tokens and webhook secrets of the instance and connection forms out of the logs
secret_filter = /\Apull_request_(?:instance|connection)\.(?:#{RedminePullRequests::SECRET_PARAMETERS.join('|')})\z/
filters = Rails.application.config.filter_parameters
filters << secret_filter unless filters.include?(secret_filter)

Issue.include RedminePullRequests::IssuePatch unless Issue.included_modules.include?(RedminePullRequests::IssuePatch)
Project.include RedminePullRequests::ProjectPatch unless Project.included_modules.include?(RedminePullRequests::ProjectPatch)
unless SettingsController.included_modules.include?(RedminePullRequests::SettingsControllerPatch)
  SettingsController.include RedminePullRequests::SettingsControllerPatch
end
RedminePullRequests::Hooks # registers the view hooks
IssuesController.helper PullRequestsHelper
ProjectsController.helper RedminePullRequests::ProjectSettingsTab
ProjectsController.helper PullRequestsHelper
ProjectsController.helper PullRequestInstancesHelper
ProjectsController.helper PullRequestConnectionsHelper
SettingsController.helper PullRequestsHelper
SettingsController.helper PullRequestInstancesHelper
