import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  migrateLegacyPublishedDesignSystem,
  publishDesignSystemDraft,
  readPublishedDesignSystemMigration,
  resolvePublishedDesignSystemSnapshot,
} from '../src/design-systems/published-snapshot.js';
import { registerDesignSystemOwnership } from '../src/design-systems/state-store.js';

const DESIGN_SYSTEM_ID = 'user:published-fixture';

type SnapshotFileEntry = {
  path: string;
  sha256: string;
  size: number;
  mode: number;
};

function packageDigest(files: SnapshotFileEntry[]): string {
  const hash = createHash('sha256');
  for (const entry of files) {
    hash
      .update(entry.path)
      .update('\0')
      .update(entry.sha256)
      .update('\0')
      .update(String(entry.size))
      .update('\0')
      .update(String(entry.mode))
      .update('\n');
  }
  return hash.digest('hex');
}

async function fixture(prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const runtimeDataDir = path.join(root, 'runtime');
  const sourceDir = path.join(root, 'source');
  const workspaceDir = path.join(runtimeDataDir, 'projects', 'ds-published-fixture');
  await mkdir(path.join(sourceDir, 'assets'), { recursive: true });
  await mkdir(path.join(workspaceDir, 'assets'), { recursive: true });
  const manifest = JSON.stringify({
    schemaVersion: 'od-design-system-project/v1',
    id: 'published-fixture',
    name: 'Published Fixture',
    category: 'Custom',
    files: { design: 'DESIGN.md', tokens: 'tokens.css' },
    assetsDir: 'assets',
  });
  for (const dir of [sourceDir, workspaceDir]) {
    await writeFile(path.join(dir, 'manifest.json'), manifest);
    await writeFile(path.join(dir, 'tokens.css'), ':root { --brand: #112233; }\n');
    await writeFile(path.join(dir, 'assets', 'logo.bin'), Buffer.from([0, 255, 17, 34]));
  }
  await writeFile(path.join(sourceDir, 'DESIGN.md'), '# Source body\n');
  await writeFile(path.join(workspaceDir, 'DESIGN.md'), '# Draft body\n');
  await registerDesignSystemOwnership({
    runtimeDataDir,
    designSystemId: DESIGN_SYSTEM_ID,
    ownership: 'external-local',
    canonicalLocator: sourceDir,
    draftProjectId: 'ds-published-fixture',
  });
  return { root, runtimeDataDir, sourceDir, workspaceDir };
}

