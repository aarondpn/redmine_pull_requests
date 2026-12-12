# frozen_string_literal: true

module RedminePullRequests
  # Creates a branch for an issue, from the form in the issue's pull request
  # panel or the REST API (PullRequestBranchesController):
  #
  # - GitLab: the branch, then a draft merge request from it into the base
  #   branch, which is stored and linked to the issue by the user right away
  #   (a webhook for it arriving in the meantime is merged, see
  #   PullRequest#save_or_merge! and #link_issue). The branch is recorded
  #   first (PullRequestBranch), so if the merge request fails it stays on the
  #   issue with the error and a link that opens the merge request on GitLab.
  # - GitHub: only the branch, since a pull request needs commits between its
  #   branches. It stays on the issue with a link to GitHub's compare page,
  #   prefilled with title and description, until the pull request is linked
  #   (by the webhook, which links pull requests from such a branch to its
  #   issue whatever the name, see WebhookProcessor#branch_issues, or by hand).
  #
  # Nothing of the request is trusted: the connection is the first that
  # creates branches for the issue's project and covers the repository (in
  # the order of PullRequestConnection.token_for), and only its access token
  # is used, never the instance's. Branch names follow the rules of git and
  # must not contain < > " ' & or a backtick (Templates.new_branch_name_error).
  # A 403 of GitHub or GitLab means the token has no write access
  # (#read_only_connection).
  class BranchCreator
    include Redmine::I18n

    attr_reader :issue, :user, :repository, :connection, :name, :base, :title, :description,
                :branch, :pull_request, :errors, :read_only_connection

    # repository - "owner/repo" or "group/project"
    # instance   - PullRequestInstance of the repository, any if nil
    # name, base - the branch and the branch it starts from; nil for the
    #              branch name of the template and the default branch
    def initialize(issue, user, repository:, instance: nil, name: nil, base: nil)
      @issue = issue
      @user = user
      @repository = repository
      @instance = instance
      @name = name
      @base = base
      @errors = []
    end

    # The name of the template for the issue's project
    def self.default_name(issue, user, values: Templates.values(issue, user),
                          setting: PullRequestProjectSetting.find_by(project_id: issue.project_id))
      Templates.render_branch(Templates.for(issue.project, 'branch_name', setting: setting), values)
    end

    def self.default_title(issue, user, values: Templates.values(issue, user),
                           setting: PullRequestProjectSetting.find_by(project_id: issue.project_id))
      Templates.render_text(Templates.for(issue.project, 'title', setting: setting), values,
                            limit: Templates::TITLE_LENGTH)
    end

    def self.default_description(issue, user, values: Templates.values(issue, user),
                                 setting: PullRequestProjectSetting.find_by(project_id: issue.project_id))
      Templates.render_text(Templates.for(issue.project, 'description', setting: setting), values,
                            limit: Templates::MAX_LENGTHS['description'])
    end

    def instance
      @connection&.instance || @instance
    end

    # Returns true if the branch (and on GitLab the merge request) was
    # created. On GitLab #branch is set if only the branch was created.
    def create
      return false unless find_connection && validate_name && find_base

      values = template_values
      setting = project_setting
      @title = self.class.default_title(issue, user, values: values, setting: setting)
      @description = self.class.default_description(issue, user, values: values, setting: setting)
      client = connection.client
      begin
        client.create_branch(repository, name, base)
      rescue Client::Error => e
        return add_error(e)
      end

      @branch = PullRequestBranch.create!(issue: issue, instance: instance, connection: connection, repository: repository,
                                          name: name, base: base, user: user, title: title, description: description)
      instance.gitlab? ? create_merge_request(client) : true
    end

    def provider_name
      return unless instance

      PullRequestInstance.counts[instance.provider].to_i > 1 ? instance.name : instance.provider_name
    end

    private

    def find_connection
      if repository.is_a?(String)
        @connection = PullRequestConnection.creating(issue.project, repository, instance: @instance)
      end
      return true if @connection

      @errors << l(:error_pull_request_branch_repository, repository: repository.to_s.first(255))
      false
    end

    # A name that was given is checked, not changed
    def validate_name
      @name = self.class.default_name(issue, user, values: template_values, setting: project_setting) if @name.nil?
      error = Templates.new_branch_name_error(@name)
      return true unless error

      @errors << l(:"error_pull_request_branch_name_#{error}", name: @name.to_s.first(255), count: Templates::MAX_BRANCH_BYTES)
      false
    end

    def template_values
      @template_values ||= Templates.values(issue, user)
    end

    def project_setting
      return @project_setting if defined?(@project_setting)

      @project_setting = PullRequestProjectSetting.find_by(project_id: issue.project_id)
    end

    # The default branch of the repository if no base was given. An empty
    # GitLab project has none.
    def find_base
      if @base.blank?
        begin
          @base = connection.client.send(instance.gitlab? ? :project : :repository, repository)[:default_branch]
        rescue Client::Error => e
          return add_error(e)
        end
        if @base.blank?
          @errors << l(:error_pull_request_branch_no_default_branch, repository: repository, provider: provider_name)
          return false
        end
      end
      return true if @base.is_a?(String) && Templates.branch_name_error(@base).nil?

      @errors << l(:error_pull_request_branch_base_invalid, base: @base.to_s.first(255))
      false
    end

    def create_merge_request(client)
      attributes = client.create_merge_request(repository, source: name, target: base, title: title, description: description)
      pull_request = PullRequest.find_or_initialize_by_reference(instance, attributes[:repository], attributes[:number])
      # the merge request GitLab just created: replaces whatever a project's webhook may have sent for its number
      pull_request.assign_verified_details(attributes.except(:number), source: connection)
      @pull_request = pull_request.save_or_merge!
      # removes the branch from the issue (PullRequestBranch.resolve)
      @pull_request.link_issue(issue, user: user)
      @branch = nil
      true
    rescue Client::Error, ActiveRecord::RecordInvalid => e
      @branch.update!(error: e.message.to_s.first(1000))
      @errors << l(:error_pull_request_branch_merge_request_failed, name: name, provider: provider_name, message: e.message)
      false
    end

    # Adds the error of GitHub or GitLab in the user's language, returns false.
    # Whether a token may write is only known when it tries: 403 (GitHub
    # "Resource not accessible", GitLab "insufficient_scope") says that the
    # connection's token has no write access, #read_only_connection is set
    # for the link to the connection.
    def add_error(error)
      @read_only_connection = connection if error.status == 403
      kind =
        case error.status
        when nil then 'network'
        when 401 then 'token'
        when 403 then 'read_only'
        when 404 then 'not_found'
        else
          if error.message.match?(/already exists/i) then 'exists'
          elsif error.message.match?(/invalid reference/i) then 'not_found'
          else 'failed'
          end
        end
      @errors << l(:"error_pull_request_branch_#{kind}", name: name, base: base, repository: repository,
                                                       provider: provider_name, message: error.message,
                                                       connection: connection.to_s)
      false
    end
  end
end
