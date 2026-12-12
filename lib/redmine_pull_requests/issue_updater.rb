# frozen_string_literal: true

module RedminePullRequests
  # Updates the linked issues for a pull request Activity, as the bot user:
  # adds a history note ("History notes" setting) and changes the status when
  # the pull request is ready for review or merged ("Status when ..." settings)
  # if the workflow allows the bot user that transition. Each activity updates
  # each issue once: redelivered webhooks are ignored, but an issue that could
  # not be updated is tried again on the next delivery.
  #
  # Only issues of projects that allow the repository are updated, or for
  # events of a project's webhook only those its connection reaches.
  class IssueUpdater
    include Redmine::I18n

    # Characters of a review text quoted in the note
    BODY_LIMIT = 300

    # keyword_issues - issues whose fixing keyword sets their status when the
    #                  pull request is merged
    # connection     - PullRequestConnection whose webhook sent the activity
    def initialize(pull_request, activity, keyword_issues: [], connection: nil)
      @pull_request = pull_request
      @activity = activity
      @keyword_issue_ids = keyword_issues.map(&:id)
      @connection = connection
    end

    # Returns the updated issues
    def update
      return [] unless @activity && enabled?
      # a late "opened" delivery for a pull request that is already merged or closed
      return [] if @activity.type == 'ready' && !@pull_request.open?

      ids = @pull_request.issue_pull_requests.pluck(:issue_id)
      issues =
        if @connection
          @connection.issues(ids)
        else
          RedminePullRequests.allowed_issues(ids, @pull_request.provider, @pull_request.repository)
        end
      issues.select { |issue| update_once(issue) }
    end

    private

    # The activity is recorded per issue together with its update, so a failed
    # update is rolled back with it. A concurrent delivery of the same activity
    # waits for this transaction and then finds the activity recorded.
    # Tries again once if the issue was changed at the same time, in a new
    # transaction: with REPEATABLE READ (the default of MySQL) the first one
    # would read the outdated issue again.
    def update_once(issue)
      attempts = 0
      begin
        updated = false
        PullRequestActivity.transaction(requires_new: true) do
          if PullRequestActivity.claim(@pull_request, "#{@activity.key}:#{issue.id}")
            updated = update_issue(issue)
            raise ActiveRecord::Rollback unless updated
          end
        end
        updated
      rescue ActiveRecord::StaleObjectError
        attempts += 1
        retry if attempts == 1
        Rails.logger.warn("Issue ##{issue.id} was changed concurrently, not updated for #{@pull_request.reference}")
        false
      end
    end

    def enabled?
      notes? || status
    end

    def notes?
      RedminePullRequests.setting?('issue_notes')
    end

    # The status for the activity, if one is set
    def status
      return @status if defined?(@status)

      # closing a pull request can end the work on an issue as well, see #work_done?
      type = @activity.type == 'closed' ? 'merged' : @activity.type
      id = RedminePullRequests.settings["#{type}_status_id"] if %w(ready merged).include?(type)
      @status = id.present? ? IssueStatus.find_by(id: id) : nil
    end

    # Returns true if the issue was updated
    def update_issue(issue)
      issue.reload
      change_issue(issue)
    rescue ActiveRecord::RecordNotFound # deleted in the meantime
      false
    end

    def change_issue(issue)
      user = RedminePullRequests.bot_user
      issue.init_journal(user, notes? ? note : nil)
      issue.status = status if change_status?(issue, user)
      return false unless issue.status_id_changed? || notes?
      return true if issue.save

      Rails.logger.warn("Issue ##{issue.id} could not be updated for #{@pull_request.reference}: #{issue.errors.full_messages}")
      return false unless issue.status_id_changed? && notes?

      # the status can't be changed (e.g. a required field is missing), the note is still added
      issue.reload
      issue.init_journal(user, note)
      issue.save
    end

    # The status changes for issues the pull request works on, not for those
    # it only mentions. A closed issue stays closed, like with fixing keywords.
    def change_status?(issue, user)
      return false unless status && issue.status_id != status.id && !issue.closed? && works_on?(issue)
      return false unless @activity.type == 'ready' || work_done?(issue)

      issue.new_statuses_allowed_to(user).include?(status)
    end

    # The pull request references the issue with a keyword or in its branch
    # name, or was linked by hand
    def works_on?(issue)
      @pull_request.issue_pull_requests.where(issue_id: issue.id, mention: false).exists?
    end

    # The merge status is set when no other open pull request works on the
    # issue: by the merge, unless a fixing keyword sets the status, or by
    # closing the last open pull request the issue waited for
    def work_done?(issue)
      return false if other_work(issue, 'open').exists?

      @activity.type == 'merged' ? !@keyword_issue_ids.include?(issue.id) : waited?(issue)
    end

    # Another pull request that works on the issue was merged while this one
    # was open, not before: a pull request for later work on the issue can be
    # closed without bringing the merge status back
    def waited?(issue)
      opened_at = @pull_request.opened_at
      opened_at.present? && other_work(issue, 'merged').where(PullRequest.arel_table[:merged_at].gt(opened_at)).exists?
    end

    # Other pull requests in +state+ that work on the issue
    def other_work(issue, state)
      PullRequest.where(state: state).where.not(id: @pull_request.id).joins(:issue_pull_requests).
        where(issue_pull_requests: { issue_id: issue.id, mention: false })
    end

    def note
      text = ll(Setting.default_language, :"text_pull_request_note_#{@activity.type}",
                reference: @pull_request.reference, url: @pull_request.url,
                user: escape(@activity.user.presence || '?'), branch: escape(@pull_request.base_ref),
                sha: @activity.sha.to_s.first(8))
      body = quote(@activity.body)
      body ? "#{text}\n\n#{body}" : text
    end

    # The start of the review text as a quote
    def quote(body)
      body = body.to_s.strip
      return if body.empty?

      body = "#{body.first(BODY_LIMIT).rstrip}…" if body.length > BODY_LIMIT
      escape(body).lines.map { |line| "> #{line.rstrip}" }.join("\n")
    end

    # Text from GitHub or GitLab doesn't run Redmine macros ("!{{" escapes
    # one, also the last two braces of "{{{macro}}}") and doesn't mention
    # Redmine users: after a zero width space Redmine reads no login
    def escape(text)
      text.to_s.gsub(/\{\{(?=\w)/, '!{{').gsub(/(?<!\w)@(?=[\w.@-])/, "@\u200B")
    end
  end
end
