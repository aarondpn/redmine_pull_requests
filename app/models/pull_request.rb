# frozen_string_literal: true

# A GitHub pull request or GitLab merge request
# Redmine 5 has no ApplicationRecord
class PullRequest < (defined?(ApplicationRecord) ? ApplicationRecord : ActiveRecord::Base)
  STATUSES = %w(open draft merged closed).freeze
  REVIEWER_STATES = %w(changes_requested approved commented pending).freeze

  # [{"login" => "octocat", "avatar_url" => "...", "state" => "approved"}, ...]
  if ActiveRecord.version >= Gem::Version.new('7.1')
    serialize :reviewers, coder: JSON
  else # Redmine 5 (Rails 6.1)
    serialize :reviewers, JSON
  end

  belongs_to :instance, class_name: 'PullRequestInstance', inverse_of: :pull_requests, optional: true
  has_many :issue_pull_requests, dependent: :delete_all
  has_many :issues, through: :issue_pull_requests
  has_many :activities, class_name: 'PullRequestActivity', dependent: :delete_all

  validates :provider, inclusion: { in: RedminePullRequests::PROVIDERS }
  validates :instance, presence: true
  validates :repository, :number, :url, presence: true
  validates :state, inclusion: { in: %w(open closed merged) }
  validates :url, format: { with: %r{\Ahttps?://}i }
  validate :validate_repository, :validate_unique_reference

  # The provider is the one of the instance, kept here for the allowed
  # repositories of the projects, which are per provider
  before_validation { self.provider = instance.provider if instance }

  # The URL is always the one of the instance, repository and number, never
  # one of a payload
  before_validation { self.url = canonical_url if instance && repository.present? && number.present? }

  # A merged pull request stays merged, even if a delayed webhook delivery
  # or a lagging API response says otherwise, as long as the merge is trusted
  # (see #keep_merge?)
  before_save :keep_merge, if: :keep_merge?

  # Columns that aren't details of the pull request on GitHub or GitLab
  RECORD_COLUMNS = %w(id instance_id provider repository number url created_at updated_at merge_fixes_applied_at
                      verified payload_connection_id).freeze

  # Open PRs first, then most recently opened
  scope :sorted, lambda {
    order(Arel.sql("CASE state WHEN 'open' THEN 0 WHEN 'merged' THEN 1 ELSE 2 END"), opened_at: :desc, id: :desc)
  }

  # Repository names are case-insensitive on GitHub and GitLab
  scope :in_repository, lambda { |instance, repository|
    where(instance_id: instance.id).where('LOWER(repository) = ?', repository.to_s.downcase)
  }

  def self.find_or_initialize_by_reference(instance, repository, number)
    find_by(instance_id: instance.id, repository: repository, number: number) ||
      in_repository(instance, repository).find_by(number: number) ||
      new(instance: instance, provider: instance.provider, repository: repository, number: number)
  end

  # The API client that reads the pull request: with the access token of a
  # connection of +project+ (manual links, Refresh) or of the project webhook
  # of +connection+ that covers the repository (see
  # PullRequestConnection.token_for), otherwise with the instance's token.
  # For a project webhook whose project has no such token, a pull request
  # that other projects linked as well is reloaded with the token of a
  # connection that reaches their issues (PullRequestConnection.linked_to):
  # the delivery isn't stored then (see RedminePullRequests::WebhookProcessor),
  # so the project still sees the pull request change.
  def client(project: nil, connection: nil)
    if project || connection
      source = PullRequestConnection.token_for(instance, repository, project: project, preferred: connection)
    end
    source ||= PullRequestConnection.linked_to(self).first if connection && persisted?
    (source || instance).client
  end

  # Loads the details from the API of its instance without saving them, see
  # #client for the token
  def fetch_details(project: nil, connection: nil)
    assign_verified_details(client(project: project, connection: connection).fetch(repository, number))
  end

  # Invariant: details that only arrived with the payload of a project's
  # webhook (PullRequestConnection) never count for anyone outside that
  # connection's reach. Such a pull request is not verified and remembers the
  # connection (payload_connection_id); the payload of a project's webhook is
  # only stored in pull requests that aren't linked to issues outside its
  # reach (see RedminePullRequests::WebhookProcessor). The first verified
  # source, the API or the webhook of the instance, replaces all its details,
  # the state as well (#keep_merge? doesn't keep an unverified merge), and so
  # does the payload of another connection.
  #
  # Assigns details loaded from the API or sent by the webhook of the
  # instance. Details of a pull request that isn't verified are replaced
  # completely, also those the source doesn't send (e.g. the author of a
  # GitLab "update" event).
  def assign_verified_details(attributes)
    reset_details unless verified?
    assign_attributes(attributes.except(:url, 'url'))
    self.verified = true
    self.payload_connection_id = nil
    self.url = canonical_url if instance
  end

  # Assigns details of the payload of +connection+'s webhook. They replace
  # those another connection's payload left, they add to verified ones.
  def assign_payload_details(attributes, connection)
    reset_details unless verified? || payload_connection_id == connection.id
    assign_attributes(attributes.except(:url, 'url'))
    self.verified = false
    self.payload_connection_id = connection.id
    self.url = canonical_url if instance
  end

  # The stored merge is kept if it is verified, or if it was sent by the
  # connection whose payload is assigned now (a delayed delivery of the same
  # webhook), not if another source says otherwise
  def keep_merge?
    return false unless persisted? && will_save_change_to_state? && state_in_database == 'merged'

    verified_in_database ||
      (!verified? && payload_connection_id_in_database.present? && payload_connection_id_in_database == payload_connection_id)
  end

  def keep_merge
    self.state = 'merged'
    %w(merged_at merged_by_login closed_at).each do |attribute|
      self[attribute] = attribute_in_database(attribute) if self[attribute].blank?
    end
  end

  # https://github.com/acme/web/pull/42, https://gitlab.com/acme/web/-/merge_requests/7
  def canonical_url
    base = "#{instance.web_url.to_s.chomp('/')}/#{repository}"
    instance.gitlab? ? "#{base}/-/merge_requests/#{number}" : "#{base}/pull/#{number}"
  end

  # Reloads the details from the GitHub or GitLab API
  def refresh!
    fetch_details
    save!
  end

  def status
    state == 'open' && draft? ? 'draft' : state
  end

  def merged?
    state == 'merged'
  end

  def open?
    state == 'open'
  end

  def gitlab?
    provider == 'gitlab'
  end

  # "pull_request" or "merge_request"
  def kind
    gitlab? ? 'merge_request' : 'pull_request'
  end

  def provider_name
    gitlab? ? 'GitLab' : 'GitHub'
  end

  # "#42" on GitHub, "!42" on GitLab
  def display_number
    "#{gitlab? ? '!' : '#'}#{number}"
  end

  def reference
    "#{repository}#{display_number}"
  end

  def repository_url
    url.sub(%r{(?:/-)?/(?:pulls?|merge_requests)/\d+.*\z}, '')
  end

  def diff_stats?
    additions.present? && deletions.present?
  end

  def reviewers
    Array(super)
  end

  def checks_pending_count
    return unless checks_count

    checks_count - checks_passed_count.to_i - checks_failed_count.to_i
  end

  def review_details?
    reviewers.any? || review_decision.present? || checks_state.present? ||
      comments_count.to_i.positive? || unresolved_threads_count.to_i.positive?
  end

  # Links the pull request to +issue+, returns the link or nil if it already
  # existed (also if another request linked it at the same time).
  # +mention+ tells that the pull request only mentions the issue and doesn't
  # change its status (see IssueUpdater). A link made by a webhook follows the
  # text of the pull request (see #sync_mentions), a manual link is never a
  # mention.
  # A branch created from the issue for the pull request (PullRequestBranch)
  # is removed from the issue once the pull request is linked.
  def link_issue(issue, user: nil, source: 'manual', mention: false)
    if (link = issue_pull_requests.find_by(issue_id: issue.id))
      # linked by hand after a webhook linked the issue: the link doesn't follow the text any more
      link.update_columns(source: 'manual', user_id: user&.id, mention: false) if source == 'manual' && link.source == 'webhook'
      PullRequestBranch.resolve(self, issue)
      return
    end

    link = IssuePullRequest.transaction(requires_new: true) do
      issue_pull_requests.create!(issue: issue, user: user, source: source, mention: mention)
    end
    PullRequestBranch.resolve(self, issue)
    link
  rescue ActiveRecord::RecordNotUnique
    PullRequestBranch.resolve(self, issue)
    nil
  end

  # Saves the verified pull request and returns it. If a webhook created the
  # same pull request in the meantime, the details are saved to that record
  # instead, which is returned.
  def save_or_merge!
    raise ArgumentError, 'only verified pull requests can be merged' unless verified?

    save!
    self
  rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid => e
    raise unless new_record? && PullRequest.duplicate_error?(e)

    existing = PullRequest.find_or_initialize_by_reference(instance, repository, number)
    details = attributes.except('id', 'created_at', 'updated_at', 'verified', 'payload_connection_id').compact
    existing.assign_verified_details(details)
    existing.save!
    existing
  end

  # Links made by webhooks follow the text of the pull request: an issue it
  # references with a keyword or in its branch name (+issue_ids+) is no
  # mention, any other one is, also when the reference was removed. Only the
  # links of the issues +within+ if given (the event of a project's webhook).
  def sync_mentions(issue_ids, within: nil)
    links = issue_pull_requests.where(source: 'webhook')
    links = links.where(issue_id: within) if within
    links.where(mention: true, issue_id: issue_ids).update_all(mention: false)
    links.where(mention: false).where.not(issue_id: issue_ids).update_all(mention: true)
  end

  # True if saving failed because another request created the same pull
  # request in the meantime
  def self.duplicate_error?(error)
    error.is_a?(ActiveRecord::RecordNotUnique) ||
      (error.is_a?(ActiveRecord::RecordInvalid) && error.record.is_a?(PullRequest) && error.record.errors.added?(:number, :taken))
  end

  private

  # Back to the defaults of the columns, before the first verified details
  def reset_details
    (self.class.column_names - RECORD_COLUMNS).each do |name|
      self[name] = self.class.column_defaults[name]
    end
  end

  def validate_repository
    return if repository.blank? || !RedminePullRequests::PROVIDERS.include?(provider)

    errors.add(:repository, :invalid) unless RedminePullRequests.valid_repository?(provider, repository)
  end

  def validate_unique_reference
    return if repository.blank? || number.blank?
    return if instance.nil?
    return unless new_record? || will_save_change_to_repository? || will_save_change_to_number? || will_save_change_to_instance_id?

    duplicate = PullRequest.in_repository(instance, repository).where(number: number)
    duplicate = duplicate.where.not(id: id) if persisted?
    errors.add(:number, :taken) if duplicate.exists?
  end
end
