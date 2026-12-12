# frozen_string_literal: true

module RedminePullRequests
  # A pull/merge request event, normalized from a GitHub or GitLab webhook payload.
  #   instance   - PullRequestInstance the webhook was sent from
  #   attributes - PullRequest attributes taken from the payload
  #   link       - whether referenced issues should be (re)linked
  #   merge      - whether this is the merge event (applies fixing keywords)
  #   refresh    - whether to load missing details from the API afterwards
  #   activity   - Activity the linked issues are updated for, or nil
  #   connection - PullRequestConnection whose webhook sent the event, nil for
  #                the webhook of the instance
  #   fork       - whether the head branch is in another repository (a fork),
  #                nil if the payload doesn't tell
  WebhookEvent = Struct.new(:instance, :repository, :number, :attributes, :title, :body, :branch,
                            :link, :merge, :refresh, :activity, :connection, :fork, keyword_init: true) do
    def provider
      instance.provider
    end
  end
end
