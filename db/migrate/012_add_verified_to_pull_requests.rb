# frozen_string_literal: true

# Whether the details of a pull request come from a trusted source: the API or
# the webhook of an instance ("verified"), or only from the payload of a
# project's webhook (payload_connection_id, the PullRequestConnection that
# sent it). Details that only a project's webhook sent are replaced by the
# first verified source, see PullRequest#assign_verified_details. The pull
# requests stored before were loaded from the API or the instance webhooks.
class AddVerifiedToPullRequests < ActiveRecord::Migration[6.1]
  def change
    add_column :pull_requests, :verified, :boolean, null: false, default: false
    add_column :pull_requests, :payload_connection_id, :integer
    add_index :pull_requests, :payload_connection_id
    up_only do
      execute "UPDATE pull_requests SET verified = #{connection.quoted_true}"
    end
  end
end
