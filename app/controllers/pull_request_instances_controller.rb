# frozen_string_literal: true

# Administration » Plugins » Pull Requests: adds, edits and deletes the GitHub
# and GitLab instances (PullRequestInstance). They are listed in the plugin
# settings, so every action returns there.
class PullRequestInstancesController < ApplicationController
  layout 'admin'
  self.main_menu = false
  menu_item :plugins

  before_action :require_admin
  before_action :find_instance, only: [:edit, :update, :destroy]

  helper :pull_requests
  helper :pull_request_instances

  def new
    @instance = PullRequestInstance.new(provider: params[:provider])
    render_404 unless RedminePullRequests::PROVIDERS.include?(@instance.provider)
  end

  def create
    @instance = PullRequestInstance.new(provider: params.dig(:pull_request_instance, :provider))
    return render_404 unless RedminePullRequests::PROVIDERS.include?(@instance.provider)

    assign_attributes
    if @instance.save
      flash[:notice] = l(:notice_successful_create)
      redirect_to_settings
    else
      render action: 'new', status: :unprocessable_entity
    end
  end

  def edit; end

  def update
    assign_attributes
    if @instance.save
      flash[:notice] = l(:notice_successful_update)
      redirect_to_settings
    else
      render action: 'edit', status: :unprocessable_entity
    end
  end

  # Deleting an instance deletes its pull requests and their links, the
  # connections of projects to it and the branches created from issues, and
  # a default instance takes the webhook URL of version 1.2 and the
  # environment variables with it: then the deletion has to be confirmed on a
  # page that says so. The issues and the pull requests on GitHub or GitLab
  # are not touched.
  def destroy
    if @instance.confirm_destroy? && params[:confirm] != '1'
      links = IssuePullRequest.joins(:pull_request).where(pull_requests: { instance_id: @instance.id })
      @pull_requests_count = links.distinct.count(:pull_request_id)
      @issues_count = links.distinct.count(:issue_id)
      @connections_count = @instance.connections.count
      @branches_count = @instance.branches.count
      render action: 'destroy'
      return
    end

    @instance.destroy
    flash[:notice] = l(:notice_successful_delete)
    redirect_to_settings
  end

  private

  def find_instance
    @instance = PullRequestInstance.find(params[:id])
  rescue ActiveRecord::RecordNotFound
    render_404
  end

  # Stored secrets are never rendered into the form: a blank field keeps the
  # value, the "Remove" checkbox (clear[]) clears it
  def assign_attributes
    attributes = params[:pull_request_instance]
    attributes = attributes.is_a?(ActionController::Parameters) ? attributes : ActionController::Parameters.new
    @instance.assign_attributes(attributes.permit(:name, :web_url, :api_url, :is_default).to_h)
    cleared = Array(params[:clear])
    RedminePullRequests::SECRET_PARAMETERS.each do |name|
      if attributes[name].is_a?(String) && attributes[name].present?
        @instance.send("#{name}=", attributes[name].strip)
      elsif cleared.include?(name)
        @instance.send("#{name}=", nil)
      end
    end
  end

  def redirect_to_settings
    redirect_to plugin_settings_path('redmine_pull_requests')
  end
end
