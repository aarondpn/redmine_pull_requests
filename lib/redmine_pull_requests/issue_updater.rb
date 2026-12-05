# frozen_string_literal: true

module RedminePullRequests
  # Updates the linked issues for a pull request Activity, as the bot user:
  # adds a history note ("History notes" setting) and changes the status when
  # the pull request is ready for review or merged ("Status when ..." settings)
  # if the workflow allows the bot user that transition. Each activity updates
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
      return [] if issues.empty?

      # The activity is recorded together with the updates, so a redelivery
      # can try again if they fail. A concurrent delivery of the same activity
      # waits for this transaction and then finds the activity recorded.
      PullRequestActivity.transaction do
        if PullRequestActivity.claim(@pull_request, @activity.key)
          issues.select { |issue| update_issue(issue) }
        else
          []
        end
      end
    end

    private

    def enabled?
      notes? || status
    end

    def notes?
      RedminePullRequests.setting?('issue_notes')
    end

    # The status for the activity, if one is set
    def status
      return @status if defined?(@status)

      id = RedminePullRequests.settings["#{@activity.type}_status_id"] if %w(ready merged).include?(@activity.type)
      @status = id.present? ? IssueStatus.find_by(id: id) : nil
    end

    # Returns true if the issue was updated. Tries again once if the issue
    # was changed at the same time.
    def update_issue(issue)
      attempts = 0
      begin
        issue.reload
        change_issue(issue)
      rescue ActiveRecord::StaleObjectError
        attempts += 1
        retry if attempts == 1
        Rails.logger.warn("Issue ##{issue.id} was changed concurrently, not updated for #{@pull_request.reference}")
        false
      end
    rescue ActiveRecord::RecordNotFound # deleted in the meantime
      false
    end

    def change_issue(issue)
      user = RedminePullRequests.bot_user
      issue.init_journal(user, notes? ? note : nil)
      if status && issue.status_id != status.id && issue.new_statuses_allowed_to(user).include?(status)
        issue.status = status
      end
      return false unless issue.status_id_changed? || notes?
      return true if issue.save

      Rails.logger.warn("Issue ##{issue.id} could not be updated for #{@pull_request.reference}: #{issue.errors.full_messages}")
      return false unless issue.status_id_changed? && notes?

      # the status can't be changed (e.g. a required field is missing), the note is still added
      issue.reload
      issue.init_journal(user, note)
      issue.save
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
      # "!{{" escapes a macro, also the last two braces of "{{{macro}}}"
      body.gsub(/\{\{(?=\w)/, '!{{').lines.map { |line| "> #{line.rstrip}" }.join("\n")
    end
  end
end
