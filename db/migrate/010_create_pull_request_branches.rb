# frozen_string_literal: true

# Branches created from issues (PullRequestBranchesController) that no pull
# request has been linked for yet: on GitHub the pull request is opened by the
# user after the first push, on GitLab the merge request may have failed after
# the branch was created
class CreatePullRequestBranches < ActiveRecord::Migration[6.1]
  def change
    create_table :pull_request_branches do |t|
      t.integer :issue_id, null: false
      t.integer :instance_id, null: false
      # the connection whose token created the branch, kept if it is deleted
      t.integer :connection_id
      t.string :repository, null: false, limit: 255
      t.string :name, null: false, limit: 255
      t.string :base, null: false, limit: 255
      t.integer :user_id
      # rendered from the templates, for the link that opens the pull request
      t.string :title, limit: 255
      t.text :description
      # why the merge request could not be created (GitLab)
      t.text :error
      t.timestamps
    end
    add_index :pull_request_branches, :issue_id
    add_index :pull_request_branches, :instance_id
    add_index :pull_request_branches, [:instance_id, :name]
    add_index :pull_request_branches, :connection_id
  end
end
