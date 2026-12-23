# Contributing

Thanks for helping improve HoverTransPort.

## Current Scope

The unpacked Chrome MV3 extension supports Chrome on macOS, Linux and Windows, plus Aside on macOS. It translates selections, hovered blocks and YouTube caption tracks through the Rust Native Messaging helper. Providers include Codex CLI, Claude CLI, Gemini CLI, OpenCode CLI and Antigravity CLI.

Please open an issue before adding another provider, installer, browser target or distribution channel.

## Development Setup

```bash
pnpm install
pnpm verify
```

For extension development:

```bash
pnpm dev
```

Load the `dist/` folder from `chrome://extensions`.

For native host testing:

```bash
pnpm build
pnpm helper:build:release
pnpm native:install
```

## Verification

Run before opening a pull request:

```bash
pnpm verify
pnpm dev:check
```

The runtime checks exercise the built extension with fake Chrome APIs and local provider fixtures. The development check runs the file watcher against a temporary copy, changes a content-script dependency and validates both builds. These checks do not require a live provider account.

If your change touches native host install behavior, also manually test:

```bash
pnpm native:uninstall
pnpm native:install
```

## Pull Request Expectations

Every pull request should include:

- What changed.
- Why it changed.
- How it was verified.
- Whether requested page text, local cache, provider CLI invocation, or permissions are affected.
- Documentation updates for user-visible behavior.

## Privacy And Security

Do not add browser cookie access, web service session scraping, hidden web UI automation, or token storage.

Do not broaden host permissions without explaining the user benefit and privacy impact.
