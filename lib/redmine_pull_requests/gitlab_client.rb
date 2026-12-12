# frozen_string_literal: true

module RedminePullRequests
  class GitlabClient < Client
    # "locked" is a short state while a merge is in progress
    STATES = { 'opened' => 'open', 'merged' => 'merged', 'closed' => 'closed', 'locked' => 'open' }.freeze
    # Merge request hook actions that (re)link referenced issues ("update"
    # only when the title, description or draft status changed, see .webhook_event)
    LINK_ACTIONS = %w(open reopen update).freeze
    LINK_CHANGES = %w(title description draft work_in_progress).freeze
    # Events that change comments or pipelines of known merge requests
    DETAIL_EVENTS = ['Note Hook', 'Pipeline Hook'].freeze
    # A user approved: "approval" while more approvals are required, otherwise
    # "approved" (always without approval rules). GitLab sends one of them.
    APPROVAL_ACTIONS = %w(approval approved).freeze

    PIPELINE_STATES = { 'success' => 'success', 'failed' => 'failure', 'canceled' => 'neutral' }.freeze
    REVIEWER_STATES = { 'approved' => 'approved', 'requested_changes' => 'changes_requested',
                        'reviewed' => 'commented' }.freeze

    def self.provider
      'gitlab'
    end

    # "/acme/platform/web/-/merge_requests/7/diffs" => ["acme/platform/web", 7]
    def self.parse_path(path)
      if (m = path.match(%r{\A/((?:[\w.-]+/)+?[\w.-]+)(?:/-)?/merge_requests/(\d+)(?:/|\z)}))
        [m[1], m[2].to_i]
      end
    end

    # Maps a REST API merge request object to PullRequest attributes
    def self.attributes(data, web_url: nil)
      {
        url: data['web_url'],
        title: data['title'],
        state: STATES.fetch(data['state'], 'open'),
        draft: !!(data['draft'] || data['work_in_progress']),
        author_login: data.dig('author', 'username'),
        author_avatar_url: avatar_url(data.dig('author', 'avatar_url'), web_url),
        merged_by_login: (data['merge_user'] || data['merged_by'])&.dig('username'),
        head_ref: data['source_branch'],
        base_ref: data['target_branch'],
        changed_files: data['changes_count']&.to_i,
        opened_at: data['created_at'],
        merged_at: data['merged_at'],
        closed_at: data['closed_at'],
        head_sha: data['sha'],
        comments_count: data['user_notes_count'],
        synced_at: Time.now
      }.merge(pipeline_attributes(data['head_pipeline']))
    end

    # GitLab has one pipeline instead of individual checks
    def self.pipeline_attributes(pipeline)
      return { checks_state: nil, checks_url: nil } unless pipeline

      state = PIPELINE_STATES.fetch(pipeline['status'], pipeline['status'] == 'skipped' ? nil : 'pending')
      { checks_state: state, checks_url: pipeline['web_url'], checks_count: nil,
        checks_passed_count: nil, checks_failed_count: nil }
    end

    # Merge requests of the instance affected by a comment or pipeline event
    def self.affected_pull_requests(instance, event, payload)
      return PullRequest.none unless DETAIL_EVENTS.include?(event)

      repository = payload.dig('project', 'path_with_namespace')
      raise InvalidPayload, 'invalid project' unless RedminePullRequests.valid_repository?(provider, repository)

      scope = PullRequest.in_repository(instance, repository)
      affected = scope.where(number: [payload.dig('merge_request', 'iid')].grep(Integer))
      sha = payload.dig('object_attributes', 'sha') if event == 'Pipeline Hook'
      affected = affected.or(scope.where(head_sha: sha)) if sha.is_a?(String) && sha.size <= 64
      affected
    rescue TypeError
      raise InvalidPayload, 'invalid payload'
    end

    # "Merge Request Hook" payload => WebhookEvent. The payload has less details
    # than the API (no author name, no commit count), so only known attributes
    # are set and the rest is loaded from the API if a token is configured.
    def self.webhook_event(payload, instance)
      data = payload['object_attributes']
      return unless payload['object_kind'] == 'merge_request' && data.is_a?(Hash)

      repository = payload.dig('project', 'path_with_namespace')
      validate_reference!(repository, data['iid'])
      action = data['action']
      user = payload['user'].is_a?(Hash) ? payload['user'] : {}
      state = STATES.fetch(data['state'], 'open')
      attributes = {
        url: data['url'],
        title: data['title'],
        state: state,
        draft: !!(data['draft'] || data['work_in_progress']),
        head_ref: data['source_branch'],
        base_ref: data['target_branch'],
        opened_at: data['created_at'],
        synced_at: Time.now
      }
      attributes.merge!(author_login: user['username'], author_avatar_url: avatar_url(user['avatar_url'], instance.web_url)) if action == 'open'
      attributes[:merged_by_login] = user['username'] if action == 'merge'
      attributes[:merged_at] = data['merged_at'] || data['updated_at'] if state == 'merged'
      attributes[:closed_at] = data['closed_at'] || data['updated_at'] if state == 'closed'

      WebhookEvent.new(
        instance: instance,
        repository: repository,
        number: data['iid'],
        attributes: attributes,
        title: data['title'].to_s,
        body: data['description'].to_s,
        branch: data['source_branch'].to_s,
        link: LINK_ACTIONS.include?(action) && (action != 'update' || link_update?(payload)),
        merge: action == 'merge' && state == 'merged',
        refresh: true,
        activity: activity(payload, attributes),
        fork: fork?(data)
      )
    rescue TypeError
      raise InvalidPayload, 'invalid merge request'
    end

    # The source project is another one than the target project (a fork), nil
    # if the payload doesn't tell
    def self.fork?(data)
      source = data['source_project_id']
      target = data['target_project_id']
      source != target if source.is_a?(Integer) && target.is_a?(Integer)
    end

    # Opened / ready for review, approved, merged or closed. The keys stay the
    # same when GitLab sends the webhook again.
    def self.activity(payload, attributes)
      data = payload['object_attributes']
      action = data['action']
      # tells repeated activities apart (a second close after a reopen)
      updated_at = data['updated_at'].presence || data.dig('last_commit', 'id')
      if (%w(open reopen).include?(action) && !attributes[:draft]) || (action == 'update' && marked_ready?(payload))
        Activity.new(type: 'ready', key: "ready:#{updated_at}")
      elsif APPROVAL_ACTIONS.include?(action)
        user = payload.dig('user', 'username')
        Activity.new(type: 'approved', key: "approval:#{user}:#{updated_at}", user: user)
      elsif action == 'merge' && attributes[:state] == 'merged'
        Activity.new(type: 'merged', key: 'merged',
                     sha: data['merge_commit_sha'].presence || data.dig('last_commit', 'id'))
      elsif action == 'close'
        Activity.new(type: 'closed', key: "closed:#{updated_at}")
      end
    end

    # The draft status was removed
    def self.marked_ready?(payload)
      changes = payload['changes']
      return false unless changes.is_a?(Hash)

      change = changes['draft'] || changes['work_in_progress']
      change.is_a?(Hash) && change['previous'] == true && change['current'] == false
    end

    # GitLab sends "update" for any change (labels, assignees, pushes, ...),
    # only edits of the title, description or draft status link issues
    def self.link_update?(payload)
      changes = payload['changes']
      data = payload['object_attributes']
      changes.is_a?(Hash) && data['oldrev'].blank? && (LINK_CHANGES & changes.keys).any?
    end

    # Self-hosted instances return avatar paths relative to their web URL
    def self.avatar_url(url, web_url)
      return if url.blank?

      url.start_with?('/') && web_url.present? ? web_url.to_s.chomp('/') + url : url
    end

    # Loads the merge request with commits, reviewers and discussions. Parts
    # that fail to load are left out, so their previous values are kept.
    def fetch(repository, number)
      path = "/projects/#{ERB::Util.url_encode(repository)}/merge_requests/#{number.to_i}"
      data, = get(path)
      attributes = self.class.attributes(data, web_url: @web_url)
      attributes[:repository] = canonical_repository(repository, data.dig('references', 'full').to_s.sub(/!\d+\z/, ''))
      attributes.merge!(optional { { commits_count: commits_count(path) } })
      attributes.merge!(optional { reviews(path, data) })
      attributes.merge!(optional { { unresolved_threads_count: unresolved_threads(path) } })
      attributes
    end

    # The project with this path, [{repository:, default_branch:}]; else
    # the projects of the group with this path and its subgroups, as far as
    # the token may push to them (Developer), without archived ones and
    # projects shared with the group, sorted by path, at most +limit+
    def repositories(path, limit:)
      if path.include?('/')
        begin
          project = project(path)
          return project[:archived] ? [] : [project]
        rescue Error => e
          raise unless e.status == 404
        end
      end

      query = { include_subgroups: true, archived: false, with_shared: false, min_access_level: 30,
                simple: true, order_by: 'path', sort: 'asc' }.to_query
      list = get_list("/groups/#{ERB::Util.url_encode(path)}/projects?#{query}", pages: (limit / 100.0).ceil)
      list.first(limit).map { |data| repository_entry(data) }
    end

    # {repository:, default_branch:, archived:} of a project
    def project(repository)
      data, = get("/projects/#{ERB::Util.url_encode(repository)}")
      repository_entry(data).merge(archived: !!data['archived'])
    end

    # Names of the project's branches, at most +limit+
    def branches(repository, limit:)
      list = get_list("/projects/#{ERB::Util.url_encode(repository)}/repository/branches", pages: (limit / 100.0).ceil)
      list.filter_map { |branch| branch['name'] if branch.is_a?(Hash) && branch['name'].is_a?(String) }.first(limit)
    end

    # Creates the branch +name+ from the branch +base+
    def create_branch(repository, name, base)
      create("/projects/#{ERB::Util.url_encode(repository)}/repository/branches", branch: name, ref: base)
    end

    # GitLab marks a merge request as draft with a "Draft: " prefix on its title
    def self.draft_title(title)
      text = title.to_s
      text.match?(/\ADraft:\s*/i) ? text : "Draft: #{text}"
    end

    # Creates a draft merge request (the API has no draft attribute, the
    # "Draft:" prefix of the title makes it one), returns the PullRequest
    # attributes with repository and number
    def create_merge_request(repository, source:, target:, title:, description:)
      data = create("/projects/#{ERB::Util.url_encode(repository)}/merge_requests",
                    source_branch: source, target_branch: target,
                    title: self.class.draft_title(title), description: description)
      raise Error, 'invalid response' unless data.is_a?(Hash) && data['iid'].is_a?(Integer)

      self.class.attributes(data, web_url: @web_url).merge(
        repository: canonical_repository(repository, data.dig('references', 'full').to_s.sub(/!\d+\z/, '')),
        number: data['iid'], commits_count: 0
      )
    end

    private

    def repository_entry(data)
      raise Error, 'invalid response' unless data.is_a?(Hash) && data['path_with_namespace'].is_a?(String)

      { repository: data['path_with_namespace'], default_branch: data['default_branch'] }
    end

    def commits_count(path)
      commits, response = get("#{path}/commits?per_page=100")
      response['X-Total'].presence&.to_i || commits.size
    end

    def reviews(path, data)
      reviewers = {}
      Array(data['reviewers']).each do |user|
        reviewers[user['username']] = reviewer(user, 'pending')
      end
      # Reviewer states (GitLab 16+), not available on older versions
      begin
        states, = get("#{path}/reviewers")
        states.each do |entry|
          reviewers[entry.dig('user', 'username')] = reviewer(entry['user'], REVIEWER_STATES.fetch(entry['state'], 'pending'))
        end
      rescue Error
        nil
      end
      approvals, = get("#{path}/approvals")
      Array(approvals['approved_by']).each do |entry|
        reviewers[entry.dig('user', 'username')] = reviewer(entry['user'], 'approved')
      end

      list = ReviewSummary.reviewers(reviewers.values)
      { reviewers: list, review_decision: ReviewSummary.decision(list, approvals_missing: approvals['approvals_left']) }
    end

    def reviewer(user, state)
      { 'login' => user['username'], 'avatar_url' => self.class.avatar_url(user['avatar_url'], @web_url), 'state' => state }
    end

    def unresolved_threads(path)
      get_list("#{path}/discussions").count do |discussion|
        notes = Array(discussion['notes'])
        notes.any? { |note| note['resolvable'] } && notes.none? { |note| note['resolved'] }
      end
    end

    def authorize(request)
      request['PRIVATE-TOKEN'] = @token
    end
  end
end
