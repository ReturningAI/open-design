import { createHash } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DesignSystemMutationBusyError,
  createDesignSystemBackup,
  designSystemStateDir,
  recoverDesignSystemTransactions,
  restoreDesignSystemBackup,
  verifyDesignSystemBackup,
  withDesignSystemMutationLock,
} from '../src/design-systems/state-store.js';
import { writeProjectFile } from '../src/projects.js';

type MetadataPair = {
  project: Record<string, unknown>;
  registry: Record<string, unknown>;
};

const DESIGN_SYSTEM_ID = 'user:returning-ai';

async function fileDigest(filePath: string): Promise<string> {
  return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

async function treeManifest(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function visit(dir: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile()) out[relative] = await fileDigest(absolute);
    }
  }
  await visit(root);
  return out;
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
}

async function createFixture(prefix: string): Promise<{
  root: string;
  runtimeDataDir: string;
  workspaceDir: string;
  stateDir: string;
  metadata: MetadataPair;
}> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const runtimeDataDir = path.join(root, 'runtime');
  const workspaceDir = path.join(runtimeDataDir, 'projects', 'ds-returning-ai');
  const stateDir = designSystemStateDir(runtimeDataDir, DESIGN_SYSTEM_ID);
  await mkdir(path.join(workspaceDir, 'nested'), { recursive: true });
  await mkdir(path.join(stateDir, 'published', 'rev-001', 'files'), { recursive: true });
  await mkdir(path.join(stateDir, 'backups', 'legacy-backup'), { recursive: true });
  await mkdir(path.join(stateDir, '.transactions'), { recursive: true });
  await writeFile(path.join(workspaceDir, 'DESIGN.md'), '# ReturningAI\n', 'utf8');
  await writeFile(path.join(workspaceDir, '.hidden'), 'hidden bytes\n', 'utf8');
  await writeFile(path.join(workspaceDir, 'screen.html.artifact.json'), '{"kind":"html"}\n', 'utf8');
  await writeFile(path.join(workspaceDir, 'nested', 'logo.bin'), Buffer.from([0, 255, 17, 34]));
  await writeFile(path.join(stateDir, 'state.json'), `${JSON.stringify({
    schemaVersion: 1,
    designSystemId: DESIGN_SYSTEM_ID,
    ownership: 'external-local',
    source: { kind: 'external-local', canonicalLocator: path.join(root, 'source') },
    ownershipMigration: { status: 'registered', classifiedAt: '2026-07-14T00:00:00.000Z' },
    currentPublishedRevision: 'rev-001',
  }, null, 2)}\n`, 'utf8');
  await writeFile(
    path.join(stateDir, 'workspace-baseline.json'),
    '{"schemaVersion":1,"designSystemId":"user:returning-ai","files":{"DESIGN.md":{"sha256":"baseline","size":14,"mode":420}}}\n',
    'utf8',
  );
  await writeFile(path.join(stateDir, 'current-published.json'), '{"revisionId":"rev-001"}\n', 'utf8');
  await writeFile(path.join(stateDir, 'published', 'rev-001', 'manifest.json'), '{"revisionId":"rev-001"}\n', 'utf8');
  await writeFile(path.join(stateDir, 'published', 'rev-001', 'files', 'DESIGN.md'), '# Published\n', 'utf8');
  await writeFile(path.join(stateDir, 'backups', 'legacy-backup', 'ignored.txt'), 'do not recurse\n', 'utf8');
  await writeFile(path.join(stateDir, '.transactions', 'legacy.json'), '{"phase":"complete"}\n', 'utf8');
  return {
    root,
    runtimeDataDir,
    workspaceDir,
    stateDir,
    metadata: {
      project: { id: 'ds-returning-ai', name: 'ReturningAI', designSystemId: DESIGN_SYSTEM_ID },
      registry: { id: DESIGN_SYSTEM_ID, title: 'ReturningAI', status: 'published' },
    },
  };
}

