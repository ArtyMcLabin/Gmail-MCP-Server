# Client configuration

[Back to README](../README.md)

To use this MCP server with [Claude Code](https://docs.anthropic.com/en/docs/claude-code), add it to your MCP settings.

## Read-Only Configuration (Recommended for Safe Browsing)

First, authenticate with read-only scope:

```bash
node dist/index.js auth --scopes=gmail.readonly
```

Then add to your Claude Code MCP settings (`~/.claude/mcp_settings.json` or project-level `.mcp.json`):

```json
{
  "mcpServers": {
    "gmail": {
      "command": "npx",
      "args": ["/absolute/path/to/Gmail-MCP-Server/dist/index.js"]
    }
  }
}
```

With read-only scopes, only these 4 tools will be available to Claude:
- `read_email` - Read email content
- `search_emails` - Search your inbox
- `list_email_labels` - List available labels
- `download_attachment` - Download attachments

## Full Access Configuration

For full Gmail management capabilities:

```bash
node dist/index.js auth --scopes=gmail.modify,gmail.settings.basic
```

```json
{
  "mcpServers": {
    "gmail": {
      "command": "npx",
      "args": ["/absolute/path/to/Gmail-MCP-Server/dist/index.js"]
    }
  }
}
```

This enables all 23 tools including sending emails, managing labels, creating filters, reply-all, thread operations, phishing reports, and batch operations.

## Running multiple instances (tool-name prefix)

Some MCP clients dedupe tool entries by their base name across servers, which makes it impossible to run two instances of this server side-by-side (e.g. one for a personal account and one for a shared inbox) - only one instance's tools surface, even though both servers report as connected.

The server accepts an optional `--tool-prefix=<value>` CLI flag (or `GMAIL_MCP_TOOL_PREFIX` env var) that is prepended to every tool name at registration. Default is empty (fully backward-compatible).

Example: register two instances with distinct prefixes in Claude Code:

```bash
# Personal account
claude mcp add gmail-personal -s user \
  -e GMAIL_CREDENTIALS_PATH=$HOME/.gmail-mcp/credentials-personal.json \
  -- node /absolute/path/to/Gmail-MCP-Server/dist/index.js --tool-prefix=personal_

# Shared inbox
claude mcp add gmail-info -s user \
  -- node /absolute/path/to/Gmail-MCP-Server/dist/index.js --tool-prefix=info_
```

Tools then surface as `mcp__gmail-personal__personal_search_emails`, `mcp__gmail-info__info_search_emails`, etc. - distinct at every layer. The dispatch handler strips the prefix and looks up the resolved name via `getToolByName`; only strips when the result is a known tool (so a prefix value that overlaps a real tool name cannot cause silent mis-dispatch).

The `auth` subcommand runs before the server starts and is unaffected - invoke it without `--tool-prefix`.

## Checking token health: the `doctor` subcommand

`doctor` diagnoses the stored OAuth tokens without starting the server or opening a browser. It verifies the credentials and keys files exist, that a refresh token is stored, and exchanges the refresh grant with Google to confirm the account is still authorized. Exit code `0` means healthy, `1` means the account needs a browser re-consent (scriptable for cron checks):

```bash
npx @artymclabin/gmail-mcp doctor

# per-account, matching how the server was configured
GMAIL_CREDENTIALS_PATH=$HOME/.gmail-mcp/credentials-personal.json \
GMAIL_OAUTH_PATH=$HOME/.gmail-mcp/gcp-oauth.keys.json \
npx @artymclabin/gmail-mcp doctor
```

Why a refresh token can die even though the server never restarted: unverified OAuth apps get seven-day refresh tokens, and password changes or manual revocations kill them sooner. When `doctor` reports `invalid_grant`, re-run `auth` to re-consent. You don't need to restart the MCP clients: when Google rejects the refresh token a running server holds, the server reads the new one from the credentials file and retries. A server that is already failing with `invalid_grant` recovers on its next tool call; after a manual revocation, a server can keep failing until its cached access token expires (up to an hour). Restart the clients when the re-auth changed something a running server read at startup:

- **a different Google account** - until the restart, the server keeps working on the old mailbox for as long as Google accepts the old token
- **a different OAuth client** (new `gcp-oauth.keys.json`) - refresh tokens only work with the client that issued them
- **`--scopes`** - a running server keeps the tool list it built from the scopes it read

The `auth` callback also listens on every loopback stack (`127.0.0.1` and `::1`). Browsers resolve `localhost` to `::1` first, so a `127.0.0.1`-only listener silently loses the consent redirect to whichever process owns `[::1]:3000`; `auth` now warns loudly when a stack is busy and names the `lsof` command to find the blocker.
