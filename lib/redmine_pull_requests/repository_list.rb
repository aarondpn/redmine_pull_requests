# frozen_string_literal: true

require 'digest'

module RedminePullRequests
  # The repositories branches can be created in for issues of a project: those
  # of the connections that create branches for it (see
  # PullRequestConnection.creating_for), loaded with each connection's access
  # token. A connection to a GitHub repository offers it, one to a GitHub owner
  # the repositories of the organization or user; a GitLab path is looked up
  # as a project, else as a group with its subgroups. Archived repositories
  # and those the token may not push to are left out.
  #
  # Lists are cached for CACHE_TTL per connection, path and token, so opening
  # the form again doesn't load them again.
  class RepositoryList
    # Repositories per connection and branches per repository
    LIMIT = 500
    BRANCH_LIMIT = 1000
    CACHE_TTL = 5.minutes

    # A repository of the list, +value+ identifies it in the form
    Entry = Struct.new(:instance, :repository, :default_branch, keyword_init: true) do
      def value
        "#{instance.id}:#{repository}"
      end

      def provider
        instance.provider
      end
    end

    # entries - the repositories, sorted by instance and name
    # errors  - [connection, message, HTTP status] of the connections whose
    #           repositories could not be loaded
    attr_reader :entries, :errors

    def initialize(project)
      @connections = PullRequestConnection.creating_for(project)
      @entries = []
      @errors = []
    end

    def load
      seen = {}
      @connections.each do |connection|
        self.class.repositories(connection).each do |data|
          repository = data[:repository]
          key = [connection.instance_id, repository.to_s.downcase]
          next if seen[key] || !connection.covers?(repository) ||
                  !RedminePullRequests.valid_repository?(connection.provider, repository)

          seen[key] = true
          @entries << Entry.new(instance: connection.instance, repository: repository, default_branch: data[:default_branch])
        end
      rescue Client::Error => e
        @errors << [connection, e.message, e.status]
      end
      order = PullRequestInstance.sorted.pluck(:id)
      @entries.sort_by! { |entry| [order.index(entry.instance.id).to_i, entry.repository.downcase] }
      self
    end

    # [{repository:, default_branch:}] of the connection, raises
    # Client::Error if they can't be loaded
    def self.repositories(connection)
      cached(connection, 'repositories') { connection.client.repositories(connection.path, limit: LIMIT) }
    end

    # Names of the branches of +repository+, with the access token of +connection+
    def self.branches(connection, repository)
      cached(connection, 'branches', repository.downcase) do
        connection.client.branches(repository, limit: BRANCH_LIMIT)
      end
    end

    def self.cached(connection, *key, &block)
      # the token is part of the key, but only as a digest
      digest = Digest::SHA256.hexdigest([connection.instance.api_url, connection.path.downcase, connection.token].join("\n"))
      Rails.cache.fetch(['redmine_pull_requests', connection.id, digest, *key].join('/'), expires_in: CACHE_TTL, &block)
    end
  end
end
