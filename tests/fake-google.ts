// Google's OAuth endpoints for installed apps, for tests, following the documented behaviour:
// https://developers.google.com/identity/protocols/oauth2/native-app
// `consent` plays the browser: it checks the authorization URL the way Google would, then
// sends the redirect to the app's loopback listener over real HTTP.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const CLIENT = { clientId: 'desktop-test.apps.googleusercontent.com', clientSecret: 'desktop-test-secret' };
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

type Grant = { challenge: string; redirectUri: string; scope: string };
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

export class FakeGoogle {
  origin = '';
  /** Called with every access token issued, so the fake Drive accepts it. */
  onToken: (token: string) => void = () => {};
  /** Form bodies received, by path. */
  requests: { path: string; form: URLSearchParams }[] = [];
  refreshTokens = new Set<string>();
  /** Every access and refresh token ever issued. */
  issued: string[] = [];
  revoked: string[] = [];
  /** Lifetime of new access tokens, in seconds. */
  expiresIn = 3599;
  /** Holds refresh answers until it resolves. */
  hold: Promise<void> | null = null;
  private faults: { path: string; reply: Reply }[] = [];
  private codes = new Map<string, Grant>();
  private counter = 0;
  private server: Server | null = null;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  /** The next request to `path` gets this answer. */
  fail(path: string, reply: Reply) {
    this.faults.push({ path, reply });
  }

  refreshes(): number {
    return this.requests.filter((r) => r.path === '/token' && r.form.get('grant_type') === 'refresh_token').length;
  }

  /**
   * The user's browser at the authorization URL. Checks it as Google would and returns where
   * the answer goes; `scope` is what the user leaves ticked.
   */
  consent(authUrl: string, scope = DRIVE_SCOPE): { redirectUri: string; state: string; code: string } {
    const url = new URL(authUrl);
    if (url.origin + url.pathname !== 'https://accounts.google.com/o/oauth2/v2/auth') throw new Error('not the auth endpoint');
    const q = url.searchParams;
    if (q.get('client_id') !== CLIENT.clientId) throw new Error('client_id');
    if (q.get('response_type') !== 'code') throw new Error('response_type');
    if (q.get('scope') !== DRIVE_SCOPE) throw new Error('scope');
    if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '')) throw new Error('PKCE');
    const redirectUri = q.get('redirect_uri') ?? '';
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(redirectUri)) throw new Error('redirect_uri');
    const code = `4/code-${++this.counter}`;
    this.codes.set(code, { challenge: q.get('code_challenge')!, redirectUri, scope });
    return { redirectUri, state: q.get('state') ?? '', code };
  }

  private issue(scope: string, refresh: boolean): Record<string, unknown> {
    const access = `ya29.access-${++this.counter}`;
    this.issued.push(access);
    this.onToken(access);
    const body: Record<string, unknown> = { access_token: access, expires_in: this.expiresIn, scope, token_type: 'Bearer' };
    if (refresh) {
      const token = `1//refresh-${++this.counter}`;
      this.refreshTokens.add(token);
      this.issued.push(token);
      body.refresh_token = token;
    }
    return body;
  }

  private async route(path: string, form: URLSearchParams): Promise<Reply> {
    const invalid = (error: string, status = 400): Reply => ({ status, body: { error, error_description: 'Bad Request' } });
    if (path === '/revoke') {
      // Revocation ends the grant for the whole project: every client, every device.
      const token = form.get('token') ?? '';
      if (!this.refreshTokens.has(token)) return invalid('invalid_token');
      this.refreshTokens.clear();
      this.revoked.push(token);
      return { status: 200, body: {} };
    }
    if (path !== '/token') return { status: 404, body: {} };
    if (form.get('client_id') !== CLIENT.clientId || form.get('client_secret') !== CLIENT.clientSecret) {
      return invalid('invalid_client', 401);
    }
    if (form.get('grant_type') === 'authorization_code') {
      const grant = this.codes.get(form.get('code') ?? '');
      // A code works once, with the redirect URI and verifier it was issued for.
      this.codes.delete(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      if (!grant || form.get('redirect_uri') !== grant.redirectUri) return invalid('invalid_grant');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return invalid('invalid_grant');
      if (createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) return invalid('invalid_grant');
      return { status: 200, body: this.issue(grant.scope, true) };
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (this.hold) await this.hold;
      if (!this.refreshTokens.has(form.get('refresh_token') ?? '')) return invalid('invalid_grant');
      return { status: 200, body: this.issue(DRIVE_SCOPE, false) };
    }
    return invalid('unsupported_grant_type');
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = new URL(req.url ?? '/', 'http://fake').pathname;
    const form = new URLSearchParams(
      req.headers['content-type'] === 'application/x-www-form-urlencoded' ? Buffer.concat(chunks).toString('utf8') : '',
    );
    this.requests.push({ path, form });
    const index = this.faults.findIndex((f) => f.path === path);
    const reply = index >= 0 ? this.faults.splice(index, 1)[0].reply : await this.route(path, form);
    res.writeHead(reply.status, { 'Content-Type': 'application/json; charset=utf-8', ...reply.headers });
    res.end(JSON.stringify(reply.body));
  }
}
