import { execFile } from 'node:child_process';
import http from 'node:http';
import { dirname, resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileP = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = pathResolve(__dirname, '..');
const REPO_ROOT = pathResolve(__dirname, '../../..');
const CLI_SRC = pathResolve(__dirname, '../src/cli.ts');
const TSX_CLI = pathResolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');

type CapturedRequest = { method: string; url: string; body: string };
let server: http.Server | null = null;

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function startStub(handler: (request: CapturedRequest) => { status?: number; body: unknown }) {
  const requests: CapturedRequest[] = [];
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const request = { method: req.method ?? '', url: req.url ?? '', body: raw };
      requests.push(request);
      const response = handler(request);
      res.statusCode = response.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(response.body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub has no address');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

async function runCli(args: string[]) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [TSX_CLI, CLI_SRC, ...args], {
      cwd: DAEMON_ROOT,
      env,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

describe('od design-systems lifecycle CLI', () => {
  it('defaults sync to dry-run and exits 2 with exact conflict JSON', async () => {
    const stub = await startStub(() => ({
      body: {
        applied: false,
        status: { sync: { status: 'diverged', conflicts: ['DESIGN.md', 'tokens.css'] } },
      },
    }));
    const result = await runCli([
      'design-systems', 'sync', 'user:fixture', '--json', '--daemon-url', stub.baseUrl,
    ]);

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout).status.sync.conflicts).toEqual(['DESIGN.md', 'tokens.css']);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({
      method: 'POST',
      url: '/api/design-systems/user%3Afixture/refresh',
    });
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ apply: false });
  });

  it('maps apply, conflict replacement, and publish to the matching write routes', async () => {
    const stub = await startStub((request) => request.url.endsWith('/publish')
      ? {
          status: 201,
          body: {
            published: {
              revisionId: 'revision-one',
              publishedPackageDigest: 'a'.repeat(64),
              promptContextDigest: 'b'.repeat(64),
            },
          },
        }
      : { body: { applied: true, status: { sync: { status: 'clean', conflicts: [] } } } });
    const synced = await runCli([
      'design-systems', 'sync', 'user:fixture', '--apply', '--replace-conflicts', '--json',
      '--daemon-url', stub.baseUrl,
    ]);
    const published = await runCli([
      'design-systems', 'publish', 'user:fixture', '--json', '--daemon-url', stub.baseUrl,
    ]);

    expect(synced.code).toBe(0);
    expect(published.code).toBe(0);
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ apply: true, replaceConflicts: true });
    expect(stub.requests[1]).toMatchObject({
      method: 'POST',
      url: '/api/design-systems/user%3Afixture/publish',
    });
  });

  it('lists backups and requires explicit confirmation before restore', async () => {
    const stub = await startStub((request) => request.url.endsWith('/backups')
      ? { body: { backups: [{ id: 'backup-one', createdAt: '2026-07-14T00:00:00.000Z' }] } }
      : { body: { restored: { backupId: 'backup-one', restored: true, verified: true } } });
    const listed = await runCli([
      'design-systems', 'backups', 'user:fixture', '--json', '--daemon-url', stub.baseUrl,
    ]);
    const rejected = await runCli([
      'design-systems', 'restore', 'user:fixture', 'backup-one', '--daemon-url', stub.baseUrl,
    ]);
    const restored = await runCli([
      'design-systems', 'restore', 'user:fixture', 'backup-one', '--confirm', '--json',
      '--daemon-url', stub.baseUrl,
    ]);

    expect(listed.code).toBe(0);
    expect(rejected.code).toBe(2);
    expect(restored.code).toBe(0);
    expect(stub.requests).toHaveLength(2);
    expect(stub.requests[1]).toMatchObject({
      method: 'POST',
      url: '/api/design-systems/user%3Afixture/restore',
    });
    expect(JSON.parse(stub.requests[1]!.body)).toEqual({ backupId: 'backup-one', confirm: true });
  });
});