describe('design-system transactional state store', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('creates and independently verifies a full-byte backup', async () => {
    const fixture = await createFixture('od-state-backup-');
    roots.push(fixture.root);
    const workspaceBefore = await treeManifest(fixture.workspaceDir);

    const backup = await createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-full-byte',
      now: new Date('2026-07-14T01:00:00.000Z'),
    });

    expect(backup).toMatchObject({ id: 'backup-full-byte', verified: true });
    await expect(verifyDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: backup.id,
    })).resolves.toMatchObject({ id: backup.id, verified: true });
    expect(await treeManifest(path.join(backup.dir, 'files'))).toEqual(workspaceBefore);
    expect(await readJson(path.join(backup.dir, 'project.json'))).toEqual(fixture.metadata.project);
    expect(await readJson(path.join(backup.dir, 'registry.json'))).toEqual(fixture.metadata.registry);
    expect(await readFile(path.join(backup.dir, 'state.json'), 'utf8')).toContain('currentPublishedRevision');
    expect(await readFile(path.join(backup.dir, 'workspace-baseline.json'), 'utf8')).toContain('DESIGN.md');
    expect(await readFile(path.join(backup.dir, 'current-published.json'), 'utf8')).toContain('rev-001');
    expect(await readFile(path.join(backup.dir, 'published', 'rev-001', 'files', 'DESIGN.md'), 'utf8')).toBe('# Published\n');
    await expect(readFile(path.join(backup.dir, 'backups', 'legacy-backup', 'ignored.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(backup.dir, '.transactions', 'legacy.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves no final or staging backup when verification fails', async () => {
    const fixture = await createFixture('od-state-backup-fail-');
    roots.push(fixture.root);

    await expect(createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-failed',
      testHooks: {
        beforeVerify: async ({ stagingDir }) => {
          await writeFile(path.join(stagingDir, 'files', 'DESIGN.md'), '# Corrupt\n', 'utf8');
        },
      },
    })).rejects.toThrow(/backup verification/i);

    const entries = await readdir(path.join(fixture.stateDir, 'backups'));
    expect(entries).not.toContain('backup-failed');
    expect(entries.some((entry) => entry.includes('backup-failed') && entry.includes('staging'))).toBe(false);
  });

  it('removes a promoted backup if its final independent verification fails', async () => {
    const fixture = await createFixture('od-state-backup-final-fail-');
    roots.push(fixture.root);

    await expect(createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-final-failed',
      testHooks: {
        afterPromote: async ({ backupDir }) => {
          await writeFile(path.join(backupDir, 'files', 'DESIGN.md'), '# Corrupt after promote\n', 'utf8');
        },
      },
    })).rejects.toThrow(/backup verification/i);

    const entries = await readdir(path.join(fixture.stateDir, 'backups'));
    expect(entries).not.toContain('backup-final-failed');
    expect(entries.some((entry) => entry.includes('backup-final-failed') && entry.includes('staging'))).toBe(false);
  });

  it('fails concurrent mutation attempts with a typed busy error', async () => {
    const fixture = await createFixture('od-state-lock-');
    roots.push(fixture.root);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = withDesignSystemMutationLock(
      fixture.runtimeDataDir,
      DESIGN_SYSTEM_ID,
      async () => held,
    );

    await expect(withDesignSystemMutationLock(
      fixture.runtimeDataDir,
      DESIGN_SYSTEM_ID,
      async () => 'should-not-run',
    )).rejects.toMatchObject({
      name: DesignSystemMutationBusyError.name,
      code: 'DESIGN_SYSTEM_BUSY',
      status: 409,
    });

    release();
    await first;
    await expect(withDesignSystemMutationLock(
      fixture.runtimeDataDir,
      DESIGN_SYSTEM_ID,
      async () => 'released',
    )).resolves.toBe('released');
  });

  it('blocks an editor write while a design-system transaction owns the lock', async () => {
    const fixture = await createFixture('od-state-editor-lock-');
    roots.push(fixture.root);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const transaction = withDesignSystemMutationLock(
      fixture.runtimeDataDir,
      DESIGN_SYSTEM_ID,
      async () => held,
    );

    await expect(writeProjectFile(
      path.join(fixture.runtimeDataDir, 'projects'),
      'ds-returning-ai',
      'DESIGN.md',
      '# Editor overwrite\n',
      {},
      { importedFrom: 'design-system', sourceFileName: DESIGN_SYSTEM_ID },
    )).rejects.toMatchObject({ code: 'DESIGN_SYSTEM_BUSY', status: 409 });
    expect(await readFile(path.join(fixture.workspaceDir, 'DESIGN.md'), 'utf8')).toBe('# ReturningAI\n');

    release();
    await transaction;
  });

  it('restores workspace bytes, state, publication, and metadata together', async () => {
    const fixture = await createFixture('od-state-restore-');
    roots.push(fixture.root);
    const before = await treeManifest(fixture.workspaceDir);
    const backup = await createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-restore',
    });
    await writeFile(path.join(fixture.workspaceDir, 'DESIGN.md'), '# Mutated\n', 'utf8');
    await writeFile(path.join(fixture.workspaceDir, 'new.txt'), 'new\n', 'utf8');
    await writeFile(path.join(fixture.stateDir, 'state.json'), '{"mutated":true}\n', 'utf8');
    await writeFile(path.join(fixture.stateDir, 'workspace-baseline.json'), '{"mutated":true}\n', 'utf8');
    await writeFile(path.join(fixture.stateDir, 'current-published.json'), '{"revisionId":"rev-mutated"}\n', 'utf8');
    let metadata: MetadataPair = {
      project: { id: 'ds-returning-ai', name: 'Mutated' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
    };

    const restored = await restoreDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      backupId: backup.id,
      commitMetadata: (next) => { metadata = next; },
      readMetadata: () => metadata,
    });

    expect(restored).toMatchObject({ backupId: backup.id, restored: true, verified: true });
    expect(await treeManifest(fixture.workspaceDir)).toEqual(before);
    expect(await readJson(path.join(fixture.stateDir, 'state.json'))).toMatchObject({
      designSystemId: DESIGN_SYSTEM_ID,
      currentPublishedRevision: 'rev-001',
    });
    expect(await readJson(path.join(fixture.stateDir, 'workspace-baseline.json'))).toMatchObject({
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(await readJson(path.join(fixture.stateDir, 'current-published.json'))).toEqual({ revisionId: 'rev-001' });
    expect(metadata).toEqual(fixture.metadata);
  });

  it('rolls filesystem state back when the metadata transaction fails', async () => {
    const fixture = await createFixture('od-state-restore-db-fail-');
    roots.push(fixture.root);
    const backup = await createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-db-fail',
    });
    await writeFile(path.join(fixture.workspaceDir, 'DESIGN.md'), '# Keep mutated\n', 'utf8');
    await writeFile(path.join(fixture.stateDir, 'state.json'), '{"keep":"mutated"}\n', 'utf8');
    await writeFile(path.join(fixture.stateDir, 'workspace-baseline.json'), '{"keep":"mutated-baseline"}\n', 'utf8');
    const mutatedWorkspace = await treeManifest(fixture.workspaceDir);
    const metadata: MetadataPair = {
      project: { id: 'ds-returning-ai', name: 'Keep mutated' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
    };

    await expect(restoreDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      backupId: backup.id,
      commitMetadata: () => { throw new Error('database commit failed'); },
      readMetadata: () => metadata,
    })).rejects.toThrow(/database commit failed/i);

    expect(await treeManifest(fixture.workspaceDir)).toEqual(mutatedWorkspace);
    expect(await readJson(path.join(fixture.stateDir, 'state.json'))).toEqual({ keep: 'mutated' });
    expect(await readJson(path.join(fixture.stateDir, 'workspace-baseline.json'))).toEqual({ keep: 'mutated-baseline' });
  });

  it('rolls back a partially completed filesystem swap before metadata is touched', async () => {
    const fixture = await createFixture('od-state-restore-swap-fail-');
    roots.push(fixture.root);
    const backup = await createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-swap-fail',
    });
    await writeFile(path.join(fixture.workspaceDir, 'DESIGN.md'), '# Keep partial-swap mutation\n', 'utf8');
    await writeFile(path.join(fixture.stateDir, 'state.json'), '{"keep":"partial-swap"}\n', 'utf8');
    const mutatedWorkspace = await treeManifest(fixture.workspaceDir);
    const metadata: MetadataPair = {
      project: { id: 'ds-returning-ai', name: 'Keep partial-swap mutation' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
    };

    await expect(restoreDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      backupId: backup.id,
      commitMetadata: () => { throw new Error('metadata must not be touched'); },
      readMetadata: () => metadata,
      testHooks: {
        beforeSwapPath: (kind) => {
          if (kind === 'state') throw new Error('injected state swap failure');
        },
      },
    })).rejects.toThrow(/injected state swap failure/i);

    expect(await treeManifest(fixture.workspaceDir)).toEqual(mutatedWorkspace);
    expect(await readJson(path.join(fixture.stateDir, 'state.json'))).toEqual({ keep: 'partial-swap' });
    expect(metadata).toEqual({
      project: { id: 'ds-returning-ai', name: 'Keep partial-swap mutation' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
    });
  });

  it.each([
    ['prepared', 'rollback'],
    ['filesystem-swapped', 'rollback'],
    ['database-committed', 'complete'],
    ['complete', 'complete'],
  ] as const)('recovers an interruption after %s by choosing %s', async (phase, expectedAction) => {
    const fixture = await createFixture(`od-state-recovery-${phase}-`);
    roots.push(fixture.root);
    const backup = await createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: `backup-${phase}`,
    });
    await writeFile(path.join(fixture.workspaceDir, 'DESIGN.md'), '# Pre-restore mutation\n', 'utf8');
    const mutated = await treeManifest(fixture.workspaceDir);
    let metadata: MetadataPair = {
      project: { id: 'ds-returning-ai', name: 'Pre-restore mutation' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
    };

    await expect(restoreDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      backupId: backup.id,
      commitMetadata: (next) => { metadata = next; },
      readMetadata: () => metadata,
      testHooks: {
        afterPhase: (current) => {
          if (current === phase) {
            const error = new Error(`simulated interruption after ${phase}`) as Error & { simulateInterruption?: boolean };
            error.simulateInterruption = true;
            throw error;
          }
        },
      },
    })).rejects.toThrow(`simulated interruption after ${phase}`);

    const recovery = await recoverDesignSystemTransactions({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      commitMetadata: (next) => { metadata = next; },
      readMetadata: () => metadata,
    });

    expect(recovery).toEqual([expect.objectContaining({ action: expectedAction })]);
    if (expectedAction === 'complete') {
      expect(await treeManifest(fixture.workspaceDir)).toEqual(await treeManifest(path.join(backup.dir, 'files')));
      expect(metadata).toEqual(fixture.metadata);
    } else {
      expect(await treeManifest(fixture.workspaceDir)).toEqual(mutated);
    }
    expect(await readdir(path.join(fixture.stateDir, '.transactions'))).toEqual(['legacy.json']);
  });

  it('rejects a recovery marker whose persisted paths escape the expected transaction layout', async () => {
    const fixture = await createFixture('od-state-recovery-path-tamper-');
    roots.push(fixture.root);
    const backup = await createDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      project: fixture.metadata.project,
      registry: fixture.metadata.registry,
      backupId: 'backup-path-tamper',
    });
    const metadata = fixture.metadata;
    await expect(restoreDesignSystemBackup({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      backupId: backup.id,
      commitMetadata: () => undefined,
      readMetadata: () => metadata,
      testHooks: {
        afterPhase: (phase) => {
          if (phase === 'prepared') {
            const error = new Error('simulated interruption after prepared') as Error & {
              simulateInterruption?: boolean;
            };
            error.simulateInterruption = true;
            throw error;
          }
        },
      },
    })).rejects.toThrow(/simulated interruption/i);

    const transactionsDir = path.join(fixture.stateDir, '.transactions');
    const markerName = (await readdir(transactionsDir)).find((name) => name.startsWith('restore-'));
    if (!markerName) throw new Error('expected restore transaction marker');
    const markerPath = path.join(transactionsDir, markerName);
    const marker = await readJson(markerPath) as Record<string, any>;
    const victim = path.join(fixture.root, 'must-not-move');
    await writeFile(victim, 'preserve me\n', 'utf8');
    marker.paths.workspacePrevious = victim;
    await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');

    await expect(recoverDesignSystemTransactions({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      commitMetadata: () => undefined,
      readMetadata: () => metadata,
    })).rejects.toThrow(/transaction marker path mismatch/i);
    await expect(readFile(victim, 'utf8')).resolves.toBe('preserve me\n');
    await expect(readFile(path.join(fixture.workspaceDir, 'DESIGN.md'), 'utf8')).resolves.toBe('# ReturningAI\n');
  });

  it('fails startup recovery closed on a malformed restore marker', async () => {
    const fixture = await createFixture('od-state-recovery-malformed-');
    roots.push(fixture.root);
    await writeFile(
      path.join(fixture.stateDir, '.transactions', 'restore-malformed.json'),
      '{"phase":"prepared"}\n',
      'utf8',
    );

    await expect(recoverDesignSystemTransactions({
      runtimeDataDir: fixture.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: fixture.workspaceDir,
      commitMetadata: () => undefined,
      readMetadata: () => fixture.metadata,
    })).rejects.toThrow(/startup recovery blocked.*restore-malformed/iu);
    await expect(readFile(path.join(fixture.workspaceDir, 'DESIGN.md'), 'utf8')).resolves.toBe('# ReturningAI\n');
  });

  it('retains the latest verified backups plus any backup referenced by an incomplete transaction', async () => {
    const fixture = await createFixture('od-state-retention-');
    roots.push(fixture.root);
    const backupIds: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const id = `backup-${String(index).padStart(2, '0')}`;
      backupIds.push(id);
      await createDesignSystemBackup({
        runtimeDataDir: fixture.runtimeDataDir,
        designSystemId: DESIGN_SYSTEM_ID,
        workspaceDir: fixture.workspaceDir,
        project: fixture.metadata.project,
        registry: fixture.metadata.registry,
        backupId: id,
        now: new Date(Date.UTC(2026, 6, 14, 2, index)),
        retention: 10,
      });
      if (index === 0) {
        await writeFile(
          path.join(fixture.stateDir, '.transactions', 'hold-oldest.json'),
          `${JSON.stringify({
            schemaVersion: 1,
            transactionId: 'hold-oldest',
            designSystemId: DESIGN_SYSTEM_ID,
            backupId: id,
            phase: 'prepared',
          })}\n`,
          'utf8',
        );
      }
    }

    const retained = (await readdir(path.join(fixture.stateDir, 'backups')))
      .filter((entry) => entry.startsWith('backup-'))
      .sort();
    expect(retained).toEqual([backupIds[0], ...backupIds.slice(-10)]);
  });
});
