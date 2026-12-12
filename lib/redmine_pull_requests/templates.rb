# frozen_string_literal: true

module RedminePullRequests
  # Templates for the branch name, title and description of the branches and
  # merge requests created from an issue (see BranchCreator). Global defaults
  # are in the plugin settings, a project can override them (Project settings
  # » Pull requests); blank means the next level: the project's own template,
  # else the plugin setting, else the built-in default. Subprojects don't use
  # the templates of their parents.
  #
  # Variables are written {{issue.id}}, plain substitution, nothing is
  # evaluated. In the branch name every value is turned into a slug
  # (transliterated, lower-case, words joined by hyphens) and the template
  # must contain {{issue.id}}; in the title and description values are
  # inserted as text, with @mentions, issue and merge request references
  # (#12, !12, also of other repositories like acme/web#12 or group/project!12)
  # and quick actions (/close) neutralised by a zero width space, so the
  # content of an issue doesn't notify people, close or reference anything on
  # GitHub or GitLab, or link other Redmine issues.
  module Templates
    NAMES = %w(branch_name title description).freeze

    VARIABLES = %w(issue.id issue.subject issue.tracker issue.status issue.priority issue.author issue.assignee
                   issue.url project.name project.identifier user.name user.login).freeze

    VARIABLE_RE = /\{\{\s*([^{}]*?)\s*\}\}/.freeze

    MAX_LENGTHS = { 'branch_name' => 255, 'title' => 255, 'description' => 10_000 }.freeze

    # Generated branch names are shortened to this length by shortening the
    # values, the longest first, never {{issue.id}}. Names typed by the user
    # may be longer, up to MAX_BRANCH_BYTES.
    BRANCH_LENGTH = 60
    MAX_BRANCH_BYTES = 255
    # GitHub and GitLab allow 255 characters, GitLab's "Draft: " prefix is added
    TITLE_LENGTH = 240

    ZERO_WIDTH_SPACE = "\u200B"

    # Characters git doesn't allow in a ref name (git check-ref-format):
    # control characters, space, ~ ^ : ? * [ and backslash
    INVALID_REF_CHARACTERS = /[\x00-\x20\x7F~^:?*\[\\]/.freeze
    # Characters git allows that branches created here (names and the literal
    # parts of branch name templates) must not contain, as they would need
    # escaping wherever the name is shown: < > " ' & and the backtick
    UNSAFE_CHARACTERS = /[<>"'&`]/.freeze

    def self.setting_name(name)
      "#{name}_template"
    end

    # The built-in defaults. The description references the issue with the
    # first of the configured referencing keywords (Administration » Settings
    # » Repositories), so it is linked like a commit message.
    def self.builtin(name)
      case name.to_s
      when 'branch_name' then '{{issue.id}}-{{issue.subject}}'
      when 'title' then '{{issue.tracker}} #{{issue.id}}: {{issue.subject}}'
      when 'description' then "#{reference_keyword} \#{{issue.id}}\n\n{{issue.url}}".lstrip
      end
    end

    def self.reference_keyword
      keyword = Setting.commit_ref_keywords.to_s.split(',').map(&:strip).reject { |k| k.blank? || k == '*' }.first
      keyword ? keyword[0].upcase + keyword[1..] : ''
    end

    # The global default: the plugin setting or the built-in default
    def self.global(name)
      RedminePullRequests.settings[setting_name(name)].presence || builtin(name)
    end

    # The template of +project+: its own, else the global default
    def self.for(project, name, setting: PullRequestProjectSetting.find_by(project_id: project.id))
      setting&.send(setting_name(name)).presence || global(name)
    end

    # Names of unknown variables in +text+
    def self.unknown_variables(text)
      text.to_s.scan(VARIABLE_RE).flatten.uniq.reject { |variable| VARIABLES.include?(variable) }
    end

    # Error messages for a template (+name+ is one of NAMES), empty if it is
    # valid or blank
    def self.errors(name, text, label:)
      return [] if text.blank?

      errors = []
      if text.length > MAX_LENGTHS.fetch(name)
        errors << ::I18n.t(:error_pull_request_template_too_long, field: label, count: MAX_LENGTHS.fetch(name))
      end
      unknown = unknown_variables(text)
      if unknown.any?
        errors << ::I18n.t(:error_pull_request_template_unknown_variables, field: label,
                                                                          variables: unknown.map { |v| "{{#{v}}}" }.join(', '))
      elsif name == 'branch_name'
        errors.concat(branch_template_errors(text, label))
      end
      errors
    end

    # A branch name template must contain {{issue.id}}, so the names differ
    # per issue and are never empty, and result in a valid branch name with
    # any values: also empty ones, which values without Latin letters (e.g.
    # a Japanese subject) are as slugs
    def self.branch_template_errors(text, label)
      unless text.scan(VARIABLE_RE).flatten.include?('issue.id')
        return [::I18n.t(:error_pull_request_template_branch_name_issue_id, field: label)]
      end
      # the literal parts, the values are slugs
      if substitute(text) { '' }.match?(UNSAFE_CHARACTERS)
        return [::I18n.t(:error_pull_request_template_branch_name_unsafe, field: label)]
      end

      if branch_name_error(render_branch(text, sample_values))
        # literal parts that can't be part of a branch name, e.g. "feature branch/"
        [::I18n.t(:error_pull_request_template_branch_name, field: label)]
      elsif branch_name_error(render_branch(text, empty_values))
        # e.g. "{{issue.id}}.{{issue.subject}}"
        [::I18n.t(:error_pull_request_template_branch_name_empty, field: label)]
      else
        []
      end
    end

    # Values of the variables for +issue+, created by +user+
    def self.values(issue, user)
      {
        'issue.id' => issue.id.to_s,
        'issue.subject' => issue.subject.to_s,
        'issue.tracker' => issue.tracker&.name.to_s,
        'issue.status' => issue.status&.name.to_s,
        'issue.priority' => issue.priority&.name.to_s,
        'issue.author' => issue.author&.name.to_s,
        'issue.assignee' => issue.assigned_to&.name.to_s,
        'issue.url' => issue_url(issue),
        'project.name' => issue.project.name.to_s,
        'project.identifier' => issue.project.identifier.to_s,
        'user.name' => user.name.to_s,
        'user.login' => user.login.to_s
      }
    end

    # The URL of the issue as RedminePullRequests::ReferenceParser recognises
    # it, empty without a host name (Administration » Settings » General)
    def self.issue_url(issue)
      host = Setting.host_name.to_s.strip.sub(%r{\Ahttps?://}, '').chomp('/')
      host.empty? ? '' : "#{Setting.protocol}://#{host}/issues/#{issue.id}"
    end

    # Values to check templates with when they are saved
    def self.sample_values
      VARIABLES.index_with { 'sample' }.merge('issue.id' => '123', 'issue.url' => 'https://redmine.example.com/issues/123')
    end

    # Empty values but the issue ID, like a subject without Latin letters
    def self.empty_values
      VARIABLES.index_with { '' }.merge('issue.id' => '123')
    end

    # The branch name: values as slugs, hyphens collapsed and trimmed per
    # path segment. Longer than BRANCH_LENGTH, the longest value other than
    # {{issue.id}} is shortened (at a hyphen where possible) until the name
    # fits or there is nothing left to shorten, so the ID always stays.
    def self.render_branch(template, values)
      slugs = VARIABLES.index_with { |variable| slug(values[variable]) }
      name = join_branch(template, slugs)
      shortened = template.to_s.scan(VARIABLE_RE).flatten.uniq & (VARIABLES - ['issue.id'])
      while name.length > BRANCH_LENGTH
        lengths = shortened.map { |variable| slugs[variable].length }.sort
        variable = shortened.max_by { |v| slugs[v].length }
        break if variable.nil? || slugs[variable].empty?

        # down to the length of the next longest value at most
        target = [slugs[variable].length - (name.length - BRANCH_LENGTH), lengths[-2].to_i].max
        target = slugs[variable].length - 1 if target >= slugs[variable].length
        slugs[variable] = shorten(slugs[variable], target)
        name = join_branch(template, slugs)
      end
      name
    end

    def self.join_branch(template, slugs)
      name = substitute(template) { |variable| slugs[variable] }
      name.split('/').map { |segment| segment.gsub(/-{2,}/, '-').gsub(/\A-+|-+\z/, '') }.reject(&:empty?).join('/')
    end

    # Lines left blank by empty values (e.g. {{issue.url}} without a host
    # name) are collapsed into one blank line
    def self.render_text(template, values, limit: nil)
      empty = false
      text = substitute(template) do |variable|
        value = %w(issue.id issue.url).include?(variable) ? values[variable].to_s : neutralize(values[variable])
        empty ||= value.empty?
        value
      end
      text = text.gsub(/\n[ \t]*(?:\n[ \t]*){2,}/, "\n\n") if empty
      text = text.strip
      limit && text.length > limit ? "#{text.first(limit - 1).rstrip}…" : text
    end

    # "Größe & Ünïcode: 日本 (v2)" => "grosse-unicode-v2"
    def self.slug(value)
      ActiveSupport::Inflector.transliterate(value.to_s, '-', locale: :en).
        downcase.gsub(/[^a-z0-9]+/, '-').gsub(/\A-+|-+\z/, '')
    end

    # A value of a title or description: on one line, without mentions,
    # references (also those of other repositories: acme/web#12,
    # group/project!12, project#12) and quick actions
    def self.neutralize(value)
      value.to_s.gsub(/[[:space:]]+/, ' ').strip.
        gsub(/(?<![\w@])([@#!])(?=[\w])/) { "#{Regexp.last_match(1)}#{ZERO_WIDTH_SPACE}" }.
        gsub(%r{(?<=[\w./-])([#!])(?=\d)}) { "#{Regexp.last_match(1)}#{ZERO_WIDTH_SPACE}" }.
        sub(%r{\A/}, "#{ZERO_WIDTH_SPACE}/")
    end

    # A slug cut to +length+ characters, at a hyphen if that keeps at least
    # half of them
    def self.shorten(value, length)
      return '' if length <= 0

      cut = value.first(length + 1)
      boundary = cut.rindex('-')
      value = boundary && boundary >= length / 2 ? cut.first(boundary) : value.first(length)
      value.sub(/-+\z/, '')
    end

    # Why +name+ can't be a branch name (the rules of git check-ref-format
    # --branch), nil if it can
    def self.branch_name_error(name)
      name = name.to_s
      return :blank if name.empty?
      return :too_long if name.bytesize > MAX_BRANCH_BYTES
      return :invalid unless name.valid_encoding?

      invalid =
        name.match?(INVALID_REF_CHARACTERS) || name.include?('..') || name.include?('@{') || name == '@' ||
        name == 'HEAD' || name.start_with?('-', '/') || name.end_with?('/', '.') || name.include?('//') ||
        name.split('/').any? { |segment| segment.start_with?('.') || segment.end_with?('.lock') }
      invalid ? :invalid : nil
    end

    # Why +name+ can't be the name of a branch created here: the rules of
    # git, and none of UNSAFE_CHARACTERS
    def self.new_branch_name_error(name)
      branch_name_error(name) || (:unsafe if name.to_s.match?(UNSAFE_CHARACTERS))
    end

    def self.substitute(template)
      template.to_s.gsub("\r\n", "\n").gsub(VARIABLE_RE) do
        variable = Regexp.last_match(1)
        VARIABLES.include?(variable) ? yield(variable) : ''
      end
    end
  end
end
