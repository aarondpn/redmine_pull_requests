# frozen_string_literal: true

module RedminePullRequests
  # Something that happened to a pull request that the linked issues are
  # updated for, normalized from a webhook payload.
  #   type - "ready" (opened or ready for review), "approved",
  #          "changes_requested", "merged" or "closed" (without merging)
  #   key  - identifies the activity, the same on redeliveries of the webhook
  #   user - login of the reviewer
  #   body - review text
  #   sha  - merge commit
  Activity = Struct.new(:type, :key, :user, :body, :sha, keyword_init: true)
end
