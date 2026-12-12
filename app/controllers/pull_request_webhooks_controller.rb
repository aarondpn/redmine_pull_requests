# frozen_string_literal: true

# Receives GitHub and GitLab webhooks.
#
# Every instance (PullRequestInstance) has its own URL,
# /pull_requests/webhooks/<url key>, verified with its webhook secret. The
# URLs of version 1.2, /pull_requests/github/webhook and
# /pull_requests/gitlab/webhook, are those of the default instance of the
# provider.
#
# Every connection of a project (PullRequestConnection) has its own URL as
# well, /pull_requests/hooks/<url key>, verified with its webhook secret. It
# only accepts events of the repositories below the connection's path and
# only reaches the issues of its project (and subprojects, see
# PullRequestConnection#project_ids), without the allowed repositories.
#
# GitHub: content type "application/json", the secret is verified with the
# X-Hub-Signature-256 HMAC. Events: pull requests, plus pull request reviews,
# review comments, review threads, issue comments, check runs/suites and
# statuses to keep reviews and checks up to date.
# GitLab: the secret token is sent in X-Gitlab-Token. Triggers: merge request
# events, plus comments and pipeline events.
#
# Review, comment and checks events only queue a refresh of the affected pull
# requests (RedminePullRequests::RefreshJob), so deliveries are answered fast.
class PullRequestWebhooksController < ActionController::Base
  skip_forgery_protection

  # Not an ApplicationController: reload settings changed by other processes
  before_action { Setting.check_cache }
  before_action :find_instance
  before_action :require_secret
  before_action :verify_signature
  before_action :require_connection_project, if: -> { @connection }

  def receive
    @instance.gitlab? ? receive_gitlab : receive_github
  end

  rescue_from JSON::ParserError do
    render json: { error: 'invalid JSON payload' }, status: :bad_request
  end

  rescue_from RedminePullRequests::InvalidPayload do |e|
    render json: { error: e.message }, status: 422
  end

  rescue_from ActiveRecord::RecordInvalid do |e|
    render json: { error: e.record.errors.full_messages.to_sentence }, status: 422
  end

  private

  def receive_github
    case request.headers['X-GitHub-Event']
    when 'ping'
      render json: { status: 'ok' }
    when 'pull_request'
      process_event RedminePullRequests::GithubClient.webhook_event(payload, @instance)
    else
      event = request.headers['X-GitHub-Event']
      if RedminePullRequests::GithubClient::DETAIL_EVENTS.include?(event)
        return unless covered?(payload_dig('repository', 'full_name'))
      end
      update_reviewed_issues if event == 'pull_request_review'
      refresh_pull_requests RedminePullRequests::GithubClient.affected_pull_requests(@instance, event, payload)
    end
  end

  def receive_gitlab
    if request.headers['X-Gitlab-Event'] == 'Merge Request Hook'
      process_event RedminePullRequests::GitlabClient.webhook_event(payload, @instance)
    else
      event = request.headers['X-Gitlab-Event']
      if RedminePullRequests::GitlabClient::DETAIL_EVENTS.include?(event)
        return unless covered?(payload_dig('project', 'path_with_namespace'))
      end
      refresh_pull_requests RedminePullRequests::GitlabClient.affected_pull_requests(@instance, event, payload)
    end
  end

  # By the url key of a connection and its instance, by the url key of the
  # instance, or the default instance of the provider for the URLs of version
  # 1.2. Only path parameters count, a query string can't pick another
  # instance or connection.
  def find_instance
    if (key = request.path_parameters[:connection_key])
      @connection = PullRequestConnection.includes(:instance, :project).find_by(url_key: key.to_s)
      return render json: { error: 'unknown connection' }, status: :not_found unless @connection

      @instance = @connection.instance
      return
    end

    key = request.path_parameters[:key]
    @instance =
      if key
        PullRequestInstance.find_by(url_key: key.to_s)
      else
        PullRequestInstance.default_for(request.path_parameters[:provider])
      end
    render json: { error: 'unknown instance' }, status: :not_found unless @instance
  end

  # The project of a connection must be active and have the module enabled.
  # Checked after the signature, so the state of the project isn't revealed
  # to others.
  def require_connection_project
    return if @connection.project_ids.any?

    render json: { error: 'the project is not active or the pull requests module is disabled' }, status: :forbidden
  end

  # A connection accepts events of the repositories below its path only.
  # Renders the error and returns false for other repositories.
  def covered?(repository)
    return true unless @connection
    return true if repository.is_a?(String) && @connection.covers?(repository)

    render json: { error: "the repository #{repository.to_s.first(255)} is not covered by this connection" }, status: :forbidden
    false
  end

  def payload
    @payload ||= JSON.parse(request.raw_post).tap do |payload|
      raise JSON::ParserError, 'not an object' unless payload.is_a?(Hash)
    end
  end

  def payload_dig(*keys)
    payload.dig(*keys)
  rescue TypeError
    raise RedminePullRequests::InvalidPayload, 'invalid payload'
  end

  def process_event(event)
    return if event && !covered?(event.repository)

    event.connection = @connection if event
    processor = RedminePullRequests::WebhookProcessor.new(event)
    processed = processor.process
    render json: {
      status: processed ? 'processed' : 'ignored',
      pull_request: processor.pull_request&.reference,
      linked_issues: processor.linked_issues.map(&:id),
      fixed_issues: processor.fixed_issues.map(&:id),
      updated_issues: processor.updated_issues.map(&:id)
    }
  end

  # Approvals and change requests of known pull requests
  def update_reviewed_issues
    repository, number, activity = RedminePullRequests::GithubClient.review_activity(payload)
    return unless activity && RedminePullRequests.valid_repository?('github', repository) && number.is_a?(Integer)

    pull_request = PullRequest.in_repository(@instance, repository).find_by(number: number)
    RedminePullRequests::IssueUpdater.new(pull_request, activity, connection: @connection).update if pull_request
  end

  # A connection only refreshes pull requests linked to issues it reaches,
  # with its own token if it has one
  def refresh_pull_requests(scope)
    scope = @connection.linked_pull_requests(scope) if @connection
    queued = RedminePullRequests::RefreshJob.enqueue(scope.includes(:instance).to_a, connection: @connection)
    render json: { status: queued.any? ? 'queued' : 'ignored', pull_requests: queued.map(&:reference) }
  end

  def secret
    @connection ? @connection.webhook_secret : @instance.effective_webhook_secret
  end

  def require_secret
    render json: { error: 'webhook secret is not configured' }, status: :forbidden if secret.blank?
  end

  def verify_signature
    valid =
      if @instance.gitlab?
        ActiveSupport::SecurityUtils.secure_compare(secret, request.headers['X-Gitlab-Token'].to_s)
      else
        expected = 'sha256=' + OpenSSL::HMAC.hexdigest('SHA256', secret, request.raw_post)
        ActiveSupport::SecurityUtils.secure_compare(expected, request.headers['X-Hub-Signature-256'].to_s)
      end
    render json: { error: 'invalid signature' }, status: :unauthorized unless valid
  end
end
