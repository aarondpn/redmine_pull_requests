# frozen_string_literal: true

# Connections of projects to an owner, group or repository of a GitHub or
# GitLab instance, with a webhook and access token of their own
class CreatePullRequestConnections < ActiveRecord::Migration[6.1]
  def change
    create_table :pull_request_connections do |t|
      t.integer :project_id, null: false
      t.integer :instance_id, null: false
      t.string :path, null: false, limit: 255
      t.text :token
      t.text :webhook_secret
      t.string :url_key, null: false, limit: 40
      t.boolean :include_subprojects, null: false, default: false
      t.timestamps
    end
    add_index :pull_request_connections, :project_id
    add_index :pull_request_connections, :instance_id
    add_index :pull_request_connections, :url_key, unique: true
  end
end
