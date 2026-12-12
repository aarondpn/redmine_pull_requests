# frozen_string_literal: true

# Redmine's db:encrypt and db:decrypt (used to set or change
# database_cipher_key in config/configuration.yml) also encrypt and decrypt
# the access tokens and webhook secrets of the GitHub and GitLab instances and
# of the connections of projects
namespace :db do
  task encrypt: :environment do
    [PullRequestInstance, PullRequestConnection].each do |model|
      unless model.encrypt_all(:token) && model.encrypt_all(:webhook_secret)
        raise "Some #{model.model_name.human.pluralize.downcase} could not be saved after encryption, update was rolled back."
      end
    end
  end

  task decrypt: :environment do
    [PullRequestInstance, PullRequestConnection].each do |model|
      unless model.decrypt_all(:token) && model.decrypt_all(:webhook_secret)
        raise "Some #{model.model_name.human.pluralize.downcase} could not be saved after decryption, update was rolled back."
      end
    end
  end
end
