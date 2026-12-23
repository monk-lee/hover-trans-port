# Privacy

HoverTransPort requests translations when you use the configured hotkey or accept the YouTube subtitle prompt. While enabled, it can fetch caption tracks from YouTube and check the local cache before you accept. Switching videos or disabling the extension stops further segments. Requests already sent to a provider can complete and may populate the local cache if caching was enabled.

## What The Extension Processes

When you use your hotkey (left Control by default), the extension may process:

- The current selected text, if there is an active selection.
- Otherwise, readable text from the hovered page block. Hover extraction skips form controls, editable content, scripts, styles, and elements hidden with the hidden attribute or common CSS visibility rules.
- Extension settings stored in Chrome local storage.
- Native host diagnostic responses.
- Target metadata used to place or render the requested translation, such as page URL, page title, anchor rectangle, source element metadata, and inline annotation markers.

The extension does not intentionally process the full page unless the hovered readable block itself contains that text.

The local native helper receives the requested text, selected settings, and minimal request context. It does not receive the full target metadata used by the content script UI.

## Where Requested Text Goes

Requested text flows through these local components:

1. Chrome content script.
2. Chrome background service worker.
3. Chrome Native Messaging.
4. HoverTransPort local native helper.
5. The configured local provider CLI.

Supported executable providers are Codex CLI, Claude CLI, Gemini CLI, OpenCode CLI, and Antigravity CLI. Each configured local provider CLI may send requested text upstream according to that provider CLI's account, authentication, environment, and provider policies. HoverTransPort does not store provider credentials or API keys. HoverTransPort invokes Codex CLI with `--ignore-user-config`. OpenCode CLI runs with `--pure` and an explicit `OPENCODE_PERMISSION` deny policy for tool actions, and pins OpenCode's built-in `build` agent to avoid ambient default-agent selection; OpenCode's own permission model still governs the provider process. The requested translation prompt is sent to OpenCode through stdin so page text is not placed in OpenCode process arguments. Claude CLI, Gemini CLI, OpenCode CLI, and Antigravity CLI support is CLI-only; HoverTransPort does not make direct Anthropic or Google API calls for these providers, and does not make direct OpenCode provider API calls.

For Antigravity, requested text may be visible in local process metadata while `agy` runs because `agy --print` takes the full translation prompt as a process argument.

## What Is Stored

Chrome extension local storage may store:

- Timeout setting.
- Cache enabled setting.
- Debug logging setting.
- Target language setting.
- Provider/model settings.

The native helper may store successful translations in a local SQLite cache. The default cache path is:

```text
~/.hover-trans-port/cache.sqlite
```

Cached entries include the normalized source text and translated text. They are stored locally in plaintext SQLite. Disabling caching stops new lookups and writes for subsequent translations. Use Clear cache to remove existing entries.

On lookup or write, the helper removes entries from the accessed cache that have not been used for 30 days. On write it retains the most recently used entries up to both limits below.

| Cache | Entries | Source and translation payload |
| --- | ---: | ---: |
| Web text | 5,000 | 32 MiB |
| Subtitle segments and whole tracks combined | 500 | 128 MiB |

The byte limits include the serialized caption data. SQLite indexes, metadata and reusable free pages can make the database file larger. There is no scheduled deletion while the cache is idle.

The cache key includes provider, model, target language, and normalized source text.

YouTube subtitle translation can cache longer source and translated excerpts than hover or selection translation because it stores a video's timed caption track. Subtitle cache entries remain local plaintext SQLite and are cleared by the same cache clear control.

Antigravity may create local workspace artifacts under this default path:

```text
~/.hover-trans-port/antigravity-workspace
```

These artifacts are separate from the translation cache and debug log. You can remove that directory manually if you want to clear local Antigravity provider workspace state.

## What Is Not Stored By The Extension

HoverTransPort does not store:

- API keys.
- OAuth tokens.
- Browser cookies.
- Chat service session tokens.
- Full browsing history.

The extension does not request the `cookies` permission.

The helper does not store API keys, OAuth tokens, browser cookies, or service session tokens.

## Clearing Local Data

Use the Options page Cache section to clear cached translations.

Debug logging, when enabled, writes diagnostic messages to:

```text
~/.hover-trans-port/hover-trans-port.log
```

Use the Options page Debug Log controls to view or clear that log.

Antigravity workspace artifacts are separate from the cache and debug log. To clear that local provider workspace state, remove:

```text
~/.hover-trans-port/antigravity-workspace
```

To remove the native host:

```bash
pnpm native:uninstall
```

To remove extension storage, remove the unpacked extension from `chrome://extensions`.

## Sensitive Content Warning

Do not use HoverTransPort on confidential, regulated, privileged, or third-party content unless you are allowed to send that content through your configured AI CLI provider.
