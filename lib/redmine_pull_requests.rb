# frozen_string_literal: true

module RedminePullRequests
  PROVIDERS = %w(github gitlab).freeze

  # Of github.com and gitlab.com, the API URL of GitHub Enterprise and
  # self-managed GitLab is derived from the web URL (PullRequestInstance)
  DEFAULT_URLS = {
    'github' => { web: 'https://github.com', api: 'https://api.github.com' },
    'gitlab' => { web: 'https://gitlab.com', api: 'https://gitlab.com/api/v4' }
  }.freeze

  # Parameters of the instance form that hold credentials, filtered from the logs
  SECRET_PARAMETERS = %w(token webhook_secret).freeze

  # "owner/repo" on GitHub, "group/subgroup/project" on GitLab
  REPOSITORY_FORMATS = {
    'github' => %r{\A[\w.-]+/[\w.-]+\z},
    'gitlab' => %r{\A[\w.-]+(?:/[\w.-]+)+\z}
  }.freeze

  # The path of a project's connection (PullRequestConnection): a GitHub owner
  # or "owner/repo", a GitLab group, subgroup or project
  PATH_FORMATS = {
    'github' => %r{\A[\w.-]+(?:/[\w.-]+)?\z},
    'gitlab' => %r{\A[\w.-]+(?:/[\w.-]+)*\z}
  }.freeze

  # Invalid or unexpected webhook payload
  class InvalidPayload < StandardError; end

  def self.settings
    Setting.plugin_redmine_pull_requests
  end

  def self.setting?(name)
    settings[name].to_s == '1'
  end

  # Author of the journals the plugin writes. Anonymous if not set, or if the
  # user was locked or deleted.
  def self.bot_user
    User.active.find_by(id: settings['bot_user_id'].presence) || User.anonymous
  end

  # Issues of active projects with the module enabled that allow the
  # repository (Project settings » Pull requests)
  def self.allowed_issues(ids, provider, repository)
    return [] if ids.empty?

    issues = Issue.joins(:project).where(id: ids).
      where(projects: { status: Project::STATUS_ACTIVE }).
      where(project_id: EnabledModule.where(name: 'pull_requests').select(:project_id)).to_a
    allowed = PullRequestProjectSetting.allowed_project_ids(issues.map(&:project_id).uniq, provider, repository)
    issues.select { |issue| allowed.include?(issue.project_id) }
  end

  # The projects of +scope+ that are active and have the module enabled
  def self.enabled_projects(scope = Project.all)
    scope.where(status: Project::STATUS_ACTIVE).where(id: EnabledModule.where(name: 'pull_requests').select(:project_id))
  end

  def self.client_class(provider)
    { 'github' => GithubClient, 'gitlab' => GitlabClient }.fetch(provider.to_s)
  end

  def self.provider_name(provider)
    { 'github' => 'GitHub', 'gitlab' => 'GitLab' }.fetch(provider.to_s)
  end

  def self.valid_repository?(provider, repository)
    repository.is_a?(String) && REPOSITORY_FORMATS.fetch(provider).match?(repository) &&
      repository.split('/').none? { |segment| segment.match?(/\A\.+\z/) }
  end

  # Returns [instance, repository, number] for a pull/merge request URL of
  # one of the instances (PullRequestInstance) or nil. The instance is the one
  # whose web URL the URL starts with, which may have a relative URL root.
  #   https://github.com/acme/web/pull/42                    => [<github.com>, "acme/web", 42]
  #   https://gitlab.com/acme/platform/web/-/merge_requests/7 => [<gitlab.com>, "acme/platform/web", 7]
  def self.parse_url(url)
    uri = URI.parse(url.to_s.strip)
    return unless uri.is_a?(URI::HTTP) && uri.host

    host = uri.port == uri.default_port ? uri.host.downcase : "#{uri.host.downcase}:#{uri.port}"
    PullRequestInstance.matching(host, uri.path).each do |instance|
      repository, number = instance.client_class.parse_path(uri.path.delete_prefix(instance.web_path))
      return [instance, repository, number] if repository && valid_repository?(instance.provider, repository)
    end
    nil
  rescue URI::InvalidURIError
    nil
  end
end
