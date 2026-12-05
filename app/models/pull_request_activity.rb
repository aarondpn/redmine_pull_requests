# frozen_string_literal: true

# An activity of a pull request the linked issues were updated for, see
# RedminePullRequests::IssueUpdater
# Redmine 5 has no ApplicationRecord
class PullRequestActivity < (defined?(ApplicationRecord) ? ApplicationRecord : ActiveRecord::Base)
  belongs_to :pull_request

  # Records the activity, returns false if it was already recorded (also by
  # a concurrent delivery)
  def self.claim(pull_request, key)
    transaction(requires_new: true) { create!(pull_request: pull_request, key: key.to_s.first(255)) }
    true
  rescue ActiveRecord::RecordNotUnique
    false
  end
end
