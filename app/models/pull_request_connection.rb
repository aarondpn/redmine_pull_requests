# frozen_string_literal: true

# A project's connection to an owner, group or repository (its path) on a
# GitHub or GitLab instance (PullRequestInstance), set up by the managers of
# the project in Project settings » Pull requests. The administrators only
# define the instances.
#
# The connection has a webhook of its own (by its url_key, see
# PullRequestWebhooksController), verified with its own secret. It accepts
# events of the repositories below its path (#covers?) and only reaches the
# issues of its project and, with include_subprojects, of its subprojects at
# any depth (#project_ids). It doesn't need the allowed repositories of the
# projects: the connection is the trust.
#
# Its access token reads the pull requests of these repositories for the
# project and its subprojects (see .token_for), instead of the instance's.
#
# Access token and webhook secret are encrypted like those of the instances.
# Redmine 5 has no ApplicationRecord
class PullRequestConnection < (defined?(ApplicationRecord) ? ApplicationRecord : ActiveRecord::Base)
  include Redmine::Ciphering
  include Redmine::I18n

  belongs_to :project
  belongs_to :instance, class_name: 'PullRequestInstance', inverse_of: :connections
  has_many :branches, class_name: 'PullRequestBranch', foreign_key: :connection_id, dependent: :nullify
  has_many :payload_pull_requests, class_name: 'PullRequest', foreign_key: :payload_connection_id, dependent: :nullify

  validates :project, :instance, presence: true
  validates :path, presence: true, length: { maximum: 255 }
  validates :url_key, presence: true, uniqueness: true
  validate :validate_path, :validate_unique_path
  # The path is one of the instance's provider, the webhook is set up there
  validate { errors.add(:instance, :invalid) if persisted? && will_save_change_to_instance_id? }

  before_validation(on: :create) { self.url_key ||= PullRequestInstance.generate_url_key }

  # By instance (GitHub first) and path
  scope :sorted, lambda {
    joins(:instance).includes(:instance).
      order('pull_request_instances.provider', 'pull_request_instances.name', 'pull_request_connections.path',
            'pull_request_connections.id')
  }

  # Surrounding whitespace and slashes are left out: " /acme/web/ " => "acme/web"
  def path=(value)
    super(value&.to_s&.strip&.gsub(%r{\A/+|/+\z}, ''))
  end

  # Stored access token (decrypted)
  def token
    read_ciphered_attribute(:token)
  end

  def token=(value)
    write_ciphered_attribute(:token, value.presence)
  end

  # Stored webhook secret (decrypted)
  def webhook_secret
    read_ciphered_attribute(:webhook_secret)
  end

  def webhook_secret=(value)
    write_ciphered_attribute(:webhook_secret, value.presence)
  end

  # Sets a random webhook secret and returns it, it is only shown once
  def generate_webhook_secret
    self.webhook_secret = SecureRandom.hex(20)
  end

  def provider
    instance&.provider
  end

  def to_s
    "#{instance&.name}: #{path}"
  end

  # The repository is the path itself or below it, by whole segments and
  # case-insensitive: "acme" covers acme/web and (GitLab) acme/platform/web,
  # but not acme-other/web; "acme/web" covers only acme/web.
  def covers?(repository)
    base = path.to_s.downcase
    name = repository.to_s.downcase
    base.present? && (name == base || name.start_with?("#{base}/"))
  end

  # Ids of the projects whose issues the webhook reaches: the project, and
  # with include_subprojects its subprojects at any depth, as far as they
  # are active and have the module enabled. None if the project itself
  # isn't active or doesn't have the module enabled.
  def project_ids
    return [] unless project

    scope = include_subprojects? ? project.self_and_descendants : Project.where(id: project_id)
    ids = RedminePullRequests.enabled_projects(scope).pluck(:id)
    ids.include?(project_id) ? ids : []
  end

  def reaches?(other)
    project_ids.include?(other.id)
  end

  # The issues with these ids the webhook reaches
  def issues(ids)
    ids = Array(ids)
    return [] if ids.empty?

    Issue.where(id: ids, project_id: project_ids).to_a
  end

  # Of +pull_requests+ (a relation), those linked to issues the webhook reaches
  def linked_pull_requests(pull_requests)
    issue_ids = Issue.where(project_id: project_ids).select(:id)
    pull_requests.where(id: IssuePullRequest.where(issue_id: issue_ids).select(:pull_request_id))
  end

  # API client of the instance with the connection's access token
  def client
    instance.client_class.new(api_url: instance.api_url, token: token, web_url: instance.web_url)
  end

  # Order among the connections of one project for .token_for: the most
  # specific path first (acme/platform before acme), then the oldest
  def priority
    [-path.to_s.count('/'), id.to_i]
  end

  # The connections of parent projects (at any depth) that reach +project+
  # (include_subprojects), those of the nearest parent first
  def self.inherited_by(project)
    return [] unless RedminePullRequests.enabled_projects(Project.where(id: project.id)).exists?

    ancestors = project.ancestors.to_a.sort_by { |ancestor| -ancestor.lft }
    return [] if ancestors.empty?

    enabled_ids = RedminePullRequests.enabled_projects(Project.where(id: ancestors.map(&:id))).pluck(:id)
    return [] if enabled_ids.empty?

    rank = ancestors.each_with_index.to_h { |ancestor, index| [ancestor.id, index] }
    where(project_id: enabled_ids, include_subprojects: true).includes(:instance, :project).to_a.
      sort_by { |connection| [rank[connection.project_id], *connection.priority] }
  end

  # The connection whose access token reads +repository+ of +instance+ for
  # +project+ (manual links, Refresh) or for the project webhook of
  # +preferred+, nil if there is none and the instance's token is used:
  #
  # 1. +preferred+, the connection whose webhook the event came from
  # 2. the connections of the project (of +preferred+), the most specific
  #    path first, then the oldest
  # 3. the connections of its parent projects that include subprojects, the
  #    nearest parent first, then like 2.
  #
  # Only connections that cover the repository and have a token count.
  # Connections of other projects are never used.
  def self.token_for(instance, repository, project: nil, preferred: nil)
    candidates = preferred ? [preferred] : []
    project ||= preferred&.project
    if project
      candidates.concat(where(project_id: project.id).to_a.sort_by(&:priority))
      candidates.concat(inherited_by(project))
    end
    candidates.detect do |connection|
      connection.instance_id == instance.id && connection.covers?(repository) && connection.token.present?
    end
  end

  # The connections with an access token that cover the repository of
  # +pull_request+ and reach an issue it is linked to, by the order of
  # #priority. Their projects see the pull request anyway, see
  # PullRequest#client.
  def self.linked_to(pull_request)
    project_ids = Issue.where(id: pull_request.issue_pull_requests.select(:issue_id)).distinct.pluck(:project_id)
    return [] if project_ids.empty?

    enabled_projects = RedminePullRequests.enabled_projects(Project.where(id: project_ids)).to_a
    return [] if enabled_projects.empty?

    enabled_ids = enabled_projects.map(&:id)
    ancestor_scope = enabled_projects.map { |p| Project.where('lft < ? AND rgt > ?', p.lft, p.rgt) }.reduce(:or)
    candidate_ids = (enabled_ids + RedminePullRequests.enabled_projects(ancestor_scope).pluck(:id)).uniq

    where(instance_id: pull_request.instance_id, project_id: candidate_ids).includes(:instance, :project).to_a.
      select { |connection| connection.token.present? && connection.covers?(pull_request.repository) }.
      select do |connection|
        enabled_ids.include?(connection.project_id) ||
          (connection.include_subprojects? &&
           enabled_projects.any? { |p| connection.project.lft < p.lft && connection.project.rgt > p.rgt })
      end.sort_by(&:priority)
  end

  # The connections whose access token creates branches and merge requests
  # for issues of +project+ (see RedminePullRequests::BranchCreator): its own
  # and those of its parent projects that include subprojects, in the order
  # of .token_for. Only connections with a token count, never the token of
  # the instance.
  def self.creating_for(project)
    own = where(project_id: project.id).includes(:instance).to_a.sort_by(&:priority)
    (own + inherited_by(project)).select { |connection| connection.instance && connection.token.present? }
  end

  # The connection that creates a branch in +repository+ for an issue of
  # +project+, the first of .creating_for that covers it (on +instance+ if
  # given), nil if there is none
  def self.creating(project, repository, instance: nil)
    creating_for(project).detect do |connection|
      (instance.nil? || connection.instance_id == instance.id) && connection.covers?(repository) &&
        RedminePullRequests.valid_repository?(connection.provider, repository)
    end
  end

  # A GitHub owner/repository: the connection offers one repository. A GitLab
  # path may be a group or a project, see RedminePullRequests::RepositoryList.
  def single_repository?
    !instance.gitlab? && path.to_s.include?('/')
  end

  private

  def validate_path
    return if path.blank? || instance.nil?

    valid = RedminePullRequests::PATH_FORMATS.fetch(instance.provider).match?(path) &&
            path.split('/').none? { |segment| segment.match?(/\A\.+\z/) }
    errors.add(:path, l(:"error_pull_request_connection_path_#{instance.provider}")) unless valid
  end

  # The same path can be connected by several projects, but only once per
  # project and instance
  def validate_unique_path
    return if path.blank? || instance_id.nil? || project_id.nil?

    others = PullRequestConnection.where(project_id: project_id, instance_id: instance_id).
      where('LOWER(path) = ?', path.downcase)
    others = others.where.not(id: id) if persisted?
    errors.add(:path, l(:error_pull_request_connection_path_taken)) if others.exists?
  end
end
