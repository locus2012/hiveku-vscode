# Hiveku for VS Code & Cursor

Native Source Control for coding Hiveku site projects in VS Code, Cursor, Windsurf, and VSCodium.

Connect your Hiveku accounts, open or download site projects under `~/.hiveku/accounts/`, and manage versions, branches, pull requests, and `.env.local` directly from your editor.

## Install

- **VS Code (Visual Studio Marketplace):** `code --install-extension hiveku.hiveku-vscode`
- **Cursor / Windsurf / VSCodium (Open VSX):** `cursor --install-extension hiveku.hiveku-vscode`

## What this extension does

- **Connect accounts**: Sign in via your browser (`Hiveku: Connect Hiveku`) or paste an API key (`Hiveku: Sign In with API Key`). Keys stay in the OS keychain (`SecretStorage`), never in workspace files.
- **Projects sidebar**: Browse connected accounts and their code site projects. Click a project to open its local folder or download it into `~/.hiveku/accounts/<account>/sites/<site>/`.
- **Shared `~/.hiveku/accounts/` layout**: Automatically reuses account and site folders created by Hiveku Desktop without modifying Desktop's metadata or writing any AI/MCP config files.
- **Native Source Control & GitHub-like Git views**:
  - **Inline editor gutter diffs (`quickDiffProvider`)** with click-to-peek inline diffs and hunk revert on every tracked file (updates live when you save a version, pull, or switch branches)
  - **File Explorer, Editor Tab & SCM status badges (`M` / `A` / `D`)** with collapsed folder indicators
  - **Changes view**: live local-vs-Hiveku diff, side-by-side diffs, per-file discard, Save a Version (commit), Push Local Changes (code + CDN assets), Pull Latest, and Check for Remote Changes
  - **Branches sidebar**: browse branches with ahead/behind counts, expand any branch to inspect changed files with click-to-diff, and switch, compare, create PRs, merge, or delete inline
  - **Pull Requests sidebar**: browse Open and Closed pull requests with status, conflict, and check badges, expand any PR to inspect checks and changed files with side-by-side diffs, and merge, resolve conflicts, checkout branch, close, reopen, or open in Hiveku
  - **History sidebar**: browse saved versions with pagination and inline **Go Back to This Version**, plus per-file History / diff / restore (`main`)
- **Local `.env.local` sync**: Pull development environment variables to `.env.local` (with approval) and push local development edits back to Hiveku.

## What lives in Hiveku Desktop and Web

Account management, marketing operations, CRM, helpdesk, deployments, previews, databases, media libraries, and AI assistant sessions live in the Hiveku Desktop app and web app (`https://app.hiveku.com`). This extension stays focused solely on site-project code editing and version control.
