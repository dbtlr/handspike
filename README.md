# Handspike

## Development

Install [mise](https://mise.jdx.dev) and activate it in your shell, so that the pinned Bun and Node are on your `PATH`. Then:

```sh
mise install     # the pinned Bun and Node
bun install      # dependencies and the git hooks
bun run verify   # format check, lint, type check, and tests
```

`AGENTS.md` lists the other commands and the repository layout.
