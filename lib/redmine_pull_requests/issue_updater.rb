# frozen_string_literal: true

module RedminePullRequests
  # Adds a history note for a pull request Activity to the linked issues
  # ("History notes" setting), written by the bot user. Each activity updates
  # the issues once, redelivered webhooks are ignored.
  class IssueUpdater
    include Redmine::I18n

    # Characters of a review text quoted in the note
    BODY_LIMIT = 300

    def initialize(pull_request, activity)
      @pull_request = pull_request
      @activity = activity
    end

    # Returns the updated issues
    def update
      return [] unless @activity && enabled?

      issues = RedminePullRequests.allowed_issues(@pull_request.issue_pull_requests.pluck(:issue_id),
                                                  @pull_request.provider, @pull_request.repository)
      return [] if issues.empty? || !PullRequestActivity.claim(@pull_request, @activity.key)

      issues.select { |issue| update_issue(issue) }
    end

    private

    def enabled?
      RedminePullRequests.setting?('issue_notes')
    end

    def update_issue(issue)
      issue.reload
      issue.init_journal(RedminePullRequests.bot_user, note)
      issue.save.tap do |saved|
        Rails.logger.warn("Issue ##{issue.id} could not be updated for #{@pull_request.reference}: #{issue.errors.full_messages}") unless saved
      end
    rescue ActiveRecord::StaleObjectError
      Rails.logger.warn("Issue ##{issue.id} was changed concurrently, not updated for #{@pull_request.reference}")
      false
    end

    def note
      text = ll(Setting.default_language, :"text_pull_request_note_#{@activity.type}",
                reference: @pull_request.reference, url: @pull_request.url, user: @activity.user.presence || '?',
                branch: @pull_request.base_ref, sha: @activity.sha.to_s.first(8))
      body = quote(@activity.body)
      body ? "#{text}\n\n#{body}" : text
    end

    # The start of the review text as a quote, Redmine macros are not run
    def quote(body)
      body = body.to_s.strip
      return if body.empty?

      body = "#{body.first(BODY_LIMIT).rstrip}…" if body.length > BODY_LIMIT
      body.gsub('{{', '!{{').lines.map { |line| "> #{line.rstrip}" }.join("\n")
    end
  end
end
