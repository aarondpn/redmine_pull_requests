# frozen_string_literal: true

module RedminePullRequests
  # Redmine saves plugin settings without validation. The templates for
  # branches and merge requests (see Templates) are checked first: with
  # unknown variables nothing is saved and the form is shown again with the
  # errors and the values as entered.
  module SettingsControllerPatch
    def self.included(base)
      base.before_action :validate_pull_request_templates, only: :plugin
    end

    private

    def validate_pull_request_templates
      return unless request.post? && params[:id] == 'redmine_pull_requests'
      return unless params[:settings].is_a?(ActionController::Parameters)

      submitted = params[:settings].permit!.to_h
      @pull_request_template_errors = Templates::NAMES.flat_map do |name|
        Templates.errors(name, submitted[Templates.setting_name(name)].to_s,
                         label: l(:"field_pull_request_#{name}_template"))
      end
      return if @pull_request_template_errors.empty?

      @plugin = Redmine::Plugin.find(params[:id])
      @partial = @plugin.settings[:partial]
      @settings = Setting.plugin_redmine_pull_requests.merge(submitted)
      render action: 'plugin', status: :unprocessable_entity
    end
  end
end