describe('verified design-system publication', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('publishes immutable draft bytes with independently verified package and prompt digests', async () => {
    const setup = await fixture('od-published-draft-');
    roots.push(setup.root);
    const published = await publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
      syncPlan: { status: 'workspace-ahead', conflicts: [] },
      revisionId: 'revision-one',
    });

    expect(published.status).toBe('published');
    expect(published.publishedPackageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(published.promptContextDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(published.publishedPackageDigest).not.toBe(published.promptContextDigest);
    const resolved = await resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(resolved?.manifest.revisionId).toBe('revision-one');
    expect(resolved?.prompt.body).toBe('# Draft body\n');
    expect(resolved?.prompt.tokensCss).toContain('#112233');

    await writeFile(path.join(setup.workspaceDir, 'DESIGN.md'), '# Later draft edit\n');
    const unchanged = await resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(unchanged?.prompt.body).toBe('# Draft body\n');
    expect(unchanged?.manifest.promptContextDigest).toBe(published.promptContextDigest);
  });

  it('excludes daemon-managed skills while preserving genuine workspace files', async () => {
    const setup = await fixture('od-published-internal-files-');
    roots.push(setup.root);
    await mkdir(path.join(setup.workspaceDir, '.od-skills', 'returning-designer-copilot'), {
      recursive: true,
    });
    await writeFile(
      path.join(setup.workspaceDir, '.od-skills', 'returning-designer-copilot', 'SKILL.md'),
      '# Daemon-managed skill\n',
    );
    await writeFile(path.join(setup.workspaceDir, 'user-note.txt'), 'Keep this workspace file.\n');

    const published = await publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
      syncPlan: { status: 'workspace-ahead', conflicts: [] },
      revisionId: 'revision-internal-files',
    });

    expect(published.files.map((entry) => entry.path)).toContain('user-note.txt');
    expect(published.files.map((entry) => entry.path)).not.toContain(
      '.od-skills/returning-designer-copilot/SKILL.md',
    );
    await expect(
      readFile(path.join(published.packageRoot, 'user-note.txt'), 'utf8'),
    ).resolves.toBe('Keep this workspace file.\n');
    await expect(
      readFile(
        path.join(
          published.packageRoot,
          '.od-skills',
          'returning-designer-copilot',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads a legacy polluted revision before superseding it with a clean publish', async () => {
    const setup = await fixture('od-published-legacy-internal-files-');
    roots.push(setup.root);
    await mkdir(path.join(setup.workspaceDir, '.od-skills', 'returning-designer-copilot'), {
      recursive: true,
    });
    const managedSkill = '# Daemon-managed skill\n';
    await writeFile(
      path.join(setup.workspaceDir, '.od-skills', 'returning-designer-copilot', 'SKILL.md'),
      managedSkill,
    );

    const initial = await publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
      syncPlan: { status: 'workspace-ahead', conflicts: [] },
      revisionId: 'revision-legacy-polluted',
    });
    const revisionDir = path.dirname(path.dirname(initial.packageRoot));
    const manifestPath = path.join(revisionDir, 'manifest.json');
    const pointerPath = path.join(
      setup.runtimeDataDir,
      'design-system-state',
      encodeURIComponent(DESIGN_SYSTEM_ID),
      'current-published.json',
    );
    const pollutedRelativePath = '.od-skills/returning-designer-copilot/SKILL.md';
    const pollutedPath = path.join(initial.packageRoot, ...pollutedRelativePath.split('/'));
    await mkdir(path.dirname(pollutedPath), { recursive: true });
    await writeFile(pollutedPath, managedSkill);
    await chmod(pollutedPath, 0o644);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      files: SnapshotFileEntry[];
      publishedPackageDigest: string;
    };
    manifest.files.push({
      path: pollutedRelativePath,
      sha256: createHash('sha256').update(managedSkill).digest('hex'),
      size: Buffer.byteLength(managedSkill),
      mode: 0o644,
    });
    manifest.files.sort((left, right) => left.path.localeCompare(right.path));
    manifest.publishedPackageDigest = packageDigest(manifest.files);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const pointer = JSON.parse(await readFile(pointerPath, 'utf8')) as {
      publishedPackageDigest: string;
    };
    pointer.publishedPackageDigest = manifest.publishedPackageDigest;
    await writeFile(pointerPath, `${JSON.stringify(pointer, null, 2)}\n`);

    await expect(resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    })).resolves.toMatchObject({
      manifest: { revisionId: 'revision-legacy-polluted' },
    });

    const clean = await publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'published' },
      syncPlan: { status: 'workspace-ahead', conflicts: [] },
      revisionId: 'revision-clean-successor',
    });
    expect(clean.files.map((entry) => entry.path)).not.toContain(pollutedRelativePath);
    await expect(resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    })).resolves.toMatchObject({
      manifest: { revisionId: 'revision-clean-successor' },
    });
  });

  it('rejects a non-DESIGN asset mutation even when the pointer still says published', async () => {
    const setup = await fixture('od-published-corrupt-');
    roots.push(setup.root);
    const published = await publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'published' },
      syncPlan: { status: 'clean', conflicts: [] },
      revisionId: 'revision-corrupt',
    });
    await writeFile(path.join(published.packageRoot, 'assets', 'logo.bin'), Buffer.from([9, 8, 7, 6]));

    await expect(resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    })).rejects.toMatchObject({ code: 'PUBLISHED_SNAPSHOT_INVALID' });
  });

  it('rejects a lying published pointer before returning any prompt bytes', async () => {
    const setup = await fixture('od-published-lying-pointer-');
    roots.push(setup.root);
    await publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
      syncPlan: { status: 'clean', conflicts: [] },
      revisionId: 'revision-lying-pointer',
    });
    const pointerPath = path.join(
      setup.runtimeDataDir,
      'design-system-state',
      encodeURIComponent(DESIGN_SYSTEM_ID),
      'current-published.json',
    );
    const pointer = JSON.parse(await readFile(pointerPath, 'utf8')) as Record<string, unknown>;
    pointer.status = 'draft';
    await writeFile(pointerPath, `${JSON.stringify(pointer, null, 2)}\n`);

    await expect(resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    })).rejects.toMatchObject({ code: 'PUBLISHED_SNAPSHOT_INVALID' });
  });

  it('blocks conflicts before backup or publication and rolls back a failed atomic capture', async () => {
    const setup = await fixture('od-published-rollback-');
    roots.push(setup.root);
    await expect(publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID },
      syncPlan: { status: 'diverged', conflicts: ['DESIGN.md'] },
      revisionId: 'revision-conflict',
    })).rejects.toMatchObject({ code: 'DESIGN_SYSTEM_CONFLICT' });

    await expect(publishDesignSystemDraft({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      project: { id: 'ds-published-fixture' },
      registry: { id: DESIGN_SYSTEM_ID },
      syncPlan: { status: 'clean', conflicts: [] },
      revisionId: 'revision-fails',
      testHooks: { beforePointerSwap: () => { throw new Error('injected pointer failure'); } },
    })).rejects.toThrow(/injected pointer failure/);
    await expect(resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    })).resolves.toBeNull();
  });
});

