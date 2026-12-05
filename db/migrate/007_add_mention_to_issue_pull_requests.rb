# frozen_string_literal: true

# Links from a plain mention ("#123" without a keyword or the URL of the
# issue): the pull request is shown on the issue, but doesn't change its
# status. Existing links count as references.
class AddMentionToIssuePullRequests < ActiveRecord::Migration[6.1]
  def change
    add_column :issue_pull_requests, :mention, :boolean, default: false, null: false
  end
end
