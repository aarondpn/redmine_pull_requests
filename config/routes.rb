# frozen_string_literal: true

resources :issues, only: [] do
  resources :pull_requests, only: [:index, :show, :create, :destroy] do
    post :refresh, on: :member
  end
  # Branches (and GitLab merge requests) created from the issue
  resources :pull_request_branches, only: [:index, :new, :create, :destroy] do
    get :branches, on: :collection
  end
end

patch 'projects/:project_id/pull_request_settings', to: 'pull_request_settings#update', as: 'project_pull_request_settings'

# Project settings » Pull requests: connections of the project
resources :projects, only: [] do
  resources :pull_request_connections, only: [:new, :create, :edit, :update, :destroy]
end

# Administration » Plugins » Pull Requests: GitHub and GitLab instances
resources :pull_request_instances, only: [:new, :create, :edit, :update, :destroy]

# Webhooks of an instance, and of the default instance of each provider (version 1.2)
post 'pull_requests/webhooks/:key', to: 'pull_request_webhooks#receive', as: 'pull_request_instance_webhook',
                                    constraints: { key: /[0-9a-f]+/ }
post 'pull_requests/github/webhook', to: 'pull_request_webhooks#receive', defaults: { provider: 'github' },
                                     as: 'github_pull_request_webhook'
post 'pull_requests/gitlab/webhook', to: 'pull_request_webhooks#receive', defaults: { provider: 'gitlab' },
                                     as: 'gitlab_pull_request_webhook'
# Webhooks of a project's connection
post 'pull_requests/hooks/:connection_key', to: 'pull_request_webhooks#receive', as: 'pull_request_connection_webhook',
                                            constraints: { connection_key: /[0-9a-f]+/ }
