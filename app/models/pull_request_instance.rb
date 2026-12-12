# frozen_string_literal: true

# A GitHub or GitLab server pull requests are linked from, e.g. github.com,
# a GitHub Enterprise server or a self-managed GitLab. Each has its own access
# token and webhook (by its url_key, see PullRequestWebhooksController).
#
# The default instance of a provider was migrated from the plugin settings of
# version 1.2: it receives the webhooks of the provider's old URL
# (/pull_requests/github/webhook) and the environment variables
# REDMINE_PR_<PROVIDER>_TOKEN and REDMINE_PR_<PROVIDER>_WEBHOOK_SECRET, which
# take precedence over its stored values.
#
# Access token and webhook secret are encrypted with Redmine::Ciphering if a
# database_cipher_key is configured, like repository passwords.
# Redmine 5 has no ApplicationRecord
class PullRequestInstance < (defined?(ApplicationRecord) ? ApplicationRecord : ActiveRecord::Base)
  include Redmine::Ciphering
  include Redmine::I18n

  # Deleted with their links and activities in bulk, see #delete_pull_requests
  has_many :pull_requests, foreign_key: :instance_id, inverse_of: :instance
  # Connections of projects to this instance (PullRequestConnection)
  has_many :connections, class_name: 'PullRequestConnection', foreign_key: :instance_id, inverse_of: :instance,
                         dependent: :delete_all
  # Branches created from issues without a pull request yet (PullRequestBranch),
  # deleted with the pull requests (see #delete_pull_requests)
  has_many :branches, class_name: 'PullRequestBranch', foreign_key: :instance_id, inverse_of: :instance

  validates :name, presence: true, length: { maximum: 60 }, uniqueness: { case_sensitive: false }
  validates :provider, inclusion: { in: RedminePullRequests::PROVIDERS }
  validates :web_url, presence: true, length: { maximum: 1024 }
  # derived from a valid web URL if blank
  validates :api_url, presence: { if: -> { web_uri } }, length: { maximum: 1024 }
  validates :url_key, presence: true, uniqueness: true
  validate :validate_urls, :validate_unique_web_root
  # Pull requests keep the provider of their instance
  validate { errors.add(:provider, :invalid) if persisted? && will_save_change_to_provider? }

  before_validation :derive_api_url
  before_validation(on: :create) { self.url_key ||= self.class.generate_url_key }
  # One default instance per provider. It can't be unticked, only moved by
  # making another instance of the provider the default: without one the
  # webhook URL of version 1.2 and the environment variables stop working.
  validate :validate_default_kept
  before_save :unset_other_defaults, if: -> { is_default? && will_save_change_to_is_default? }
  # in the transaction of #destroy, before the connections and branches
  before_destroy :delete_pull_requests, prepend: true

  # GitHub first, the default instance first, then by name
  scope :sorted, -> { order(:provider, is_default: :desc, name: :asc, id: :asc) }

  %w(name web_url api_url).each do |attribute|
    define_method("#{attribute}=") { |value| super(value&.to_s&.strip) }
  end

  def self.generate_url_key
    SecureRandom.hex(10)
  end

  def self.default_for(provider)
    find_by(provider: provider.to_s, is_default: true)
  end

  # Number of instances per provider, e.g. {"github" => 2, "gitlab" => 1}
  def self.counts
    group(:provider).count
  end

  # Instances whose web URL is a prefix of the URL path, the longest
  # (most specific) first: https://example.com/gitlab before https://example.com
  def self.matching(host, path)
    all.to_a.select { |instance| instance.matches?(host, path) }.sort_by { |instance| -instance.web_path.length }
  end

  def gitlab?
    provider == 'gitlab'
  end

  def provider_name
    gitlab? ? 'GitLab' : 'GitHub'
  end

  def to_s
    name.to_s
  end

  def client_class
    RedminePullRequests.client_class(provider)
  end

  def client
    client_class.new(api_url: api_url, token: effective_token, web_url: web_url)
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

  # Environment variables of the default instance, nil for other instances
  def token_env_name
    "REDMINE_PR_#{provider.to_s.upcase}_TOKEN" if is_default?
  end

  def webhook_secret_env_name
    "REDMINE_PR_#{provider.to_s.upcase}_WEBHOOK_SECRET" if is_default?
  end

  def token_from_env?
    token_env_name.present? && ENV[token_env_name].present?
  end

  def webhook_secret_from_env?
    webhook_secret_env_name.present? && ENV[webhook_secret_env_name].present?
  end

  # The access token used for API requests: from the environment variable
  # (default instance only) or the stored one
  def effective_token
    (ENV[token_env_name].presence if token_env_name) || token.presence
  end

  # The secret webhooks are verified with, like #effective_token
  def effective_webhook_secret
    (ENV[webhook_secret_env_name].presence if webhook_secret_env_name) || webhook_secret.presence
  end

  # Host of the web URL, with the port if it is not the default one
  #   https://gitlab.example.com:8443/gitlab => "gitlab.example.com:8443"
  def web_host
    uri = web_uri
    return unless uri&.host

    uri.port == uri.default_port ? uri.host.downcase : "#{uri.host.downcase}:#{uri.port}"
  end

  # Relative URL root of the web URL: https://example.com/gitlab/ => "/gitlab"
  def web_path
    web_uri&.path.to_s.chomp('/')
  end

  def matches?(host, path)
    web_host.present? && web_host == host && path.to_s.downcase.start_with?("#{web_path.downcase}/")
  end

  # Instances whose web URL can't be told apart from this one
  def same_web_root?(other)
    web_host.present? && other.web_host == web_host && other.web_path.casecmp?(web_path)
  end

  # Something that would be lost with the instance: its pull requests, the
  # connections of projects to it, the branches created from issues, or the
  # old webhook URL and environment variables of a default instance
  def confirm_destroy?
    is_default? || IssuePullRequest.joins(:pull_request).where(pull_requests: { instance_id: id }).exists? ||
      connections.exists? || branches.exists?
  end

  private

  def web_uri
    uri = URI.parse(web_url.to_s.strip)
    uri if uri.is_a?(URI::HTTP)
  rescue URI::InvalidURIError
    nil
  end

  # https://api.github.com for github.com, <URL>/api/v3 for GitHub Enterprise,
  # <URL>/api/v4 for GitLab
  def derive_api_url
    return if api_url.present? || web_url.blank? || web_uri.nil?

    base = web_url.strip.chomp('/')
    self.api_url =
      if gitlab? then "#{base}/api/v4"
      elsif web_host == 'github.com' then RedminePullRequests::DEFAULT_URLS['github'][:api]
      else "#{base}/api/v3"
      end
  end

  def validate_urls
    %i(web_url api_url).each do |attribute|
      value = send(attribute).to_s.strip
      next if value.blank?

      uri = URI.parse(value)
      valid = uri.is_a?(URI::HTTP) && uri.host.present? && uri.query.nil? && uri.fragment.nil? && uri.userinfo.nil?
      errors.add(attribute, :invalid) unless valid
    rescue URI::InvalidURIError
      errors.add(attribute, :invalid)
    end
  end

  # Pasted URLs and avatars are matched by host and path, so these must be
  # unique among all instances
  def validate_unique_web_root
    return if errors.include?(:web_url) || web_host.blank?

    other = PullRequestInstance.where.not(id: id).detect { |instance| same_web_root?(instance) }
    errors.add(:web_url, l(:error_pull_request_instance_url_taken, name: other.name)) if other
  end

  def validate_default_kept
    return unless persisted? && is_default_in_database && !is_default?

    errors.add(:base, l(:error_pull_request_instance_default_required, provider: provider_name))
  end

  # The pull requests of the instance with their links to issues and their
  # activities, a few statements for any number of them
  def delete_pull_requests
    ids = PullRequest.where(instance_id: id).select(:id)
    IssuePullRequest.where(pull_request_id: ids).delete_all
    PullRequestActivity.where(pull_request_id: ids).delete_all
    PullRequestBranch.where(instance_id: id).delete_all
    PullRequest.where(instance_id: id).delete_all
  end

  def unset_other_defaults
    PullRequestInstance.where(provider: provider, is_default: true).where.not(id: id).update_all(is_default: false)
  end
end
