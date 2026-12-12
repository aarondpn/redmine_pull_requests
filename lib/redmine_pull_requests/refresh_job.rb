# frozen_string_literal: true

module RedminePullRequests
  # Reloads a pull request from the API after a webhook delivery, so the
  # webhook can answer right away. Deliveries come in bursts (one per check
  # run), so jobs start with a short delay: the first job of a burst claims
  # the refresh and the jobs of deliveries that arrived before it are skipped.
  class RefreshJob < ActiveJob::Base
    queue_as :default

    DELAY = 3 # seconds

    # Enqueues a refresh for each pull request that can be read with a token
    # (without a token, details are only reloaded with the Refresh button):
    # the token of the instance, or for the webhook of a project's
    # +connection+ the token of a connection of the project (see
    # PullRequest#client). Returns the pull requests that were queued.
    def self.enqueue(pull_requests, connection: nil)
      requested_at = Time.now.to_f
      pull_requests.select do |pull_request|
        next false unless pull_request.instance && pull_request.client(connection: connection).token?

        set(wait: DELAY).perform_later(pull_request.id, requested_at, *[connection&.id].compact)
        true
      end
    end

    # The database connection is only held while reading and writing, not
    # during the API requests, which can take seconds (the async adapter runs
    # jobs in threads that share Redmine's connection pool).
    def perform(pull_request_id, requested_at, connection_id = nil)
      pull_request, previous, client, source = with_connection { claim(pull_request_id, Time.at(requested_at), connection_id) }
      return unless pull_request

      begin
        attributes = client.fetch(pull_request.repository, pull_request.number)
        with_connection do
          pull_request.reload.assign_verified_details(attributes, source: source)
          pull_request.save!
        end
      rescue Client::Error, ActiveRecord::RecordInvalid => e
        with_connection { PullRequest.where(id: pull_request.id).update_all(synced_at: previous) }
        Rails.logger.warn("[redmine_pull_requests] Could not refresh #{pull_request.reference}: #{e.message}")
      end
    end

    private

    # Claims the refresh: jobs for deliveries before this point are skipped.
    # Returns the pull request, its previous synced_at, the API client and the
    # connection whose token it uses (nil for the instance's), or nil. A
    # connection deleted in the meantime leaves the instance's token.
    def claim(pull_request_id, requested_at, connection_id)
      Setting.check_cache
      pull_request = PullRequest.includes(:instance).find_by(id: pull_request_id)
      return unless pull_request&.instance

      connection = PullRequestConnection.find_by(id: connection_id) if connection_id
      source = pull_request.token_source(connection: connection)
      client = (source || pull_request.instance).client
      return unless client.token?

      previous = pull_request.synced_at
      claimed = PullRequest.where(id: pull_request.id).
        where('synced_at IS NULL OR synced_at < ?', requested_at).
        update_all(synced_at: Time.now)
      [pull_request, previous, client, source] unless claimed.zero?
    end

    def with_connection(&block)
      ActiveRecord::Base.connection_pool.with_connection(&block)
    end
  end
end
