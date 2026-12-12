# frozen_string_literal: true

# Creates a branch for an issue, on GitLab with a draft merge request (see
# RedminePullRequests::BranchCreator), from the form in the issue's pull
# request panel or the REST API, and lists and dismisses the branches that
# have no pull request yet (PullRequestBranch).
#
# The form is loaded when it is opened (#new, JS, or a page of its own without
# JavaScript), so the repositories are only loaded from GitHub and GitLab then
# (RedminePullRequests::RepositoryList). #branches returns the branches of a
# repository for the base branch field, as JSON for the form's script.
#
# Needs the "Create branches" permission in the issue's project and the
# issue to be visible.
class PullRequestBranchesController < ApplicationController
  before_action :find_issue
  before_action :authorize
  before_action :find_branch, only: :destroy

  accept_api_auth :index, :create, :destroy

  helper :pull_requests

  def index
    @branches = @issue.pull_request_branches.pending.sorted.includes(:instance, :user)
    respond_to do |format|
      format.api
    end
  end

  def new
    load_form
    respond_to do |format|
      format.html
      format.js
    end
  end

  # {"default_branch": "main", "branches": ["main", ...]} of the repository
  # (instance id:path), for the base branch field
  def branches
    instance, repository = parse_repository(params[:repository])
    connection = PullRequestConnection.creating(@project, repository.to_s, instance: instance) if instance
    return render(json: { error: l(:error_pull_request_branch_repository, repository: repository.to_s.first(255)) }, status: :not_found) unless connection

    branches = RedminePullRequests::RepositoryList.branches(connection, repository)
    render json: { branches: branches }
  rescue RedminePullRequests::Client::Error => e
    if e.status == 403
      # the form shows it with the link to the connection, see #read_only_error
      render json: read_only_error(connection, e), status: :forbidden
    else
      render json: { error: e.message }, status: :bad_gateway
    end
  end

  def create
    @creator = RedminePullRequests::BranchCreator.new(@issue, User.current, **creation_params)
    created = @creator.create
    @errors = @creator.errors
    @read_only_connection = @creator.read_only_connection
    respond_to do |format|
      format.html do
        if created || @creator.branch
          # Redmine renders flash messages as HTML
          flash[:notice] = ERB::Util.html_escape(l(:notice_pull_request_branch_created, name: @creator.name)) if created
          flash[:error] = ERB::Util.html_escape(@errors.join(' ')) if @errors.any?
          redirect_to issue_path(@issue)
        else
          load_form
          render action: 'new', status: :unprocessable_entity
        end
      end
      format.js do
        # nothing was created: the errors are shown in the form, which keeps its values
        render(created || @creator.branch ? 'pull_requests/update' : 'create_failed', locals: { show_form: false })
      end
      format.api { render_api_result(created) }
    end
  end

  # Removes the branch from the issue, not from GitHub or GitLab
  def destroy
    @branch.destroy!
    @errors = []
    respond_to do |format|
      format.html { redirect_to issue_path(@issue) }
      format.js { render 'pull_requests/update', locals: { show_form: false } }
      format.api { render_api_ok }
    end
  end

  private

  # Like PullRequestsController#find_issue
  def find_issue
    @issue = Issue.find(params[:issue_id])
    raise ::Unauthorized unless @issue.visible?

    @project = @issue.project
  rescue ActiveRecord::RecordNotFound
    render_404
  end

  def find_branch
    @branch = @issue.pull_request_branches.find(params[:id])
  rescue ActiveRecord::RecordNotFound
    render_404
  end

  # Form: repository=<instance id>:<path>, base, name. API:
  # {"branch": {"repository": "acme/web", "instance_id": 1, "base": "main", "name": "..."}},
  # all but the repository optional. A missing name is the template's, a
  # given one is checked as it is; a missing base is the default branch.
  def creation_params
    if params[:branch].is_a?(ActionController::Parameters)
      attributes = params[:branch]
      repository = attributes[:repository]
      if attributes[:instance_id].present?
        # an unknown instance matches no connection
        instance_id = attributes[:instance_id].to_s
        instance = (PullRequestInstance.find_by(id: instance_id) if instance_id.match?(/\A\d+\z/)) || PullRequestInstance.new
      end
    else
      attributes = params
      instance, repository = parse_repository(params[:repository])
      instance ||= PullRequestInstance.new
    end
    { repository: repository.is_a?(String) ? repository : nil, instance: instance,
      name: attributes[:name].is_a?(String) ? attributes[:name] : nil,
      base: attributes[:base].is_a?(String) ? attributes[:base].presence : nil }
  end

  # "<instance id>:<path>" => [instance, path]
  def parse_repository(value)
    id, repository = value.to_s.split(':', 2)
    instance = PullRequestInstance.find_by(id: id) if id.to_s.match?(/\A\d+\z/)
    [instance, repository]
  end

  # The form again after an error keeps what was entered, but not the base
  # branch of another repository than the selected one (base_repository, the
  # form without JavaScript doesn't change it with the repository)
  def load_form
    @repositories = RedminePullRequests::RepositoryList.new(@project).load
    @selected = @repositories.entries.detect { |entry| entry.value == params[:repository] } || @repositories.entries.first
    values = RedminePullRequests::Templates.values(@issue, User.current)
    setting = PullRequestProjectSetting.find_by(project_id: @project.id)
    @branch_name = params.key?(:name) && params[:name].is_a?(String) ? params[:name] : RedminePullRequests::BranchCreator.default_name(@issue, User.current, values: values, setting: setting)
    same_repository = !params.key?(:base_repository) || params[:base_repository] == @selected&.value
    @base = params[:base].is_a?(String) && same_repository ? params[:base] : @selected&.default_branch
    @title = RedminePullRequests::BranchCreator.default_title(@issue, User.current, values: values, setting: setting)
    @base_branches = []
    return unless @selected

    connection = PullRequestConnection.creating(@project, @selected.repository, instance: @selected.instance)
    @base_branches = RedminePullRequests::RepositoryList.branches(connection, @selected.repository) if connection
  rescue RedminePullRequests::Client::Error => e
    logger&.info("[redmine_pull_requests] branches of #{@selected&.repository} not loaded: #{e.message}")
    # shown in the form like when creating the branch fails for it, see #read_only_error
    if e.status == 403 && connection
      @read_only_connection ||= connection
      @errors = Array(@errors) | [read_only_message(connection, @selected.repository, e)]
    end
  end

  # {"error": ..., "connection_url": ...}: the access token of the connection
  # has no write access, the link to the connection only for those who may
  # change it
  def read_only_error(connection, error)
    data = { error: read_only_message(connection, params[:repository].to_s.split(':', 2).last.to_s.first(255), error) }
    if helpers.pull_request_connection_editable?(connection)
      data[:connection_url] = edit_project_pull_request_connection_path(connection.project, connection)
      data[:connection_label] = l(:label_pull_request_branch_edit_connection, connection: connection.to_s)
    end
    data
  end

  def read_only_message(connection, repository, error)
    l(:error_pull_request_branch_read_only, connection: connection.to_s, provider: connection.instance.provider_name,
                                            repository: repository, message: error.message)
  end

  # GitLab: the merge request, GitHub: the branch with the URL of the
  # compare page. A merge request that failed after its branch was created
  # is an error (422) that names the branch.
  def render_api_result(created)
    if created && @creator.pull_request
      @link = @issue.issue_pull_requests.find_by!(pull_request_id: @creator.pull_request.id)
      render 'pull_requests/show', status: :created
    elsif created
      @branch = @creator.branch
      render action: 'show', status: :created
    else
      render_api_errors(@errors)
    end
  end
end
