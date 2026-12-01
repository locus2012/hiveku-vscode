# Hiveku for VS Code

Native Source Control for coding Hiveku site projects in VS Code.

Connect your Hiveku accounts, open or download site projects under `~/.hiveku/accounts/`, and manage versions, branches, pull requests, and `.env.local` directly from VS Code.

## What this extension does

- **Connect accounts**: Sign in via your browser (`Hiveku: Connect Hiveku`) or paste an API key (`Hiveku: Sign In with API Key`). Keys stay in the OS keychain (`SecretStorage`), never in workspace files.
- **Projects sidebar**: Browse connected accounts and their code site projects. Click a project to open its local folder or download it into `~/.hiveku/accounts/<account>/sites/<site>/`.
- **Shared `~/.hiveku/accounts/` layout**: Automatically reuses account and site folders created by Hiveku Desktop without modifying Desktop's metadata or writing any AI/MCP config files.
- **Native Source Control**:
  - Live local-vs-Hiveku diff (`Changes` view, side-by-side diffs, per-file discard)
  - Save a Version (commit), Push Local Changes (code + CDN assets), Pull Latest, Check for Remote Changes
  - Branches: Create, Switch, Compare, Merge, Move Pending Changes to a Branch (stash), Delete, Prune Storage
  - Native Pull Requests: list, open, review file diffs, resolve conflicts, merge, close, reopen
  - History and rollback: Project History, Go Back to a Version, per-file History / diff / restore
- **Local `.env.local` sync**: Pull development environment variables to `.env.local` (with approval) and push local development edits back to Hiveku.

## What lives in Hiveku Desktop and Web

Account management, marketing operations, CRM, helpdesk, deployments, previews, databases, media libraries, and AI assistant sessions live in the Hiveku Desktop app and web app (`https://app.hiveku.com`). This extension stays focused solely on site-project code editing and version control.
