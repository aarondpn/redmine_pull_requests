# frozen_string_literal: true

module RedminePullRequests
  module IssuePatch
    def self.included(base)
      base.class_eval do
        has_many :issue_pull_requests, dependent: :delete_all
        has_many :pull_requests, -> { sorted }, through: :issue_pull_requests
        # Branches created from the issue without a pull request yet
        has_many :pull_request_branches, dependent: :delete_all
      end
    end
  end
end