describe('legacy published migration', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('captures the prior hybrid prompt once: workspace body plus package assets', async () => {
    const setup = await fixture('od-published-legacy-');
    roots.push(setup.root);
    const migrated = await migrateLegacyPublishedDesignSystem({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      sourceDir: setup.sourceDir,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      legacyStatus: 'published',
      revisionId: 'legacy-one',
    });

    expect(migrated.status).toBe('legacy-captured');
    const resolved = await resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(resolved?.manifest.status).toBe('legacy-captured');
    expect(resolved?.prompt.body).toBe('# Draft body\n');
    expect(resolved?.prompt.tokensCss).toContain('#112233');
    expect(await migrateLegacyPublishedDesignSystem({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      sourceDir: setup.sourceDir,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      legacyStatus: 'published',
      revisionId: 'legacy-two',
    })).toEqual(migrated);
  });

  it('captures a published package without a workspace and does nothing for a draft', async () => {
    const setup = await fixture('od-published-no-workspace-');
    roots.push(setup.root);
    await rm(setup.workspaceDir, { recursive: true, force: true });
    const captured = await migrateLegacyPublishedDesignSystem({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      sourceDir: setup.sourceDir,
      title: 'Published Fixture',
      legacyStatus: 'published',
      revisionId: 'legacy-source-only',
    });
    expect(captured.status).toBe('legacy-captured');
    expect((await resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    }))?.prompt.body).toBe('# Source body\n');

    const draft = await fixture('od-published-draft-migration-');
    roots.push(draft.root);
    const draftResult = await migrateLegacyPublishedDesignSystem({
      runtimeDataDir: draft.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      sourceDir: draft.sourceDir,
      workspaceDir: draft.workspaceDir,
      title: 'Published Fixture',
      legacyStatus: 'draft',
    });
    expect(draftResult.status).toBe('not-required');
    await expect(resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: draft.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
    })).resolves.toBeNull();
  });

  it('persists a fail-closed block for unknown ownership or failed capture', async () => {
    const setup = await fixture('od-published-blocked-');
    roots.push(setup.root);
    const statePath = path.join(
      setup.runtimeDataDir,
      'design-system-state',
      encodeURIComponent(DESIGN_SYSTEM_ID),
      'state.json',
    );
    const ownership = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
    ownership.ownership = 'ownership-unknown';
    await writeFile(statePath, `${JSON.stringify(ownership)}\n`);
    const blocked = await migrateLegacyPublishedDesignSystem({
      runtimeDataDir: setup.runtimeDataDir,
      designSystemId: DESIGN_SYSTEM_ID,
      sourceDir: setup.sourceDir,
      workspaceDir: setup.workspaceDir,
      title: 'Published Fixture',
      legacyStatus: 'published',
    });
    expect(blocked.status).toBe('published-migration-blocked');
    expect(blocked.reason).toMatch(/ownership/i);
    expect(await readPublishedDesignSystemMigration(
      setup.runtimeDataDir,
      DESIGN_SYSTEM_ID,
    )).toEqual(blocked);

    const unreadable = await fixture('od-published-unreadable-');
    roots.push(unreadable.root);
    await chmod(path.join(unreadable.sourceDir, 'assets', 'logo.bin'), 0o000);
    try {
      const failed = await migrateLegacyPublishedDesignSystem({
        runtimeDataDir: unreadable.runtimeDataDir,
        designSystemId: DESIGN_SYSTEM_ID,
        sourceDir: unreadable.sourceDir,
        title: 'Published Fixture',
        legacyStatus: 'published',
        testHooks: { beforeCapture: () => { throw new Error('unreadable fixture'); } },
      });
      expect(failed.status).toBe('published-migration-blocked');
      await expect(resolvePublishedDesignSystemSnapshot({
        runtimeDataDir: unreadable.runtimeDataDir,
        designSystemId: DESIGN_SYSTEM_ID,
      })).resolves.toBeNull();
    } finally {
      await chmod(path.join(unreadable.sourceDir, 'assets', 'logo.bin'), 0o644);
    }
  });
});
