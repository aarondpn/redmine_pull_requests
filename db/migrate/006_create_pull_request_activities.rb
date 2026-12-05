# frozen_string_literal: true

# Pull request activities (opened, reviewed, merged, ...) the linked issues
# were already updated for, so a redelivered webhook doesn't update them twice
class CreatePullRequestActivities < ActiveRecord::Migration[6.1]
  def change
    create_table :pull_request_activities do |t|
      t.integer :pull_request_id, null: false
      t.string :key, null: false
      t.datetime :created_at, null: false
    end
    add_index :pull_request_activities, [:pull_request_id, :key], unique: true
  end
end
