# frozen_string_literal: true

module RedminePullRequests
  # Handles a pull/merge request WebhookEvent: keeps linked pull requests up to
  # date, links newly referenced issues, applies fixing keywords on merge and
  # updates the linked issues for the activity (see IssueUpdater).
  # Only issues of projects that allow the repository are linked or fixed.
  #
  # Events of a project's webhook (WebhookEvent#connection) only link, fix and
  # update the issues the connection reaches (PullRequestConnection#project_ids),
  # whatever the projects allow. Links to other issues stay and are updated by
  # the webhooks that made them.
  #
  # The payload of a project's webhook is not verified: whoever knows the
  # connection's secret can send any details. It is only stored in a pull
  # request that isn't linked to issues outside the connection's reach and
  # whose merge isn't verified, otherwise it is only used for this event and
  # the pull request is reloaded from the API. Stored, it only counts until
  # the first verified source replaces it (see
  # PullRequest#assign_verified_details), so it never misleads other projects.
  # A pull request that is linked to issues outside the connection's reach is
  # only linked to the connection's issues once the token of the connection's
  # project, or else the instance's, could read it: the connection can't
  # attach its issues to read what other projects' tokens loaded. For the
  # same reason the links it made to a pull request that wasn't verified are
  # removed when another project's token is the first to read it (see
  # PullRequest#assign_verified_details), and a known pull request without
  # links starts over with the payload (#orphan?).
  #
  # A pull request opened from a branch that was created from an issue
  # (PullRequestBranch) is linked to that issue, whatever the branch name
  # says, see #branch_issues.
  class WebhookProcessor
    include Redmine::I18n

    # References processed per event, the rest is ignored
    MAX_REFERENCES = 50

    # Recorded when the webhook of the instance applies the fixing keywords
    # (see #claim_fixes)
    INSTANCE_FIXES_KEY = 'fixes:instance'

    attr_reader :pull_request, :linked_issues, :fixed_issues, :updated_issues

    def initialize(event)
      @event = event
      @linked_issues = []
      @fixed_issues = []
      @updated_issues = []
    end

    # Concurrent deliveries for a new pull request (e.g. "opened" and
    # "review_requested") may both try to create it, the second one is
    # retried with the record of the first.
    def process
      return false unless @event

      attempts = 0
      begin
        process_event
      rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid => e
        attempts += 1
        retry if attempts == 1 && PullRequest.duplicate_error?(e)
        raise
      end
    end

    private

    def process_event
      @linked_issues = []
      @fixed_issues = []
      @updated_issues = []
      @connection = @event.connection
      @pull_request = PullRequest.find_or_initialize_by_reference(@event.instance, @event.repository, @event.number)
      @project_ids = @connection&.project_ids
      shared = shared?
      orphan = orphan?
      store = orphan || store_payload?(shared)
      assign_payload(forget: orphan)
      # the name as used by GitHub/GitLab, a manual link may differ in case
      @pull_request.repository = @event.repository

      parser = ReferenceParser.new
      refs = parser.parse(title: @event.title, body: @event.body, branch: @event.branch).
        first(MAX_REFERENCES).to_h
      issues = referenced_issues(refs.keys)
      branches = branch_issues
      return false if @pull_request.new_record? && issues.empty? && branches.empty?

      linked = (@pull_request.new_record? || @event.link) ? issues : []
      if shared && new_links?(linked + branches.keys)
        if read_details
          store = true
        else
          linked = []
          branches = {}
        end
      end

      PullRequest.transaction do
        @pull_request.save! if store
        linked.each do |issue|
          mention = parser.mentions.include?(issue.id)
          @linked_issues << issue if @pull_request.link_issue(issue, source: 'webhook', mention: mention)
        end
        # created from the issue by the user for this pull request: like a link by hand, never a mention
        branches.each do |issue, branch|
          @linked_issues << issue if @pull_request.link_issue(issue, user: branch.user, source: 'manual')
        end
        within = Issue.where(project_id: @project_ids).select(:id) if @project_ids
        @pull_request.sync_mentions(parser.references, within: within)
      end
      @linked_issues.uniq!

      apply_fixes(issues, refs) if @event.merge && @pull_request.merged?
      @updated_issues = IssueUpdater.new(@pull_request, @event.activity, connection: @connection,
                                         keyword_issues: keyword_issues(issues, refs)).update
      # Loads details missing in the payload (reviews, checks, ...), or those
      # of a payload that wasn't stored
      RefreshJob.enqueue([@pull_request], connection: @connection) if @event.refresh || !store
      true
    end

    # A pull request of a project's webhook event that is linked to issues
    # the connection doesn't reach
    def shared?
      return false unless @project_ids && @pull_request.persisted?

      @pull_request.issue_pull_requests.joins(:issue).where.not(issues: { project_id: @project_ids }).exists?
    end

    # The payload of the instance's webhook is always stored. That of a
    # project's webhook not in a pull request that other projects see
    # (shared), nor in one whose merge is verified: it would stay merged
    # anyway, but the merge would no longer count as verified.
    def store_payload?(shared)
      return true unless @connection

      !shared && !(@pull_request.persisted? && @pull_request.verified? && @pull_request.merged?)
    end

    # A known pull request of a project's webhook event that no issue is
    # linked to any more: its details may have been read with the token of
    # another project, the payload replaces them all like for a new one
    def orphan?
      !!@connection && @pull_request.persisted? && !@pull_request.issue_pull_requests.exists?
    end

    def assign_payload(forget: false)
      if @connection
        @pull_request.assign_payload_details(@event.attributes, @connection, forget: forget)
      else
        @pull_request.assign_verified_details(@event.attributes)
      end
      # also for this event if the payload isn't stored, e.g. a late "opened" delivery
      @pull_request.keep_merge if @pull_request.keep_merge?
    end

    # Whether some of the issues aren't linked yet
    def new_links?(issues)
      return false if issues.empty?

      ids = issues.map(&:id)
      (ids - @pull_request.issue_pull_requests.where(issue_id: ids).pluck(:issue_id)).any?
    end

    # Reads the pull request from the API for a project's webhook: with the
    # token of the connection's project (PullRequestConnection.token_for), or
    # failing that with the instance's. Assigns the details and returns true
    # if one of them could read it.
    def read_details
      source = PullRequestConnection.token_for(@event.instance, @pull_request.repository, preferred: @connection)
      [source, @event.instance].compact.each do |reader|
        attributes = reader.client.fetch(@pull_request.repository, @pull_request.number)
        # restore verified DB fields (e.g. reviews/checks) before overlaying API details
        @pull_request.reload if @pull_request.persisted?
        @pull_request.assign_verified_details(attributes, source: (reader if reader.is_a?(PullRequestConnection)))
        return true
      rescue Client::Error => e
        Rails.logger.info("[redmine_pull_requests] #{@pull_request.reference} could not be read for #{@connection}: #{e.message}")
      end
      false
    end

    # The issues that branches with the head branch of the pull request were
    # created from (PullRequestBranch), on the same instance and repository
    # (case-insensitive), not from a fork, as {issue => branch}. Whatever the
    # branch name and the "Link by branch name" setting say, but like any
    # other link only issues the webhook reaches: of the connection's projects
    # for a project's webhook, of projects that allow the repository for the
    # instance's webhook. That a connection's token created the branch is no
    # reason for the instance's webhook to reach a project that doesn't allow
    # the repository, its secret can send events for any repository.
    def branch_issues
      return {} if @event.branch.blank? || @event.fork

      branches = PullRequestBranch.where(instance_id: @event.instance.id, name: @event.branch).
        where('LOWER(repository) = ?', @event.repository.downcase).includes(:user).sorted.to_a
      return {} if branches.empty?

      referenced_issues(branches.map(&:issue_id).uniq).to_h do |issue|
        [issue, branches.detect { |branch| branch.issue_id == issue.id }]
      end
    end

    # Fixing keywords are applied once, on the first delivery of the merge
    # event, no matter what other events or refreshes saw before: once by
    # the webhook of the instance and once by each project's webhook, each to
    # the issues it reaches, and to each issue only once
    def apply_fixes(issues, refs)
      return unless claim_fixes && RedminePullRequests.setting?('apply_fix_keywords')

      linked_ids = @pull_request.issue_pull_requests.pluck(:issue_id)
      issues.select { |issue| linked_ids.include?(issue.id) }.each do |issue|
        keyword = refs[issue.id]
        next unless keyword && PullRequestActivity.claim(@pull_request, "fix:#{issue.id}")

        @fixed_issues << issue if fix_issue(issue, keyword)
      end
    end

    # The instance's webhook claims the merge with merge_fixes_applied_at and
    # records that it did, a project's webhook with an activity of its
    # connection. Up to version 1.2 only the instance's webhook applied fixing
    # keywords, to every issue it reached and without the records per issue:
    # a pull request whose merge_fixes_applied_at is set without the
    # instance's record was merged before the upgrade and counts as claimed
    # for the projects' webhooks too. If the instance's webhook claimed the
    # merge since, a project's webhook still applies the keywords of its own
    # issues (each issue only once, see #apply_fixes).
    def claim_fixes
      if @connection
        return false if fixes_applied_before_upgrade?

        PullRequestActivity.claim(@pull_request, "fixes:connection:#{@connection.id}")
      else
        PullRequest.transaction do
          claimed = PullRequest.where(id: @pull_request.id, merge_fixes_applied_at: nil).
            update_all(merge_fixes_applied_at: Time.now).positive?
          PullRequestActivity.claim(@pull_request, INSTANCE_FIXES_KEY) if claimed
          claimed
        end
      end
    end

    def fixes_applied_before_upgrade?
      PullRequest.where(id: @pull_request.id).where.not(merge_fixes_applied_at: nil).exists? &&
        !PullRequestActivity.where(pull_request_id: @pull_request.id, key: INSTANCE_FIXES_KEY).exists?
    end

    # Issues whose fixing keyword sets a status when the pull request is
    # merged: they keep it, "Status on merge" is not for them
    def keyword_issues(issues, refs)
      return [] unless @event.merge && RedminePullRequests.setting?('apply_fix_keywords')

      issues.select { |issue| refs[issue.id] && fix_rule(issue, refs[issue.id]).try(:[], 'status_id').present? }
    end

    # Issues of the projects that allow the repository, or that the
    # connection reaches
    def referenced_issues(ids)
      if @project_ids
        ids.empty? ? [] : Issue.where(id: ids, project_id: @project_ids).to_a
      else
        RedminePullRequests.allowed_issues(ids, @event.provider, @event.repository)
      end
    end

    # Mirrors Changeset#fix_issue: applies the matching rule of the
    # "Fixing keywords" repository setting
    def fix_issue(issue, keyword)
      issue.reload
      return false if issue.closed?

      rule = fix_rule(issue, keyword)
      return false unless rule

      issue.init_journal(RedminePullRequests.bot_user,
                         ll(Setting.default_language, :"text_status_changed_by_#{@pull_request.kind}", @pull_request.reference))
      issue.assign_attributes rule.slice(*Issue.attribute_names)
      return false unless issue.changes.any?

      issue.save.tap do |saved|
        Rails.logger.warn("Issue ##{issue.id} could not be saved by #{@pull_request.reference}: #{issue.errors.full_messages}") unless saved
      end
    end

    # The rule of the "Fixing keywords" repository setting for the keyword
    def fix_rule(issue, keyword)
      Setting.commit_update_keywords_array.detect do |r|
        r['keywords'].include?(keyword) &&
          (r['if_tracker_id'].blank? || r['if_tracker_id'] == issue.tracker_id.to_s)
      end
    end
  end
end
