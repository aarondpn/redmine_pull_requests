# frozen_string_literal: true

# Templates of a project for the branches and merge requests created from its
# issues, blank for the defaults of the plugin settings
class AddTemplatesToPullRequestProjectSettings < ActiveRecord::Migration[6.1]
  def change
    add_column :pull_request_project_settings, :branch_name_template, :string, limit: 255
    add_column :pull_request_project_settings, :title_template, :string, limit: 255
    add_column :pull_request_project_settings, :description_template, :text
  end
end
