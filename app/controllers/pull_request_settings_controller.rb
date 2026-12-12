# frozen_string_literal: true

# Project settings » Pull requests: the repositories allowed in the project and
# the templates for branches and merge requests created from its issues
class PullRequestSettingsController < ApplicationController
  menu_item :settings

  before_action :find_project_by_project_id
  before_action :authorize

  def update
    @pull_request_setting = PullRequestProjectSetting.for(@project)
    @pull_request_setting.repositories = params[:repositories].to_s
    if params[:templates].is_a?(ActionController::Parameters)
      RedminePullRequests::Templates::NAMES.each do |name|
        value = params[:templates][name]
        @pull_request_setting.send("#{name}_template=", value) if value.is_a?(String)
      end
    end
    if @pull_request_setting.save
      flash[:notice] = l(:notice_successful_update)
      redirect_to settings_project_path(@project, tab: 'pull_requests')
    else
      render action: 'edit', status: :unprocessable_entity
    end
  end
end
