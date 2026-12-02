/**
 * "Connect Hiveku" flow. Opens the Hiveku consent page in the browser where the
 * (already-logged-in) user chooses accounts; Hiveku redirects back via a
 * vscode:// deep link with a one-time code, which we exchange server-side for
 * the per-account keys. No manual key paste.
 */

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { AccountStore } from './accounts';
import { hivekuUserAgent } from './hivekuUserAgent';

interface ExchangeResponse {
  accounts: Array<{ account_id: string; account_name: string; api_key: string }>;
  connected_as?: string;
}

export function editorDisplayName(uriScheme?: string): string {
  switch ((uriScheme ?? '').trim().toLowerCase()) {
    case 'cursor':
      return 'Cursor';
    case 'windsurf':
      return 'Windsurf';
    case 'vscodium':
      return 'VSCodium';
    case 'vscode-insiders':
      return 'VS Code Insiders';
    default:
      return 'VS Code';
  }
}

export class ConnectFlow {
  private static readonly STATE_KEY = 'hiveku.connect.pendingState';
  private static readonly STATE_TTL_MS = 15 * 60 * 1000;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly accounts: AccountStore,
    private readonly appUrl: () => string,
    private readonly onConnected: (newAccountIds: string[]) => void,
  ) {}

  register(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      vscode.window.registerUriHandler({ handleUri: (uri) => this.handleUri(uri) }),
    );
  }

  /** Open the consent page in the browser. */
  async start(): Promise<void> {
    const state = crypto.randomBytes(16).toString('hex');
    await this.ctx.globalState.update(ConnectFlow.STATE_KEY, { state, at: Date.now() });
    const redirect = `${vscode.env.uriScheme}://hiveku.hiveku-vscode/auth`;
    const MAX_CONNECTED_PARAM_CHARS = 1500;
    const ids: string[] = [];
    let budget = MAX_CONNECTED_PARAM_CHARS;
    for (const a of this.accounts.list()) {
      const cost = a.accountId.length + 3;
      if (cost > budget) break;
      budget -= cost;
      ids.push(a.accountId);
    }
    const url =
      `${this.appUrl().replace(/\/+$/, '')}/connect/vscode` +
      `?state=${encodeURIComponent(state)}&redirect=${encodeURIComponent(redirect)}` +
      (ids.length ? `&connected=${encodeURIComponent(ids.join(','))}` : '');
    await vscode.env.openExternal(vscode.Uri.parse(url));
    const editor = editorDisplayName(vscode.env.uriScheme);
    vscode.window.showInformationMessage(
      `Continue in your browser to choose your Hiveku accounts, then return to ${editor}.`,
    );
  }

  private async handleUri(uri: vscode.Uri): Promise<void> {
    if (uri.path !== '/auth') return;
    const params = new URLSearchParams(uri.query);
    const code = params.get('code');
    const state = params.get('state');
    if (!code) {
      vscode.window.showErrorMessage('Hiveku connect: missing code.');
      return;
    }
    const saved = this.ctx.globalState.get<{ state: string; at: number }>(ConnectFlow.STATE_KEY);
    const expired = saved ? Date.now() - saved.at > ConnectFlow.STATE_TTL_MS : false;
    if (!state || !saved || expired || state !== saved.state) {
      vscode.window.showErrorMessage(
        expired
          ? 'Hiveku connect: that link expired (15 min). Run "Hiveku: Connect Hiveku" again.'
          : 'Hiveku connect: this window did not start that connect request. Run "Hiveku: Connect Hiveku" again from the window you want the accounts in.',
      );
      return;
    }
    await this.ctx.globalState.update(ConnectFlow.STATE_KEY, undefined);

    try {
      const data = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Finishing Hiveku connection…' },
        async (): Promise<ExchangeResponse> => {
          const res = await fetch(`${this.appUrl().replace(/\/+$/, '')}/api/connect/vscode/exchange`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': hivekuUserAgent() },
            body: JSON.stringify({ code }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`exchange HTTP ${res.status}: ${text.slice(0, 200)}`);
          }
          return (await res.json()) as ExchangeResponse;
        },
      );

      // via 'connect': the exchange makes each key for the person signed in to the browser, so only these keys'
      // refusals may remove an account from this computer (offboarding O8a, AccountStore.keyCameFromConnect).
      const incoming = (data.accounts ?? []).map((a) => ({
        accountId: a.account_id,
        label: a.account_name || a.account_id,
        key: a.api_key,
        via: 'connect' as const,
      }));
      const newIds = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Storing Hiveku account keys…' },
        (progress) =>
          this.accounts.addAccounts(incoming, data.connected_as, (done, total) =>
            progress.report({ message: `${done} of ${total}` }),
          ),
      );
      const refreshed = (data.accounts?.length ?? 0) - newIds.length;
      const msg = newIds.length
        ? `Connected ${newIds.length} new Hiveku account(s)${refreshed > 0 ? ` (keys refreshed for ${refreshed} existing)` : ''}.`
        : `Keys refreshed for ${data.accounts?.length ?? 0} already-connected account(s).`;
      const NEXT = 'Download a Project';
      void vscode.window
        .showInformationMessage(
          newIds.length ? `${msg} Select a site project in the Hiveku sidebar to download or open it.` : msg,
          ...(newIds.length ? [NEXT] : []),
        )
        .then((choice) => {
          if (choice === NEXT) void vscode.commands.executeCommand('hiveku.cloneProject');
        });
      this.onConnected(newIds);
    } catch (err) {
      vscode.window.showErrorMessage(`Hiveku connect failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
