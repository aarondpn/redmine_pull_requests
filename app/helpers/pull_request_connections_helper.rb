# frozen_string_literal: true

# Project settings » Pull requests: the connections of a project and how to
# set them up on GitHub or GitLab (PullRequestConnectionsController)
module PullRequestConnectionsHelper
  # Webhook events as named on GitHub and GitLab: the ones the connection
  # needs and those that keep reviews and checks up to date
  WEBHOOK_EVENTS = {
    'github' => { required: ['Pull requests'],
                  optional: ['Pull request reviews', 'Pull request review comments', 'Pull request review threads',
                             'Issue comments', 'Check runs', 'Check suites', 'Statuses'] },
    'gitlab' => { required: ['Merge request events'], optional: ['Comments', 'Pipeline events'] }
  }.freeze

  # Name of the access tokens created with the prefilled links, GitHub
  # allows up to 40 characters
  def pull_request_connection_token_name(connection)
    "Redmine #{connection.project.identifier}".first(40)
  end

  # The URL of the connection's webhook
  def pull_request_connection_hook_url(connection)
    pull_request_connection_webhook_url(connection.url_key)
  end

  # The webhook URL with line break opportunities, like the instances'
  def pull_request_connection_hook_url_tag(connection, **options)
    parts = pull_request_connection_hook_url(connection).split(%r{(?<=[^/]/)(?=[^/])})
    content_tag(:code, safe_join(parts.flat_map { |part| [part, tag.wbr] }[0...-1]), class: 'pr-webhook-url', **options)
  end

  # Pages where the webhook is added, [label, URL] each, for the saved path. GitHub: the
  # organization (an owner) or the repository; GitLab: the group (Premium and
  # Ultimate) or the project, which the path doesn't tell apart.
  def pull_request_connection_webhook_links(connection, path = connection.path_was)
    web = connection.instance.web_url.to_s.chomp('/')
    if connection.instance.gitlab?
      [[l(:label_pull_request_connection_gitlab_group, path: path), "#{web}/groups/#{path}/-/hooks"],
       [l(:label_pull_request_connection_gitlab_project, path: path), "#{web}/#{path}/-/hooks"]]
    elsif path.include?('/')
      [[l(:label_pull_request_connection_github_repository, path: path), "#{web}/#{path}/settings/hooks/new"]]
    else
      [[l(:label_pull_request_connection_github_organization, path: path), "#{web}/organizations/#{path}/settings/hooks/new"]]
    end
  end

  # Pages where an access token is created, prefilled where GitHub and
  # GitLab support it: GitHub's fine-grained tokens (name, owner,
  # permissions) and GitLab's personal access tokens (name, scopes). A hash
  # with a [label, URL] each for a read-only token (:read, links and
  # refreshes) and one with write access (:write, also creates branches), and
  # the other pages (:other) whose tokens are configured by hand.
  #   GitHub: Pull requests and Commit statuses read-only, with Contents read
  #           and write for branches (parameters pull_requests, statuses,
  #           contents)
  #   GitLab: the read_api scope, api for branches and merge requests
  def pull_request_connection_token_links(connection, path = connection.path_was)
    web = connection.instance.web_url.to_s.chomp('/')
    name = pull_request_connection_token_name(connection)
    if connection.instance.gitlab?
      personal = ->(scopes) { "#{web}/-/user_settings/personal_access_tokens?#{{ name: name, scopes: scopes }.to_query}" }
      { read: [l(:label_pull_request_connection_gitlab_personal_token), personal.call('read_api')],
        write: [l(:label_pull_request_connection_gitlab_personal_token_write), personal.call('api')],
        other: [[l(:label_pull_request_connection_gitlab_group_token, path: path), "#{web}/groups/#{path}/-/settings/access_tokens"],
                [l(:label_pull_request_connection_gitlab_project_token, path: path), "#{web}/#{path}/-/settings/access_tokens"]] }
    else
      read = { name: name, target_name: path.split('/').first, pull_requests: 'read', statuses: 'read' }
      fine_grained = ->(query) { "#{web}/settings/personal-access-tokens/new?#{query.to_query}" }
      { read: [l(:label_pull_request_connection_github_fine_grained_token), fine_grained.call(read)],
        write: [l(:label_pull_request_connection_github_fine_grained_token_write), fine_grained.call(read.merge(contents: 'write'))],
        other: [[l(:label_pull_request_connection_github_classic_token), "#{web}/settings/tokens/new"]] }
    end
  end

  def pull_request_connection_external_link(label, url)
    link_to label, url, class: 'external', target: '_blank', rel: 'noopener noreferrer'
  end

  def pull_request_connection_title(*items)
    title [l(:label_settings), settings_project_path(@project, tab: 'pull_requests')], l(:label_pull_request_plural), *items
  end
end
