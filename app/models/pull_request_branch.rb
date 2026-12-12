# frozen_string_literal: true

# A branch created from an issue (see RedminePullRequests::BranchCreator)
# that no pull request is linked for yet. The issue's pull request panel
# shows it with a link that opens the pull request (GitHub's compare page or
# GitLab's new merge request page, prefilled from the templates) until a pull
# request of the repository with this branch as its head is linked to the
# issue (see .resolve).
#
# On GitHub a pull request needs commits, it is opened by the user after the
# first push and linked by the webhook. On GitLab the draft merge request is
# created right away; a branch is only left here if that failed.
# Redmine 5 has no ApplicationRecord
class PullRequestBranch < (defined?(ApplicationRecord) ? ApplicationRecord : ActiveRecord::Base)
  belongs_to :issue
  belongs_to :instance, class_name: 'PullRequestInstance', inverse_of: :branches
  # the connection whose access token created the branch, nil once it was deleted
  belongs_to :connection, class_name: 'PullRequestConnection', optional: true
  belongs_to :user, optional: true

  validates :issue, :instance, presence: true
  validates :repository, :name, :base, presence: true, length: { maximum: 255 }
  validates :title, length: { maximum: 255 }

  # Characters of the description in the URL of #url, longer URLs are refused
  URL_TEXT_LIMIT = 4000

  scope :sorted, -> { order(:created_at, :id) }

  # Branches without a linked pull request of the same repository and head
  # branch
  scope :pending, lambda {
    linked = IssuePullRequest.joins(:pull_request).
      where('issue_pull_requests.issue_id = pull_request_branches.issue_id').
      where('pull_requests.instance_id = pull_request_branches.instance_id').
      where('LOWER(pull_requests.repository) = LOWER(pull_request_branches.repository)').
      where('pull_requests.head_ref = pull_request_branches.name')
    where("NOT EXISTS (#{linked.select(1).to_sql})")
  }

  # Removes the branches of +issue+ that +pull_request+ was opened for, once
  # it is linked to the issue
  def self.resolve(pull_request, issue)
    return if pull_request.head_ref.blank?

    where(issue_id: issue.id, instance_id: pull_request.instance_id, name: pull_request.head_ref).
      where('LOWER(repository) = ?', pull_request.repository.to_s.downcase).delete_all
  end

  def provider
    instance&.provider
  end

  def provider_name
    instance&.provider_name
  end

  def gitlab?
    instance&.gitlab?
  end

  def failed?
    error.present?
  end

  def repository_url
    "#{instance.web_url.to_s.chomp('/')}/#{repository}"
  end

  def branch_url
    if gitlab?
      "#{repository_url}/-/tree/#{escape_path(name)}"
    else
      "#{repository_url}/tree/#{escape_path(name)}"
    end
  end

  # The page that opens the pull request with title and description:
  # GitHub's compare page (query parameters quick_pull, title, body), GitLab's
  # new merge request page (merge_request[source_branch], [target_branch],
  # [title], [description]), as a draft
  def url
    if gitlab?
      query = { merge_request: { source_branch: name, target_branch: base,
                                 title: RedminePullRequests::GitlabClient.draft_title(title),
                                 description: description.to_s.first(URL_TEXT_LIMIT) } }
      "#{repository_url}/-/merge_requests/new?#{query.to_query}"
    else
      query = { quick_pull: 1, title: title, body: description.to_s.first(URL_TEXT_LIMIT) }
      "#{repository_url}/compare/#{escape_path(base)}...#{escape_path(name)}?#{query.to_query}"
    end
  end

  private

  # Branch names may contain slashes, they stay path separators
  def escape_path(ref)
    ref.to_s.split('/').map { |segment| ERB::Util.url_encode(segment) }.join('/')
  end
end
