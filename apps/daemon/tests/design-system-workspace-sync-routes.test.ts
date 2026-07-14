import type http from 'node:http';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../src/server.js';

describe('design-system draft and published snapshot routes', () => {
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(() => server
    ? new Promise<void>((resolve) => server.close(() => resolve()))
    : undefined);

  it('keeps dry-run read-only, publishes a verified revision, and isolates later draft edits', async () => {
    const createResp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Published Route ${randomUUID()}`,
        status: 'draft',
        body: '# Initial draft\n',
        artifactMode: 'agent-managed',
      }),
    });
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as { designSystem: { id: string } };
    const id = created.designSystem.id;

    const dryRunResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/refresh`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(dryRunResp.status).toBe(200);
    const dryRun = (await dryRunResp.json()) as {
      applied: boolean;
      status: { sync: { status: string }; published: null };
    };
    expect(dryRun.applied).toBe(false);
    expect(dryRun.status.sync.status).toBe('source-ahead');
    expect(dryRun.status.published).toBeNull();

    const refreshResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/refresh`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apply: true }),
      },
    );
    expect(refreshResp.status).toBe(200);
    const refreshed = (await refreshResp.json()) as {
      workspace: { project: { id: string } };
      status: { sync: { status: string } };
    };
    expect(refreshed.status.sync.status).toBe('clean');
    const draftProjectId = refreshed.workspace.project.id;

    const publishResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/publish`,
      { method: 'POST' },
    );
    expect(publishResp.status).toBe(201);
    const published = (await publishResp.json()) as {
      published: {
        revisionId: string;
        backupId: string;
        publishedPackageDigest: string;
        promptContextDigest: string;
      };
    };
    expect(published.published.revisionId).toBeTruthy();
    expect(published.published.publishedPackageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(published.published.promptContextDigest).toMatch(/^[a-f0-9]{64}$/);

    const projectResp = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: `published-consumer-${randomUUID()}`,
        name: 'Published consumer',
        designSystemId: id,
      }),
    });
    expect(projectResp.status).toBe(200);

    const editResp = await fetch(`${baseUrl}/api/projects/${draftProjectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DESIGN.md', content: '# Unpublished later draft\n' }),
    });
    expect(editResp.status).toBe(200);

    const draftDetailResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}?view=draft`,
    );
    const publishedDetailResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}?view=published`,
    );
    expect(draftDetailResp.status).toBe(200);
    expect(publishedDetailResp.status).toBe(200);
    const draftDetail = (await draftDetailResp.json()) as { designSystem: { body: string } };
    const publishedDetail = (await publishedDetailResp.json()) as { designSystem: { body: string } };
    expect(draftDetail.designSystem.body).toBe('# Unpublished later draft\n');
    expect(publishedDetail.designSystem.body).toBe('# Initial draft\n');

    const draftFilesResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/files?view=draft`,
    );
    const publishedFilesResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/files?view=published`,
    );
    expect(draftFilesResp.status).toBe(200);
    expect(publishedFilesResp.status).toBe(200);
    const draftFiles = (await draftFilesResp.json()) as {
      files: Array<{ path: string; sha256?: string }>;
    };
    const publishedFiles = (await publishedFilesResp.json()) as {
      files: Array<{ path: string; sha256?: string }>;
    };
    expect(draftFiles.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'DESIGN.md' }),
    ]));
    expect(publishedFiles.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'DESIGN.md', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    ]));

    const draftFileResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/file?view=draft&path=DESIGN.md`,
    );
    const publishedFileResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/file?view=published&path=DESIGN.md`,
    );
    expect(draftFileResp.status).toBe(200);
    expect(publishedFileResp.status).toBe(200);
    const draftFile = (await draftFileResp.json()) as { file: { contentBase64: string } };
    const publishedFile = (await publishedFileResp.json()) as { file: { contentBase64: string } };
    expect(Buffer.from(draftFile.file.contentBase64, 'base64').toString('utf8')).toBe(
      '# Unpublished later draft\n',
    );
    expect(Buffer.from(publishedFile.file.contentBase64, 'base64').toString('utf8')).toBe(
      '# Initial draft\n',
    );

    const statusResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/status`,
    );
    expect(statusResp.status).toBe(200);
    const status = (await statusResp.json()) as {
      status: {
        sync: { status: string };
        published: { revisionId: string; publishedPackageDigest: string };
      };
    };
    expect(status.status.sync.status).toBe('workspace-ahead');
    expect(status.status.published.revisionId).toBe(published.published.revisionId);
    expect(status.status.published.publishedPackageDigest).toBe(
      published.published.publishedPackageDigest,
    );

    const backupsResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/backups`,
    );
    const backupsRaw = await backupsResp.text();
    expect(backupsResp.status, backupsRaw).toBe(200);
    const backups = JSON.parse(backupsRaw) as {
      backups: Array<{ id: string; verified: boolean }>;
    };
    expect(backups.backups).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: published.published.backupId, verified: true }),
    ]));

    const unconfirmedRestore = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/restore`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId: published.published.backupId }),
      },
    );
    expect(unconfirmedRestore.status).toBe(400);

    const restoreResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/restore`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId: published.published.backupId, confirm: true }),
      },
    );
    const restoreRaw = await restoreResp.text();
    expect(restoreResp.status, restoreRaw).toBe(200);
    const restoredDraftResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}?view=draft`,
    );
    const restoredDraft = (await restoredDraftResp.json()) as { designSystem: { body: string } };
    expect(restoredDraft.designSystem.body).toBe('# Initial draft\n');
    expect((await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}?view=published`,
    )).status).toBe(409);
    expect((await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/files?view=published`,
    )).status).toBe(409);
  });

  it('backfills only unpinned legacy consumers with A before publishing B', async () => {
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const createResp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Backfill pin ${randomUUID()}`,
        status: 'draft',
        body: '# Backfill revision A\n',
        artifactMode: 'agent-managed',
      }),
    });
    expect(createResp.status).toBe(201);
    const designSystemId = (
      (await createResp.json()) as { designSystem: { id: string } }
    ).designSystem.id;
    const refreshResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(designSystemId)}/refresh`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apply: true }),
      },
    );
    expect(refreshResp.status).toBe(200);
    const draftProjectId = (
      (await refreshResp.json()) as { workspace: { project: { id: string } } }
    ).workspace.project.id;
    const publishAResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(designSystemId)}/publish`,
      { method: 'POST' },
    );
    expect(publishAResp.status).toBe(201);
    const publicationA = (
      (await publishAResp.json()) as {
        published: {
          revisionId: string;
          publishedPackageDigest: string;
          promptContextDigest: string;
        };
      }
    ).published;
    const expectedA = {
      designSystemId,
      revisionId: publicationA.revisionId,
      publishedPackageDigest: publicationA.publishedPackageDigest,
      promptContextDigest: publicationA.promptContextDigest,
    };

    const pinnedProjectId = `backfill-pinned-${randomUUID()}`;
    const legacyProjectId = `backfill-legacy-${randomUUID()}`;
    let pinnedUpdatedAt = 0;
    for (const projectId of [pinnedProjectId, legacyProjectId]) {
      const projectResp = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: projectId,
          name: projectId,
          designSystemId,
          metadata: { kind: 'prototype' },
        }),
      });
      expect(projectResp.status).toBe(200);
      const createdProject = (await projectResp.json()) as {
        project: { updatedAt: number };
      };
      if (projectId === pinnedProjectId) pinnedUpdatedAt = createdProject.project.updatedAt;
    }

    const db = new Database(path.join(dataDir, 'app.sqlite'));
    try {
      db.prepare('UPDATE projects SET metadata_json = ? WHERE id = ?').run(
        JSON.stringify({ kind: 'prototype' }),
        legacyProjectId,
      );
    } finally {
      db.close();
    }

    const editResp = await fetch(`${baseUrl}/api/projects/${draftProjectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DESIGN.md', content: '# Backfill revision B\n' }),
    });
    expect(editResp.status).toBe(200);
    const publishBResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(designSystemId)}/publish`,
      { method: 'POST' },
    );
    expect(publishBResp.status).toBe(201);
    const publicationB = (
      (await publishBResp.json()) as {
        published: {
          revisionId: string;
          publishedPackageDigest: string;
          promptContextDigest: string;
        };
      }
    ).published;
    expect(publicationB.revisionId).not.toBe(publicationA.revisionId);

    for (const projectId of [pinnedProjectId, legacyProjectId]) {
      const detailResp = await fetch(`${baseUrl}/api/projects/${projectId}`);
      expect(detailResp.status).toBe(200);
      const detail = (await detailResp.json()) as {
        project: {
          updatedAt: number;
          metadata?: { designSystemPublication?: typeof expectedA };
        };
      };
      expect(detail.project.metadata?.designSystemPublication).toEqual(expectedA);
      if (projectId === pinnedProjectId) {
        expect(detail.project.updatedAt).toBe(pinnedUpdatedAt);
      }
    }

    const laterProjectResp = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: `backfill-later-${randomUUID()}`,
        name: 'Later project',
        designSystemId,
        metadata: { kind: 'prototype' },
      }),
    });
    expect(laterProjectResp.status).toBe(200);
    const laterProject = (await laterProjectResp.json()) as {
      project: {
        metadata?: {
          designSystemPublication?: { designSystemId: string } & typeof publicationB;
        };
      };
    };
    expect(laterProject.project.metadata?.designSystemPublication).toEqual({
      designSystemId,
      revisionId: publicationB.revisionId,
      publishedPackageDigest: publicationB.publishedPackageDigest,
      promptContextDigest: publicationB.promptContextDigest,
    });
  });

  it('keeps the legacy PATCH publish contract on the draft and backs up unpublish', async () => {
    const createResp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Legacy Publish ${randomUUID()}`,
        status: 'draft',
        body: '# Initial legacy body\n',
        artifactMode: 'agent-managed',
      }),
    });
    const created = (await createResp.json()) as { designSystem: { id: string } };
    const id = created.designSystem.id;
    expect((await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/refresh`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apply: true }),
      },
    )).status).toBe(200);

    const publishResp = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '# Published through legacy PATCH\n', status: 'published' }),
    });
    expect(publishResp.status).toBe(200);
    expect((await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}?view=published`,
    )).status).toBe(200);

    const backupResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/backups`,
      { method: 'POST' },
    );
    expect(backupResp.status).toBe(201);
    await expect(backupResp.json()).resolves.toMatchObject({
      backup: { verified: true },
    });

    const unpublishResp = await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'draft' }),
    });
    expect(unpublishResp.status).toBe(200);
    expect((await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}?view=published`,
    )).status).toBe(409);
    const backups = (await (await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/backups`,
    )).json()) as { backups: Array<{ verified: boolean }> };
    expect(backups.backups.filter((backup) => backup.verified).length).toBeGreaterThanOrEqual(3);
  });

  it('does not trust a source metadata status changed to published after draft migration', async () => {
    const createResp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Lying Status ${randomUUID()}`,
        status: 'draft',
        body: '# Not published\n',
      }),
    });
    const created = (await createResp.json()) as { designSystem: { id: string } };
    const statusResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(created.designSystem.id)}/status`,
    );
    expect(statusResp.status).toBe(200);
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const dirId = created.designSystem.id.slice('user:'.length);
    const metadataPath = path.join(dataDir, 'design-systems', dirId, 'metadata.json');
    const metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as Record<string, unknown>;
    metadata.status = 'published';
    await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    const projectResp = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: `lying-status-${randomUUID()}`,
        name: 'Must be rejected',
        designSystemId: created.designSystem.id,
      }),
    });
    expect(projectResp.status).toBe(400);
    const error = (await projectResp.json()) as { error?: { code?: string } };
    expect(error.error?.code).toBe('DESIGN_SYSTEM_NOT_PUBLISHED');
  });

  it('uses the manifest editor entry and makes invalid declarations visibly fall back to DESIGN.md', async () => {
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const createResp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Declared editor entry ${randomUUID()}`,
        status: 'draft',
        body: '# Declared editor entry\n',
      }),
    });
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as { designSystem: { id: string } };
    const id = created.designSystem.id;
    const slug = id.slice('user:'.length);
    const sourceDir = path.join(dataDir, 'design-systems', slug);
    const manifestPath = path.join(sourceDir, 'manifest.json');
    const entryFile = 'ui_kits/app/index.html';
    await mkdir(path.join(sourceDir, 'ui_kits', 'app'), { recursive: true });
    await writeFile(path.join(sourceDir, entryFile), '<!doctype html><title>Studio</title>', 'utf8');

    const writeManifest = async (editorEntry: string) => {
      await writeFile(manifestPath, `${JSON.stringify({
        schemaVersion: 'od-design-system-project/v1',
        id: slug,
        name: 'Declared editor entry',
        category: 'Custom',
        files: { design: 'DESIGN.md', tokens: 'tokens.css' },
        editor: { entryFile: editorEntry },
      }, null, 2)}\n`, 'utf8');
    };

    await writeManifest(entryFile);
    const declaredResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/workspace`,
      { method: 'POST' },
    );
    expect(declaredResp.status).toBe(201);
    const declared = (await declaredResp.json()) as {
      project: { metadata: { entryFile?: string } };
      entryIssue?: unknown;
    };
    expect(declared.project.metadata.entryFile).toBe(entryFile);
    expect(declared.entryIssue).toBeUndefined();

    await writeManifest('../outside.html');
    const unsafeResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/workspace`,
      { method: 'POST' },
    );
    expect(unsafeResp.status).toBe(201);
    await expect(unsafeResp.json()).resolves.toMatchObject({
      project: { metadata: { entryFile: 'DESIGN.md' } },
      entryIssue: { code: 'UNSAFE_EDITOR_ENTRY', fallbackFile: 'DESIGN.md' },
    });

    await writeManifest('ui_kits/app/missing.html');
    const missingResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(id)}/workspace`,
      { method: 'POST' },
    );
    expect(missingResp.status).toBe(201);
    await expect(missingResp.json()).resolves.toMatchObject({
      project: { metadata: { entryFile: 'DESIGN.md' } },
      entryIssue: {
        code: 'MISSING_EDITOR_ENTRY',
        entryFile: 'ui_kits/app/missing.html',
        fallbackFile: 'DESIGN.md',
      },
    });
  });

  it('auto-migrates a legacy external-local symlink before creating its draft workspace', async () => {
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const slug = `legacy-local-${randomUUID()}`;
    const source = await mkdtemp(path.join(tmpdir(), `${slug}-`));
    const installed = path.join(dataDir, 'design-systems', slug);
    const body = '# Legacy external package\n';
    try {
      await writeFile(path.join(source, 'DESIGN.md'), body, 'utf8');
      await writeFile(path.join(source, 'metadata.json'), JSON.stringify({
        title: 'Legacy external package',
        status: 'published',
      }), 'utf8');
      await mkdir(path.dirname(installed), { recursive: true });
      await symlink(source, installed, 'dir');

      const statusResp = await fetch(
        `${baseUrl}/api/design-systems/${encodeURIComponent(`user:${slug}`)}/status`,
      );
      const statusRaw = await statusResp.text();
      expect(statusResp.status, statusRaw).toBe(200);
      const status = JSON.parse(statusRaw) as {
        status: {
          ownership: { ownership: string; migrationStatus: string };
          migration: { status: string };
          published: { status: string };
        };
      };
      expect(status.status.ownership).toMatchObject({
        ownership: 'external-local',
        migrationStatus: 'migrated',
      });
      expect(status.status.migration.status).toBe('legacy-captured');
      expect(status.status.published.status).toBe('legacy-captured');

      const publishedResp = await fetch(
        `${baseUrl}/api/design-systems/${encodeURIComponent(`user:${slug}`)}?view=published`,
      );
      expect(publishedResp.status).toBe(200);
      const published = (await publishedResp.json()) as { body: string };
      expect(published.body).toBe(body);
    } finally {
      await rm(installed, { force: true });
      await rm(source, { recursive: true, force: true });
    }
  });
});
