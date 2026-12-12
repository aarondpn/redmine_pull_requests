# frozen_string_literal: true

# GitHub and GitLab instances instead of one URL, token and webhook secret per
# provider in the plugin settings. The settings of each provider become its
# default instance (github.com and gitlab.com if they were never changed), its
# pull requests belong to it and the same repository and number may exist on
# several instances.
#
# Rolling back moves the default instances back into the plugin settings and
# deletes the pull requests of the other instances, which 1.2 can't tell apart.
class CreatePullRequestInstances < ActiveRecord::Migration[6.1]
  # The models as of this migration
  class Instance < ActiveRecord::Base
    self.table_name = 'pull_request_instances'
  end

  class PullRequest < ActiveRecord::Base
    self.table_name = 'pull_requests'
  end

  PROVIDERS = %w(github gitlab).freeze
  NAMES = { 'github' => 'GitHub', 'gitlab' => 'GitLab' }.freeze
  DEFAULT_URLS = {
    'github' => { web: 'https://github.com', api: 'https://api.github.com' },
    'gitlab' => { web: 'https://gitlab.com', api: 'https://gitlab.com/api/v4' }
  }.freeze
  # Plugin settings of 1.2 that the instances replace
  SETTINGS = %w(web_url api_url token webhook_secret).freeze
  SECRETS = %w(token webhook_secret).freeze

  def up
    create_table :pull_request_instances do |t|
      t.string :name, null: false, limit: 60
      t.string :provider, null: false, limit: 30
      t.string :web_url, null: false, limit: 1024
      t.string :api_url, null: false, limit: 1024
      t.text :token
      t.text :webhook_secret
      t.string :url_key, null: false, limit: 40
      t.boolean :is_default, null: false, default: false
      t.timestamps
    end
    add_index :pull_request_instances, :url_key, unique: true
    add_index :pull_request_instances, :name, unique: true
    Instance.reset_column_information

    settings = plugin_settings || {}
    instances = PROVIDERS.index_with do |provider|
      Instance.create!(
        name: NAMES[provider], provider: provider, is_default: true, url_key: SecureRandom.hex(10),
        web_url: settings["#{provider}_web_url"].to_s.strip.presence || DEFAULT_URLS[provider][:web],
        api_url: settings["#{provider}_api_url"].to_s.strip.presence || DEFAULT_URLS[provider][:api],
        token: Redmine::Ciphering.encrypt_text(settings["#{provider}_token"].presence),
        webhook_secret: Redmine::Ciphering.encrypt_text(settings["#{provider}_webhook_secret"].presence)
      )
    end

    add_column :pull_requests, :instance_id, :integer
    PullRequest.reset_column_information
    instances.each do |provider, instance|
      PullRequest.where(provider: provider).update_all(instance_id: instance.id)
    end
    change_column_null :pull_requests, :instance_id, false
    remove_index :pull_requests, name: 'index_pull_requests_on_reference'
    add_index :pull_requests, [:instance_id, :repository, :number], unique: true, name: 'index_pull_requests_on_reference'

    if settings.any?
      self.plugin_settings = settings.except(*PROVIDERS.product(SETTINGS).map { |p, s| "#{p}_#{s}" })
    end
  end

  def down
    settings = plugin_settings
    defaults = Instance.where(is_default: true).index_by(&:provider)
    if settings
      PROVIDERS.each do |provider|
        instance = defaults[provider]
        settings["#{provider}_web_url"] = instance&.web_url || DEFAULT_URLS[provider][:web]
        settings["#{provider}_api_url"] = instance&.api_url || DEFAULT_URLS[provider][:api]
        SECRETS.each do |secret|
          settings["#{provider}_#{secret}"] = Redmine::Ciphering.decrypt_text(instance&.send(secret)).to_s
        end
      end
    end

    # 1.2 has one instance per provider
    others = PullRequest.where.not(instance_id: defaults.values.map(&:id)).pluck(:id)
    others.each_slice(500) do |ids|
      execute "DELETE FROM issue_pull_requests WHERE pull_request_id IN (#{ids.join(',')})"
      execute "DELETE FROM pull_request_activities WHERE pull_request_id IN (#{ids.join(',')})"
      execute "DELETE FROM pull_requests WHERE id IN (#{ids.join(',')})"
    end

    remove_index :pull_requests, name: 'index_pull_requests_on_reference'
    add_index :pull_requests, [:provider, :repository, :number], unique: true, name: 'index_pull_requests_on_reference'
    remove_column :pull_requests, :instance_id
    drop_table :pull_request_instances

    self.plugin_settings = settings if settings
  end

  private

  # The stored plugin settings, nil on a fresh install
  def plugin_settings
    setting = Setting.find_by(name: 'plugin_redmine_pull_requests')
    value = setting&.value
    value.respond_to?(:to_h) ? value.to_h.stringify_keys : nil
  end

  def plugin_settings=(settings)
    setting = Setting.find_by(name: 'plugin_redmine_pull_requests')
    return unless setting

    setting.value = settings
    setting.save!
    Setting.clear_cache if Setting.respond_to?(:clear_cache)
  end
end
