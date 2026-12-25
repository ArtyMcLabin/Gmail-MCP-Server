![Gmail MCP Server](assets/banner.jpg)

# Gmail MCP Server (Actively Maintained Fork)

A Model Context Protocol (MCP) server for Gmail integration in Claude Desktop with auto authentication support. This server enables AI assistants to manage Gmail through natural language interactions.

[![CI](https://github.com/ArtyMcLabin/Gmail-MCP-Server/actions/workflows/ci.yml/badge.svg)](https://github.com/ArtyMcLabin/Gmail-MCP-Server/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@artymclabin/gmail-mcp)](https://www.npmjs.com/package/@artymclabin/gmail-mcp) ![](https://badge.mcpx.dev?type=server 'MCP Server')

[![Star History Chart](https://api.star-history.com/svg?repos=ArtyMcLabin/Gmail-MCP-Server&type=Date)](https://star-history.com/#ArtyMcLabin/Gmail-MCP-Server&Date)

**Installation:** `npx @artymclabin/gmail-mcp auth` - or just tell your Claude to install the MCP from this repo (`https://github.com/ArtyMcLabin/Gmail-MCP-Server`) and let it set up. Prefer manual steps? See [Quick start](#quick-start).

Also on the [official MCP Registry](https://registry.modelcontextprotocol.io) (`io.github.ArtyMcLabin/Gmail-MCP-Server`) and [Smithery](https://smithery.ai/servers/rawceo/gmail-mcp).

> **This is an actively maintained fork of [GongRzhe/Gmail-MCP-Server](https://github.com/GongRzhe/Gmail-MCP-Server).**
>
> The original repository has been unmaintained since August 2025 - 7+ months with zero maintainer activity and 72+ unmerged pull requests. I use this MCP server daily as part of my Claude Code workflow and depend on it working correctly, so I picked it up.
>
> **Pull requests are welcome.** If you've been sitting on fixes or features with nowhere to submit them, this is the place.

## Highlights

- **Send, draft, reply, reply-all, forward** with attachments, HTML and correct threading
- **Search and read** single emails or whole threads, and save emails and attachments to disk
- **Organize** with labels, filters and batch operations
- **Send-as aliases** for mailboxes with several identities
- **Least-privilege OAuth** - pick the scopes, and only the matching tools are exposed
- **Safer tools** - MCP annotations on every tool, permanent delete is opt-in

Full list, with the contributor behind each change: [What this fork adds](docs/fork-additions.md).

## Quick start

1. Install Node.js 20 or later, then create a Google Cloud OAuth client with the Gmail API enabled and save its JSON as `~/.gmail-mcp/gcp-oauth.keys.json` ([step by step](docs/installation.md#setting-up-google-cloud-credentials)).
2. Sign in: `npx @artymclabin/gmail-mcp auth`. Add `--scopes=gmail.readonly` for read-only access.
3. Add the server to your MCP client:

```json
{
  "mcpServers": {
    "gmail": {
      "command": "npx",
      "args": ["-y", "@artymclabin/gmail-mcp"]
    }
  }
}
```

## Documentation

| Guide | What is inside |
|-------|----------------|
| [Installation & Authentication](docs/installation.md) | From source, Google Cloud credentials, Docker, Cloud Server Authentication, OAuth scopes |
| [Client configuration](docs/configuration.md) | Claude Code setup, read-only and full access, several accounts side by side, the `doctor` token check |
| [Tools reference](docs/tools.md) | Every tool with parameters and examples |
| [Filters and search](docs/filters-and-search.md) | Filter criteria, templates, Gmail search operators |
| [Troubleshooting](docs/troubleshooting.md) | Common errors and fixes |
| [Development](docs/development.md) | Branch workflow, CI rules, evals |

## Philosophy

This fork is **lean and pragmatic**. It's a local stdio MCP server - you run it on your own machine, and your LLM client already has shell + filesystem access. So the threat model is "don't leak credentials to third parties, don't break the Gmail surface" - not "defend a hosted multi-tenant service". I keep dependencies minimal. I use this daily in my own Claude Code workflow - if I wouldn't run it or maintain it myself, it doesn't go in.

There's a downstream fork that took this in the **maximalist** direction. I'm not affiliated with its maintainer and I don't track its security or features - use it at your own risk: **[klodr/gmail-mcp](https://github.com/klodr/gmail-mcp)**. If that's the philosophy you want, go check it out. PRs welcome here as always.

## Security Notes

- OAuth credentials are stored securely in your local environment (`~/.gmail-mcp/`)
- The server uses offline access to maintain persistent authentication
- Never share or commit your credentials to version control
- Regularly review and revoke unused access in your Google Account settings
- Credentials are stored globally but are only accessible by the current user
- **Attachment files are processed locally and never stored permanently by the server**

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request. Open it against `experimental`, not `main`: see the [branch workflow](docs/development.md#branch-workflow).

## License

MIT

## Support

If you encounter any issues or have questions, please [file an issue](https://github.com/ArtyMcLabin/Gmail-MCP-Server/issues).
