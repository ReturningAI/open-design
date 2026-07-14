import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  applyDesignSystemWorkspaceSync,
  inspectDesignSystemWorkspaceSync,
  planDesignSystemWorkspaceSync,
  readDesignSystemWorkspaceBaseline,
  type DesignSystemTreeEntry,
} from '../src/design-systems/workspace-sync.js';

const DESIGN_SYSTEM_ID = 'user:returning-ai';

function entry(content: string): DesignSystemTreeEntry {
  const bytes = Buffer.from(content, 'utf8');
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    mode: 0o644,
  };
}

function fileMap(values: Record<string, string>): Record<string, DesignSystemTreeEntry> {
  return Object.fromEntries(Object.entries(values).map(([name, content]) => [name, entry(content)]));
}

async function digestTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function visit(dir: string): Promise<void> {
    for (const dirent of (await readdir(dir, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(dir, dirent.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (dirent.isDirectory()) await visit(absolute);
      else if (dirent.isFile()) {
        out[relative] = createHash('sha256').update(await readFile(absolute)).digest('hex');
      }
    }
  }
  await visit(root);
  return out;
}

async function fixture(prefix: string): Promise<{
  root: string;
  runtimeDataDir: string;
  sourceDir: string;
  workspaceDir: string;
  project: Record<string, unknown>;
  registry: Record<string, unknown>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const runtimeDataDir = path.join(root, 'runtime');
  const sourceDir = path.join(root, 'source');
  const workspaceDir = path.join(runtimeDataDir, 'projects', 'ds-returning-ai');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  return {
    root,
    runtimeDataDir,
    sourceDir,
    workspaceDir,
    project: { id: 'ds-returning-ai', designSystemId: DESIGN_SYSTEM_ID },
    registry: { id: DESIGN_SYSTEM_ID, status: 'draft' },
  };
}

describe('design-system package-to-draft planner', () => {
  it('implements the three-way truth table without inferring legacy ownership', () => {
    const base = fileMap({
      'clean.txt': 'same',
      'source-ahead.txt': 'old',
      'workspace-ahead.txt': 'old',
      'diverged.txt': 'old',
      'source-removed.txt': 'old',
      'orphaned.txt': 'old',
    });
    const source = fileMap({
      'clean.txt': 'same',
      'source-ahead.txt': 'new source',
      'workspace-ahead.txt': 'old',
      'diverged.txt': 'new source',
      'legacy-equal.txt': 'equal legacy',
      'legacy-conflict.txt': 'source legacy',
      'added.txt': 'added',
    });
    const workspace = fileMap({
      'clean.txt': 'same',
      'source-ahead.txt': 'old',
      'workspace-ahead.txt': 'new draft',
      'diverged.txt': 'new draft',
      'source-removed.txt': 'old',
      'orphaned.txt': 'new draft',
      'legacy-equal.txt': 'equal legacy',
      'legacy-conflict.txt': 'draft legacy',
      'workspace-only.txt': 'draft only',
    });

    const plan = planDesignSystemWorkspaceSync({ source, workspace, baseline: base });
    const classifications = Object.fromEntries(
      plan.files.map((file) => [file.path, file.classification]),
    );

    expect(classifications).toMatchObject({
      'clean.txt': 'clean',
      'source-ahead.txt': 'source-ahead',
      'workspace-ahead.txt': 'workspace-ahead',
      'diverged.txt': 'diverged',
      'source-removed.txt': 'source-removed',
      'orphaned.txt': 'orphaned-workspace-edit',
      'legacy-equal.txt': 'clean',
      'legacy-conflict.txt': 'untracked-conflict',
      'added.txt': 'source-ahead',
      'workspace-only.txt': 'workspace-ahead',
    });
    expect(plan.status).toBe('diverged');
    expect(plan.conflicts).toEqual([
      'diverged.txt',
      'legacy-conflict.txt',
      'orphaned.txt',
    ]);
  });

  it('rejects unsafe manifest paths before planning', () => {
    expect(() => planDesignSystemWorkspaceSync({
      source: { '../escape.txt': entry('escape') },
      workspace: {},
      baseline: {},
    })).toThrow(/unsafe design-system path/i);
  });

  it('treats a source mode change as source-ahead even when bytes are unchanged', () => {
    const baselineEntry = entry('same bytes');
    const sourceEntry = { ...baselineEntry, mode: 0o755 };
    const plan = planDesignSystemWorkspaceSync({
      source: { 'script.sh': sourceEntry },
      workspace: { 'script.sh': baselineEntry },
      baseline: { 'script.sh': baselineEntry },
    });

    expect(plan.files[0]).toMatchObject({
      classification: 'source-ahead',
      action: 'update',
      source: { mode: 0o755 },
    });
  });
});

describe('design-system package-to-draft apply', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('copies first-install dotfiles and binary bytes, records a baseline, and never changes the source', async () => {
    const setup = await fixture('od-workspace-sync-first-');
    roots.push(setup.root);
    await mkdir(path.join(setup.sourceDir, 'nested'), { recursive: true });
    await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# ReturningAI\n', 'utf8');
    await writeFile(path.join(setup.sourceDir, '.package-note'), 'include dotfile\n', 'utf8');
    await writeFile(path.join(setup.sourceDir, 'nested', 'logo.bin'), Buffer.from([0, 255, 17, 34]));
    await writeFile(path.join(setup.sourceDir, 'metadata.json'), '{"registry":true}\n', 'utf8');
    await mkdir(path.join(setup.sourceDir, 'revisions'), { recursive: true });
    await writeFile(path.join(setup.sourceDir, 'revisions', 'ignored.json'), '{}\n', 'utf8');
    const sourceBefore = await digestTree(setup.sourceDir);

    const result = await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-first-install',
    });

    expect(result.applied).toBe(true);
    expect(result.backupId).toBe('backup-first-install');
    await expect(readFile(path.join(setup.workspaceDir, 'DESIGN.md'), 'utf8')).resolves.toBe('# ReturningAI\n');
    await expect(readFile(path.join(setup.workspaceDir, '.package-note'), 'utf8')).resolves.toBe('include dotfile\n');
    await expect(readFile(path.join(setup.workspaceDir, 'nested', 'logo.bin'))).resolves.toEqual(Buffer.from([0, 255, 17, 34]));
    await expect(readFile(path.join(setup.workspaceDir, 'metadata.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(setup.workspaceDir, 'revisions', 'ignored.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await digestTree(setup.sourceDir)).toEqual(sourceBefore);
    expect(await readDesignSystemWorkspaceBaseline(setup.runtimeDataDir, DESIGN_SYSTEM_ID))
      .toMatchObject({ designSystemId: DESIGN_SYSTEM_ID });
  });

  it('adopts equal legacy bytes but blocks an unequal legacy file until explicit replacement', async () => {
    const setup = await fixture('od-workspace-sync-legacy-');
    roots.push(setup.root);
    await writeFile(path.join(setup.sourceDir, 'equal.txt'), 'equal\n', 'utf8');
    await writeFile(path.join(setup.workspaceDir, 'equal.txt'), 'equal\n', 'utf8');
    await writeFile(path.join(setup.sourceDir, 'conflict.txt'), 'source\n', 'utf8');
    await writeFile(path.join(setup.workspaceDir, 'conflict.txt'), 'draft\n', 'utf8');

    const inspected = await inspectDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(inspected.files.find((file) => file.path === 'equal.txt')).toMatchObject({
      classification: 'clean',
      action: 'adopt-baseline',
    });
    expect(inspected.files.find((file) => file.path === 'conflict.txt')).toMatchObject({
      classification: 'untracked-conflict',
      action: 'preserve',
    });

    const safe = await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-legacy-safe',
    });
    expect(safe.applied).toBe(true);
    expect(safe.finalPlan.status).toBe('untracked-conflict');
    await expect(readFile(path.join(setup.workspaceDir, 'conflict.txt'), 'utf8')).resolves.toBe('draft\n');

    const forced = await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-legacy-force',
      replaceConflicts: true,
    });
    expect(forced.applied).toBe(true);
    await expect(readFile(path.join(setup.workspaceDir, 'conflict.txt'), 'utf8')).resolves.toBe('source\n');
    expect(forced.finalPlan.status).toBe('clean');
  });

  it('updates source-ahead files, preserves draft edits and divergence, and handles removals safely', async () => {
    const setup = await fixture('od-workspace-sync-three-way-');
    roots.push(setup.root);
    for (const name of ['source-ahead.txt', 'workspace-ahead.txt', 'diverged.txt', 'remove.txt', 'orphan.txt']) {
      await writeFile(path.join(setup.sourceDir, name), 'base\n', 'utf8');
    }
    await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-base',
    });

    await writeFile(path.join(setup.sourceDir, 'source-ahead.txt'), 'source next\n', 'utf8');
    await writeFile(path.join(setup.workspaceDir, 'workspace-ahead.txt'), 'draft next\n', 'utf8');
    await writeFile(path.join(setup.sourceDir, 'diverged.txt'), 'source diverged\n', 'utf8');
    await writeFile(path.join(setup.workspaceDir, 'diverged.txt'), 'draft diverged\n', 'utf8');
    await rm(path.join(setup.sourceDir, 'remove.txt'));
    await writeFile(path.join(setup.workspaceDir, 'orphan.txt'), 'draft orphan\n', 'utf8');
    await rm(path.join(setup.sourceDir, 'orphan.txt'));

    const result = await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-three-way',
    });

    expect(result.plan.files.find((file) => file.path === 'source-ahead.txt')?.classification).toBe('source-ahead');
    expect(result.plan.files.find((file) => file.path === 'workspace-ahead.txt')?.classification).toBe('workspace-ahead');
    expect(result.plan.files.find((file) => file.path === 'diverged.txt')?.classification).toBe('diverged');
    expect(result.plan.files.find((file) => file.path === 'remove.txt')?.classification).toBe('source-removed');
    expect(result.plan.files.find((file) => file.path === 'orphan.txt')?.classification).toBe('orphaned-workspace-edit');
    await expect(readFile(path.join(setup.workspaceDir, 'source-ahead.txt'), 'utf8')).resolves.toBe('source next\n');
    await expect(readFile(path.join(setup.workspaceDir, 'workspace-ahead.txt'), 'utf8')).resolves.toBe('draft next\n');
    await expect(readFile(path.join(setup.workspaceDir, 'diverged.txt'), 'utf8')).resolves.toBe('draft diverged\n');
    await expect(readFile(path.join(setup.workspaceDir, 'remove.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(setup.workspaceDir, 'orphan.txt'), 'utf8')).resolves.toBe('draft orphan\n');
  });

  it('preserves draft-owned file versions and live artifacts during an atomic refresh', async () => {
    const setup = await fixture('od-workspace-sync-internals-');
    roots.push(setup.root);
    await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# Initial\n', 'utf8');
    await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-internals-initial',
    });
    await mkdir(path.join(setup.workspaceDir, '.file-versions', 'DESIGN.md'), { recursive: true });
    await mkdir(path.join(setup.workspaceDir, '.live-artifacts'), { recursive: true });
    await writeFile(
      path.join(setup.workspaceDir, '.file-versions', 'DESIGN.md', 'v1.bin'),
      Buffer.from([0, 255, 17, 34]),
    );
    await writeFile(path.join(setup.workspaceDir, '.live-artifacts', 'state.json'), '{"open":true}\n');
    await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# Refreshed\n', 'utf8');

    await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-internals-refresh',
    });

    await expect(
      readFile(path.join(setup.workspaceDir, '.file-versions', 'DESIGN.md', 'v1.bin')),
    ).resolves.toEqual(Buffer.from([0, 255, 17, 34]));
    await expect(
      readFile(path.join(setup.workspaceDir, '.live-artifacts', 'state.json'), 'utf8'),
    ).resolves.toBe('{"open":true}\n');
  });

  it('excludes daemon-owned skill staging while preserving real workspace edits', async () => {
    const setup = await fixture('od-workspace-sync-skills-');
    roots.push(setup.root);
    await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# Initial\n', 'utf8');
    await applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-skills-initial',
    });
    const clean = await inspectDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
    });

    await mkdir(path.join(setup.workspaceDir, '.od-skills', 'foo'), { recursive: true });
    await writeFile(
      path.join(setup.workspaceDir, '.od-skills', 'foo', 'SKILL.md'),
      '# Daemon-managed skill\n',
      'utf8',
    );
    await writeFile(path.join(setup.workspaceDir, 'user-note.txt'), 'keep this edit\n', 'utf8');

    const edited = await inspectDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(edited.status).toBe('workspace-ahead');
    expect(edited.files.some((file) => file.path.startsWith('.od-skills/'))).toBe(false);
    expect(edited.files.find((file) => file.path === 'user-note.txt')).toMatchObject({
      classification: 'workspace-ahead',
      action: 'preserve',
    });

    await rm(path.join(setup.workspaceDir, 'user-note.txt'));
    const restored = await inspectDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
    });
    expect(restored.status).toBe('clean');
    expect(restored.workspaceDigest).toBe(clean.workspaceDigest);
  });

  it('rejects source and draft symlink escapes before backup or writes', async () => {
    for (const side of ['source', 'workspace'] as const) {
      const setup = await fixture(`od-workspace-sync-symlink-${side}-`);
      roots.push(setup.root);
      const outside = path.join(setup.root, 'outside.txt');
      await writeFile(outside, 'outside\n', 'utf8');
      await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# Source\n', 'utf8');
      await symlink(outside, path.join(side === 'source' ? setup.sourceDir : setup.workspaceDir, 'escape.txt'));

      await expect(inspectDesignSystemWorkspaceSync({
        ...setup,
        designSystemId: DESIGN_SYSTEM_ID,
      })).rejects.toThrow(/symbolic link/i);
      await expect(readFile(outside, 'utf8')).resolves.toBe('outside\n');
    }
  });

  it('makes no changes when the operational backup cannot be verified', async () => {
    const setup = await fixture('od-workspace-sync-backup-fail-');
    roots.push(setup.root);
    await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# Source next\n', 'utf8');
    await writeFile(path.join(setup.workspaceDir, 'DESIGN.md'), '# Draft legacy\n', 'utf8');
    const stateDir = path.join(
      setup.runtimeDataDir,
      'design-system-state',
      encodeURIComponent(DESIGN_SYSTEM_ID),
    );
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, 'current-published.json'), '{"revisionId":"missing-revision"}\n', 'utf8');
    const sourceBefore = await digestTree(setup.sourceDir);
    const workspaceBefore = await digestTree(setup.workspaceDir);

    await expect(applyDesignSystemWorkspaceSync({
      ...setup,
      designSystemId: DESIGN_SYSTEM_ID,
      backupId: 'backup-must-fail',
      replaceConflicts: true,
    })).rejects.toThrow();
    expect(await digestTree(setup.sourceDir)).toEqual(sourceBefore);
    expect(await digestTree(setup.workspaceDir)).toEqual(workspaceBefore);
  });

  it('is idempotent and leaves a read-only source tree byte-identical', async () => {
    const setup = await fixture('od-workspace-sync-idempotent-');
    roots.push(setup.root);
    await writeFile(path.join(setup.sourceDir, 'DESIGN.md'), '# Immutable source\n', 'utf8');
    await chmod(path.join(setup.sourceDir, 'DESIGN.md'), 0o444);
    await chmod(setup.sourceDir, 0o555);
    const sourceBefore = await digestTree(setup.sourceDir);
    try {
      const first = await applyDesignSystemWorkspaceSync({
        ...setup,
        designSystemId: DESIGN_SYSTEM_ID,
        backupId: 'backup-idempotent-first',
      });
      const workspaceAfterFirst = await digestTree(setup.workspaceDir);
      const second = await applyDesignSystemWorkspaceSync({
        ...setup,
        designSystemId: DESIGN_SYSTEM_ID,
        backupId: 'backup-idempotent-second',
      });

      expect(first.applied).toBe(true);
      expect(second.applied).toBe(false);
      expect(second.backupId).toBeNull();
      expect(await digestTree(setup.workspaceDir)).toEqual(workspaceAfterFirst);
      expect(await digestTree(setup.sourceDir)).toEqual(sourceBefore);
      expect((await lstat(path.join(setup.sourceDir, 'DESIGN.md'))).mode & 0o777).toBe(0o444);
    } finally {
      await chmod(setup.sourceDir, 0o755);
      await chmod(path.join(setup.sourceDir, 'DESIGN.md'), 0o644);
    }
  });
});
