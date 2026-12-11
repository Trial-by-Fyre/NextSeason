# Claude repository instructions

@AGENTS.md

## Claude Code integrations

- **GitHub:** Prefer the GitHub MCP connector over the `gh` CLI for reading and managing Issues. The connector cannot retrieve issue artifacts; say so when they may contain needed context.
- **Cloudflare:** Use the authorized Cloudflare connector for infrastructure inspection. Do not authenticate the Cloudflare plugin's own MCP server; it duplicates the connector. Use the installed Cloudflare skills where applicable.
- Do not use the `finish-session` skill. Close implementation work with the summary described in AGENTS.md.
