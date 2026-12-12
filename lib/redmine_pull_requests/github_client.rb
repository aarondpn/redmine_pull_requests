# frozen_string_literal: true

module RedminePullRequests
  class GithubClient < Client
    # Actions that (re)link referenced issues. Other actions only update the
    # state, so links removed manually do not come back on every push.
    LINK_ACTIONS = %w(opened edited reopened ready_for_review).freeze
    ACTIONS = LINK_ACTIONS + %w(closed synchronize converted_to_draft review_requested review_request_removed)
    # Events that change reviews, comments or checks of known pull requests
    DETAIL_EVENTS = %w(pull_request_review pull_request_review_comment pull_request_review_thread
                       issue_comment check_run check_suite status).freeze

    CHECK_FAILURES = %w(failure timed_out cancelled action_required startup_failure stale error).freeze

    REVIEW_STATES = { 'APPROVED' => 'approved', 'CHANGES_REQUESTED' => 'changes_requested',
                      'COMMENTED' => 'commented', 'DISMISSED' => 'dismissed' }.freeze

    UNRESOLVED_THREADS_QUERY = <<~GRAPHQL
      query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $cursor) {
              nodes { isResolved }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }
    GRAPHQL

    def self.provider
      'github'
    end

    # "/acme/web/pull/42/files" => ["acme/web", 42]
    def self.parse_path(path)
      if (m = path.match(%r{\A/([\w.-]+/[\w.-]+)/pulls?/(\d+)(?:/|\z)}))
        [m[1], m[2].to_i]
      end
    end

    # Maps a REST API / webhook pull request object to PullRequest attributes
    def self.attributes(data)
      merged = data['merged'] || data['merged_at'].present?
      {
        url: data['html_url'],
        title: data['title'],
        state: merged ? 'merged' : data['state'],
        draft: !!data['draft'],
        author_login: data.dig('user', 'login'),
        author_avatar_url: data.dig('user', 'avatar_url'),
        merged_by_login: data.dig('merged_by', 'login'),
        head_ref: data.dig('head', 'ref'),
        base_ref: data.dig('base', 'ref'),
        additions: data['additions'],
        deletions: data['deletions'],
        changed_files: data['changed_files'],
        commits_count: data['commits'],
        opened_at: data['created_at'],
        merged_at: data['merged_at'],
        closed_at: data['closed_at'],
        head_sha: data.dig('head', 'sha'),
        synced_at: Time.now
      }.tap do |attributes|
        # only part of the full pull request object, not of list responses
        attributes[:comments_count] = data['comments'].to_i + data['review_comments'].to_i if data.key?('comments')
      end
    end

    # Webhook "pull_request" event payload of the instance => WebhookEvent
    def self.webhook_event(payload, instance)
      data = payload['pull_request']
      return unless data.is_a?(Hash) && ACTIONS.include?(payload['action'])

      repository = payload.dig('repository', 'full_name') || data.dig('base', 'repo', 'full_name')
      validate_reference!(repository, data['number'])
      attrs = attributes(data)
      WebhookEvent.new(
        instance: instance,
        repository: repository,
        number: data['number'],
        attributes: attrs,
        title: data['title'].to_s,
        body: data['body'].to_s,
        branch: data.dig('head', 'ref').to_s,
        link: LINK_ACTIONS.include?(payload['action']),
        merge: payload['action'] == 'closed' && attrs[:state] == 'merged',
        refresh: true,
        activity: activity(payload['action'], data, attrs),
        fork: fork?(data, repository)
      )
    rescue TypeError
      raise InvalidPayload, 'invalid pull_request'
    end

    # The head repository is another one. GitHub sends null for a fork that
    # was deleted; nil if the payload has no head repository at all.
    def self.fork?(data, repository)
      head = data['head']
      return unless head.is_a?(Hash) && head.key?('repo')

      !(head['repo'].is_a?(Hash) && head['repo']['full_name'].to_s.casecmp?(repository))
    end

    # Opened / ready for review, merged or closed. The keys stay the same when
    # GitHub redelivers the webhook.
    def self.activity(action, data, attrs)
      if action == 'ready_for_review' || (%w(opened reopened).include?(action) && !attrs[:draft])
        Activity.new(type: 'ready', key: "ready:#{data['updated_at'] || "#{action}:#{attrs[:head_sha]}"}")
      elsif action == 'closed' && attrs[:state] == 'merged'
        Activity.new(type: 'merged', key: 'merged', sha: data['merge_commit_sha'].presence || attrs[:head_sha])
      elsif action == 'closed'
        Activity.new(type: 'closed', key: "closed:#{data['closed_at']}")
      end
    end

    # "pull_request_review" event payload => [repository, number, Activity] for
    # approvals and change requests, nil for other reviews
    def self.review_activity(payload)
      review = payload['review']
      return unless payload['action'] == 'submitted' && review.is_a?(Hash) && review['id']

      type = REVIEW_STATES[review['state'].to_s.upcase]
      return unless %w(approved changes_requested).include?(type)

      [payload.dig('repository', 'full_name'), payload.dig('pull_request', 'number'),
       Activity.new(type: type, key: "review:#{review['id']}", user: review.dig('user', 'login'),
                    body: type == 'changes_requested' ? review['body'] : nil)]
    rescue TypeError
      nil
    end

    # Pull requests of the instance affected by a review, comment or checks event
    def self.affected_pull_requests(instance, event, payload)
      return PullRequest.none unless DETAIL_EVENTS.include?(event)

      repository = payload.dig('repository', 'full_name')
      raise InvalidPayload, 'invalid repository' unless RedminePullRequests.valid_repository?(provider, repository)

      scope = PullRequest.in_repository(instance, repository)
      numbers = [payload.dig('pull_request', 'number')]
      numbers << payload.dig('issue', 'number') if payload.dig('issue', 'pull_request')
      %w(check_run check_suite).each do |key|
        numbers.concat(Array(payload.dig(key, 'pull_requests')).map { |pr| pr['number'] if pr.is_a?(Hash) })
      end
      shas = [payload['sha'], payload.dig('check_run', 'head_sha'), payload.dig('check_suite', 'head_sha')]

      affected = scope.where(number: numbers.grep(Integer))
      shas = shas.grep(String).select { |sha| sha.size <= 64 }
      affected = affected.or(scope.where(head_sha: shas)) if shas.any?
      affected
    rescue TypeError
      raise InvalidPayload, 'invalid payload'
    end

    # Loads the pull request with its reviews, checks and review threads. Parts
    # that fail to load are left out, so their previous values are kept.
    def fetch(repository, number)
      path = "/repos/#{repository}/pulls/#{number.to_i}"
      data, = get(path)
      attributes = self.class.attributes(data)
      attributes[:repository] = canonical_repository(repository, data.dig('base', 'repo', 'full_name'))
      attributes.merge!(optional { reviews(path, data) })
      attributes.merge!(optional { checks(repository, data) })
      attributes.merge!(optional { { unresolved_threads_count: unresolved_threads(repository, number) } }) if @token
      attributes
    end

    # The repository owner/repo, or the repositories of the owner: of the
    # organization, or of the user if the owner is none (private ones if the
    # token belongs to the user). Without archived repositories and those the
    # token may not push to, sorted by name, at most +limit+.
    # [{repository:, default_branch:}]
    def repositories(path, limit:)
      if path.include?('/')
        repository = repository(path)
        return repository[:archived] ? [] : [repository.except(:archived)]
      end

      pages = (limit / 100.0).ceil
      list =
        begin
          get_list("/orgs/#{ERB::Util.url_encode(path)}/repos?type=all&sort=full_name", pages: pages)
        rescue Error => e
          raise unless e.status == 404

          user_repositories(path, pages)
        end
      list = list.select do |data|
        data.is_a?(Hash) && !data['archived'] && data.dig('permissions', 'push') != false &&
          data['full_name'].to_s.downcase.start_with?("#{path.downcase}/")
      end
      list.first(limit).map { |data| { repository: data['full_name'], default_branch: data['default_branch'] } }
    end

    # {repository:, default_branch:, archived:}
    def repository(repository)
      data, = get("/repos/#{repository}")
      raise Error, 'invalid response' unless data.is_a?(Hash) && data['full_name'].is_a?(String)

      { repository: data['full_name'], default_branch: data['default_branch'], archived: !!data['archived'] }
    end

    # Names of the repository's branches, at most +limit+
    def branches(repository, limit:)
      get_list("/repos/#{repository}/branches", pages: (limit / 100.0).ceil).
        filter_map { |branch| branch['name'] if branch.is_a?(Hash) && branch['name'].is_a?(String) }.first(limit)
    end

    # Creates the branch +name+ at the head of the branch +base+. A pull
    # request needs commits between its branches, so none is created.
    def create_branch(repository, name, base)
      data, = get("/repos/#{repository}/git/ref/heads/#{escape_ref(base)}")
      sha = data.is_a?(Hash) ? data.dig('object', 'sha') : nil
      raise Error.new("no commit for #{base}", status: 404) unless sha.is_a?(String)

      create("/repos/#{repository}/git/refs", ref: "refs/heads/#{name}", sha: sha)
    end

    private

    # Repositories of a user (not an organization): with private ones if the
    # token belongs to the user
    def user_repositories(owner, pages)
      login =
        begin
          data, = get('/user') if @token
          data['login'] if data.is_a?(Hash)
        rescue Error
          nil
        end
      if login.is_a?(String) && login.casecmp?(owner)
        get_list('/user/repos?affiliation=owner&sort=full_name', pages: pages)
      else
        get_list("/users/#{ERB::Util.url_encode(owner)}/repos?type=owner&sort=full_name", pages: pages)
      end
    end

    # Branch names may contain slashes, they stay path separators
    def escape_ref(ref)
      ref.to_s.split('/').map { |segment| ERB::Util.url_encode(segment) }.join('/')
    end

    def reviews(path, data)
      latest = {}
      # oldest first, so later reviews replace earlier ones
      get_list("#{path}/reviews").each do |review|
        login = review.dig('user', 'login')
        state = REVIEW_STATES[review['state']]
        next unless login && state
        # a comment does not replace an earlier approval or change request
        next if state == 'commented' && latest[login] && latest[login]['state'] != 'commented'

        # a dismissed review withdraws the reviewer's earlier opinion
        state = 'commented' if state == 'dismissed'
        latest[login] = { 'login' => login, 'avatar_url' => review.dig('user', 'avatar_url'), 'state' => state }
      end
      # re-requested reviewers are pending again
      Array(data['requested_reviewers']).each do |user|
        latest[user['login']] = { 'login' => user['login'], 'avatar_url' => user['avatar_url'], 'state' => 'pending' }
      end
      Array(data['requested_teams']).each do |team|
        latest[team['slug']] = { 'login' => team['name'] || team['slug'], 'avatar_url' => nil, 'state' => 'pending' }
      end
      list = ReviewSummary.reviewers(latest.values)
      { reviewers: list, review_decision: ReviewSummary.decision(list) }
    end

    def checks(repository, data)
      sha = data.dig('head', 'sha')
      return {} if sha.blank?

      # Fine-grained tokens can't read check runs, commit statuses still count then
      runs = optional_list { get_list("/repos/#{repository}/commits/#{sha}/check-runs", key: 'check_runs') }
      statuses = optional_list { get_list("/repos/#{repository}/commits/#{sha}/status", key: 'statuses') }
      raise Error, 'neither check runs nor commit statuses could be loaded' if runs.nil? && statuses.nil?

      results = Array(runs).map do |run|
        if run['status'] != 'completed' then :pending
        elsif CHECK_FAILURES.include?(run['conclusion']) then :failure
        else :success
        end
      end
      results += Array(statuses).map do |status|
        { 'success' => :success, 'pending' => :pending }.fetch(status['state'], :failure)
      end
      ReviewSummary.checks(results, url: "#{data['html_url']}/checks")
    end

    # Review threads are only available through the GraphQL API (needs a token).
    # GraphQL errors come with status 200, they keep the previous count.
    def unresolved_threads(repository, number)
      owner, name = repository.split('/', 2)
      variables = { owner: owner, name: name, number: number.to_i, cursor: nil }
      count = 0
      MAX_PAGES.times do
        data = post(graphql_url, query: UNRESOLVED_THREADS_QUERY, variables: variables)
        raise Error, 'invalid GraphQL response' unless data.is_a?(Hash)

        threads = data.dig('data', 'repository', 'pullRequest', 'reviewThreads')
        if data['errors'].present? || !threads.is_a?(Hash) || !threads['nodes'].is_a?(Array)
          raise Error, Array(data['errors']).filter_map { |e| e['message'] if e.is_a?(Hash) }.first || 'no review threads'
        end

        count += threads['nodes'].count { |thread| !thread['isResolved'] }
        break unless threads.dig('pageInfo', 'hasNextPage')

        variables[:cursor] = threads.dig('pageInfo', 'endCursor')
      end
      count
    end

    # https://api.github.com/graphql, https://github.example.com/api/graphql
    def graphql_url
      @api_url.end_with?('/api/v3') ? @api_url.delete_suffix('/v3') + '/graphql' : "#{@api_url}/graphql"
    end

    def authorize(request)
      request['Authorization'] = "Bearer #{@token}"
      request['Accept'] = 'application/vnd.github+json'
      request['X-GitHub-Api-Version'] = '2022-11-28'
    end
  end
end
