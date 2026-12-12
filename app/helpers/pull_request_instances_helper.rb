# frozen_string_literal: true

# Administration of the GitHub and GitLab instances (plugin settings and
# PullRequestInstancesController)
module PullRequestInstancesHelper
  # A link label with its icon, like Redmine's own action links: SVG icons
  # since Redmine 6, CSS icons before
  def pull_request_icon_label(icon, label)
    respond_to?(:sprite_icon) ? sprite_icon(icon, label) : label
  end

  # The URL of the instance's webhook
  def pull_request_webhook_url(instance)
    pull_request_instance_webhook_url(instance.url_key)
  end

  # The webhook URL with line break opportunities after its slashes (not
  # those of "https://"), so it wraps in a narrow table column
  def pull_request_webhook_url_tag(instance, **options)
    parts = pull_request_webhook_url(instance).split(%r{(?<=[^/]/)(?=[^/])})
    content_tag(:code, safe_join(parts.flat_map { |part| [part, tag.wbr] }[0...-1]), class: 'pr-webhook-url', **options)
  end

  # A clipboard button for +text+, like Redmine's copy links (pull_requests.js)
  def pull_request_copy_button(text, label)
    # SVG icons since Redmine 6, CSS icons before
    icon =
      if respond_to?(:sprite_icon)
        sprite_icon('copy', l(:button_copy), icon_only: true)
      else
        content_tag(:span, l(:button_copy), class: 'icon-only icon-copy')
      end
    content_tag(:button, icon, type: 'button', class: 'pr-copy',
                title: "#{l(:button_copy)}: #{label}", 'aria-label': "#{l(:button_copy)}: #{label}",
                data: { pr_copy: text, label_copied: l(:label_pull_request_copied) })
  end

  # A webhook URL or secret (+code+, the tag that shows it) with a button that copies +text+
  def pull_request_copyable(code, text, label)
    content_tag(:span, code + pull_request_copy_button(text, label), class: 'pr-copyable')
  end

  # The webhook URL of version 1.2 for the provider, which reaches its default instance
  def pull_request_legacy_webhook_url(provider)
    send("#{provider}_pull_request_webhook_url")
  end

  def pull_request_settings_path
    plugin_settings_path('redmine_pull_requests')
  end

  def pull_request_instance_title(*items)
    title [l(:label_plugins), admin_plugins_path],
          [Redmine::Plugin.find(:redmine_pull_requests).name, pull_request_settings_path], *items
  end
end
