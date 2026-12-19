# Wisdom Fleet

Part of [Wisdom](https://github.com/wisdomlayer/wisdom). Work in progress.

## Setup

This project's coding-agent sessions (Claude Code, Codex, Pi) are recorded with Wisdom.
To set up the same on your machine, install Wisdom and connect it in this folder;
it writes the local hook settings, which git ignores:

- `.claude/settings.local.json`, `.codex/hooks.json`, `.pi/settings.json`
- `wisdom.yaml` and the `.wisdom/` recordings

The `wisdom-ledger` skill in `.claude/skills/` and `.agents/skills/` teaches agents
how to read those recorded sessions.
