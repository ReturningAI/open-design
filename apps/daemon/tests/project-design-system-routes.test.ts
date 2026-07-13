import type http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { acquireDesignSystemMutationLock } from '../src/design-systems/state-store.js';
import { startServer } from '../src/server.js';

async function treeDigest(root: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(dir, entry.name);
      hash.update(path.relative(root, absolute));
      if (entry.isDirectory()) await visit(absolute);
      else hash.update(await readFile(absolute));
    }
  }
  await visit(root);
  return hash.digest('hex');
}

describe('project design system route gates', () => {
  let server: http.Server;
  let baseUrl: string;
  const projectsToClean: string[] = [];
  const designSystemsToClean: string[] = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    for (const id of projectsToClean.splice(0)) {
      await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    for (const id of designSystemsToClean.splice(0)) {
      await fetch(`${baseUrl}/api/design-systems/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function uniqueId(prefix: string): string {
    return `${prefix}-${randomUUID()}`;
  }

  async function createUserDesignSystem(status: 'draft' | 'published') {
    const resp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Route Gate ${uniqueId(status)}`,
        summary: 'Route-level design system usage guard.',
        status,
      }),
    });
    expect(resp.status).toBe(201);
    const body = (await resp.json()) as {
      designSystem: { id: string; status: string };
    };
    designSystemsToClean.push(body.designSystem.id);
    return body.designSystem;
  }

  async function createProject(body: Record<string, unknown>) {
    return fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function writeProjectText(projectId: string, name: string, content: string) {
    const resp = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, content }),
    });
    expect(resp.status).toBe(200);
  }

  async function readProjectText(projectId: string, name: string) {
    const resp = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/files/${name}`);
    expect(resp.status).toBe(200);
    return resp.text();
  }

  it('syncs an external-local package into its draft without writing back to the source', async () => {
    const sourceDir = mkdtempSync(path.join(tmpdir(), 'od-external-sync-'));
    tempDirs.push(sourceDir);
    await mkdir(path.join(sourceDir, 'styles'), { recursive: true });
    await mkdir(path.join(sourceDir, 'assets'), { recursive: true });
    await writeFile(path.join(sourceDir, 'DESIGN.md'), '# External Sync Fixture\n', 'utf8');
    await writeFile(path.join(sourceDir, 'tokens.css'), ':root { --surface: #ffffff; }\n', 'utf8');
    await writeFile(
      path.join(sourceDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 'od-design-system-project/v1',
        id: path.basename(sourceDir),
        name: 'External Sync Fixture',
        category: 'Custom',
        files: { design: 'DESIGN.md', tokens: 'tokens.css' },
        assetsDir: 'assets',
      }),
      'utf8',
    );
    await writeFile(path.join(sourceDir, '.package-note'), Buffer.from([0, 255, 17, 34]));
    await writeFile(path.join(sourceDir, 'assets', 'logo.bin'), Buffer.from([0, 255, 17, 34]));
    await writeFile(path.join(sourceDir, 'styles', 'tokens.css'), ':root { --brand: #112233; }\n', 'utf8');

    const installResp = await fetch(`${baseUrl}/api/design-systems/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'local', path: sourceDir }),
    });
    expect(installResp.status).toBe(200);
    const installed = (await installResp.json()) as { designSystem: { id: string } };
    const sourceBeforeOpen = await treeDigest(sourceDir);

    const firstOpenResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/workspace`,
      { method: 'POST' },
    );
    expect(firstOpenResp.status).toBe(201);
    const firstOpen = (await firstOpenResp.json()) as {
      project: { id: string };
      sync: { plan: { status: string }; finalPlan: { status: string } };
    };
    projectsToClean.push(firstOpen.project.id);
    expect(firstOpen.sync.plan.status).toBe('source-ahead');
    expect(firstOpen.sync.finalPlan.status).toBe('clean');

    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const workspaceDir = path.join(dataDir, 'projects', firstOpen.project.id);
    expect(await readFile(path.join(workspaceDir, '.package-note'))).toEqual(
      Buffer.from([0, 255, 17, 34]),
    );
    expect(await readFile(path.join(workspaceDir, 'styles', 'tokens.css'), 'utf8')).toContain('#112233');
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeOpen);

    const sourceBeforeReadRoutes = await treeDigest(sourceDir);
    for (const suffix of ['preview', 'showcase', 'files']) {
      const readResp = await fetch(
        `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/${suffix}`,
      );
      expect(readResp.status, suffix).toBe(200);
    }
    const fileResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/file?path=DESIGN.md`,
    );
    expect(fileResp.status).toBe(200);
    const staticResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/static?path=assets%2Flogo.bin`,
    );
    expect(staticResp.status).toBe(200);
    expect(Buffer.from(await staticResp.arrayBuffer())).toEqual(Buffer.from([0, 255, 17, 34]));
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeReadRoutes);

    await writeFile(path.join(sourceDir, 'styles', 'tokens.css'), ':root { --brand: #445566; }\n', 'utf8');
    const sourceBeforeRefresh = await treeDigest(sourceDir);
    const refreshResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/workspace`,
      { method: 'POST' },
    );
    expect(refreshResp.status).toBe(201);
    const refreshed = (await refreshResp.json()) as {
      sync: { plan: { status: string }; finalPlan: { status: string } };
    };
    expect(refreshed.sync.plan.status).toBe('source-ahead');
    expect(refreshed.sync.finalPlan.status).toBe('clean');
    expect(await readFile(path.join(workspaceDir, 'styles', 'tokens.css'), 'utf8')).toContain('#445566');
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeRefresh);

    await writeFile(path.join(workspaceDir, 'styles', 'tokens.css'), ':root { --brand: draft-edit; }\n', 'utf8');
    await writeFile(path.join(sourceDir, 'styles', 'tokens.css'), ':root { --brand: source-edit; }\n', 'utf8');
    const sourceBeforeConflict = await treeDigest(sourceDir);
    const conflictResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/workspace`,
      { method: 'POST' },
    );
    expect(conflictResp.status).toBe(201);
    const conflict = (await conflictResp.json()) as {
      sync: { plan: { status: string; conflicts: string[] }; finalPlan: { status: string } };
    };
    expect(conflict.sync.plan.status).toBe('diverged');
    expect(conflict.sync.plan.conflicts).toEqual(['styles/tokens.css']);
    expect(conflict.sync.finalPlan.status).toBe('diverged');
    expect(await readFile(path.join(workspaceDir, 'styles', 'tokens.css'), 'utf8')).toContain('draft-edit');
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeConflict);

    const sourceBeforeLegacyWrites = await treeDigest(sourceDir);
    const patchResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'External Draft Renamed',
          body: '# Draft-only body\n',
        }),
      },
    );
    expect(patchResp.status).toBe(200);
    await expect(readFile(path.join(workspaceDir, 'DESIGN.md'), 'utf8')).resolves.toBe(
      '# Draft-only body\n',
    );
    await expect(readFile(path.join(sourceDir, 'DESIGN.md'), 'utf8')).resolves.toBe(
      '# External Sync Fixture\n',
    );
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeLegacyWrites);

    const revisionJobResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/revision-jobs`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ feedback: 'Increase contrast in the draft.' }),
      },
    );
    expect(revisionJobResp.status).toBe(202);
    const revisionJob = (await revisionJobResp.json()) as { job: { id: string } };
    let completedJob: { status: string; revisionId?: string } | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const jobResp = await fetch(
        `${baseUrl}/api/design-systems/generation-jobs/${encodeURIComponent(revisionJob.job.id)}`,
      );
      const body = (await jobResp.json()) as { job?: { status: string; revisionId?: string } };
      if (body.job?.status === 'succeeded' || body.job?.status === 'failed') {
        completedJob = body.job;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(completedJob?.status).toBe('succeeded');
    expect(completedJob?.revisionId).toBeTruthy();

    const acceptResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}/revisions/${encodeURIComponent(completedJob?.revisionId ?? '')}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'accepted' }),
      },
    );
    expect(acceptResp.status).toBe(200);
    await expect(readFile(path.join(workspaceDir, 'DESIGN.md'), 'utf8')).resolves.toContain(
      'Increase contrast in the draft.',
    );
    await expect(readFile(path.join(sourceDir, 'DESIGN.md'), 'utf8')).resolves.toBe(
      '# External Sync Fixture\n',
    );
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeLegacyWrites);

    const deleteResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(installed.designSystem.id)}`,
      { method: 'DELETE' },
    );
    expect(deleteResp.status).toBe(204);
    await expect(treeDigest(sourceDir)).resolves.toBe(sourceBeforeConflict);
  });

  it('rejects draft design systems when creating a project', async () => {
    const draft = await createUserDesignSystem('draft');
    const id = uniqueId('project-draft-ds');

    const resp = await createProject({
      id,
      name: 'Draft Design System Project',
      designSystemId: draft.id,
    });

    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error?: { message?: string } };
    expect(body.error?.message).toMatch(/draft design systems cannot be used/i);
  });

  it('allows published design systems when creating a project', async () => {
    const published = await createUserDesignSystem('published');
    const id = uniqueId('project-published-ds');

    const resp = await createProject({
      id,
      name: 'Published Design System Project',
      designSystemId: published.id,
    });

    expect(resp.status).toBe(200);
    projectsToClean.push(id);
    const body = (await resp.json()) as {
      project: { id: string; designSystemId: string | null };
    };
    expect(body.project.designSystemId).toBe(published.id);
  });

  it('preserves a pending first agent task when a design-system workspace is re-opened', async () => {
    const draft = await createUserDesignSystem('draft');

    const workspaceResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(workspaceResp.status).toBe(201);
    const workspaceBody = (await workspaceResp.json()) as {
      project: { id: string; pendingPrompt?: string | null };
    };
    const projectId = workspaceBody.project.id;
    projectsToClean.push(projectId);

    const prompt =
      'Create this project as a complete Open Design design system workspace.';
    const patchResp = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pendingPrompt: prompt }),
    });
    expect(patchResp.status).toBe(200);

    const reopenedResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(reopenedResp.status).toBe(201);
    const reopenedBody = (await reopenedResp.json()) as {
      project: { id: string; pendingPrompt?: string | null };
    };

    expect(reopenedBody.project.id).toBe(projectId);
    expect(reopenedBody.project.pendingPrompt).toBe(prompt);
  });

  it('returns a typed 409 and preserves bytes when an editor write races a design-system mutation', async () => {
    const draft = await createUserDesignSystem('draft');
    const workspaceResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(workspaceResp.status).toBe(201);
    const workspaceBody = (await workspaceResp.json()) as { project: { id: string } };
    const projectId = workspaceBody.project.id;
    projectsToClean.push(projectId);
    await writeProjectText(projectId, 'DESIGN.md', '# Before lock\n');

    const runtimeDataDir = process.env.OD_DATA_DIR;
    if (!runtimeDataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const release = acquireDesignSystemMutationLock(runtimeDataDir, draft.id);
    try {
      const response = await fetch(
        `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/files`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'DESIGN.md', content: '# During lock\n' }),
        },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'DESIGN_SYSTEM_BUSY' },
      });
      await expect(readProjectText(projectId, 'DESIGN.md')).resolves.toBe('# Before lock\n');
    } finally {
      release();
    }
  });

  it('audits generated design-system package files from the project workspace', async () => {
    const projectId = uniqueId('project-ds-audit');
    const createResp = await createProject({
      id: projectId,
      name: 'Package Audit Project',
      skillId: null,
      designSystemId: null,
    });
    expect(createResp.status).toBe(200);
    projectsToClean.push(projectId);

    await writeProjectText(projectId, 'DESIGN.md', '# Package Audit Project\n\nOnly the rules file exists so far.\n');

    const auditResp = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/design-system-package-audit`,
    );
    expect(auditResp.status).toBe(200);
    const body = (await auditResp.json()) as {
      audit: {
        ok: boolean;
        filesInspected: number;
        errors: Array<{ code: string; path?: string }>;
      };
    };

    expect(body.audit.ok).toBe(false);
    expect(body.audit.filesInspected).toBeGreaterThan(0);
    expect(body.audit.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'missing_required_file', path: 'README.md' }),
        expect.objectContaining({ code: 'missing_required_file', path: 'SKILL.md' }),
      ]),
    );
  });

  it('preserves unmanaged legacy artifact names instead of deleting them heuristically', async () => {
    const draft = await createUserDesignSystem('draft');

    const workspaceResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(workspaceResp.status).toBe(201);
    const workspaceBody = (await workspaceResp.json()) as {
      project: { id: string };
    };
    const projectId = workspaceBody.project.id;
    projectsToClean.push(projectId);

    await writeProjectText(
      projectId,
      'preview/typography-scale.html',
      '<!doctype html><html><body>old type</body></html>',
    );
    await writeProjectText(
      projectId,
      'preview/colors-ui-palette.html',
      '<!doctype html><html><body>old colors</body></html>',
    );
    await writeProjectText(
      projectId,
      'ui_kits/generated_interface/index.html',
      '<!doctype html><html><body>old app</body></html>',
    );

    const reopenedResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(reopenedResp.status).toBe(201);
    const reopenedBody = (await reopenedResp.json()) as {
      files: Array<{ path: string }>;
    };
    const paths = reopenedBody.files.map((file) => file.path);

    expect(paths).toEqual(expect.arrayContaining([
      'preview/typography-specimens.html',
      'preview/colors-primary.html',
      'ui_kits/app/index.html',
    ]));
    expect(paths).toEqual(expect.arrayContaining([
      'preview/typography-scale.html',
      'preview/colors-ui-palette.html',
      'ui_kits/generated_interface/index.html',
    ]));
  });

  it('preserves edited workspace docs instead of rewriting legacy references heuristically', async () => {
    const draft = await createUserDesignSystem('draft');

    const workspaceResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(workspaceResp.status).toBe(201);
    const workspaceBody = (await workspaceResp.json()) as {
      project: { id: string };
    };
    const projectId = workspaceBody.project.id;
    projectsToClean.push(projectId);

    await writeProjectText(
      projectId,
      'README.md',
      '# Stale README\n\nReview preview/typography-scale.html and ui_kits/generated_interface/index.html.\n',
    );
    await writeProjectText(
      projectId,
      'SKILL.md',
      '# Stale Skill\n\nUse preview/colors-ui-palette.html and ui_kits/generated_interface/.\n',
    );

    const reopenedResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(draft.id)}/workspace`,
      { method: 'POST' },
    );
    expect(reopenedResp.status).toBe(201);

    const readme = await readProjectText(projectId, 'README.md');
    const skill = await readProjectText(projectId, 'SKILL.md');
    expect(readme).toBe('# Stale README\n\nReview preview/typography-scale.html and ui_kits/generated_interface/index.html.\n');
    expect(skill).toBe('# Stale Skill\n\nUse preview/colors-ui-palette.html and ui_kits/generated_interface/.\n');
  });

  it('downloads a user design system as a .zip carrying an injected SKILLS.md', async () => {
    const published = await createUserDesignSystem('published');

    const resp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(published.id)}/archive`,
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toContain('application/zip');
    expect(resp.headers.get('content-disposition')).toMatch(/attachment/i);

    const buffer = Buffer.from(await resp.arrayBuffer());
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map((entry) => entry.name);
    expect(names).toContain('DESIGN.md');
    expect(names).toContain('SKILLS.md');

    const skills = await zip.file('SKILLS.md')!.async('string');
    expect(skills).toContain('https://github.com/nexu-io/open-design');
  });

  it('returns 404 when downloading a non-user design system archive', async () => {
    const resp = await fetch(`${baseUrl}/api/design-systems/airbnb/archive`);
    expect(resp.status).toBe(404);
  });

  it('rejects patching an existing project to a draft design system', async () => {
    const draft = await createUserDesignSystem('draft');
    const id = uniqueId('project-patch-draft-ds');
    const createResp = await createProject({ id, name: 'Patch Guard Project' });
    expect(createResp.status).toBe(200);
    projectsToClean.push(id);

    const resp = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ designSystemId: draft.id }),
    });

    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error?: { message?: string } };
    expect(body.error?.message).toMatch(/draft design systems cannot be used/i);
  });

  it('rejects draft design systems when importing a folder as a project', async () => {
    const draft = await createUserDesignSystem('draft');
    const folder = mkdtempSync(path.join(tmpdir(), 'od-import-draft-ds-'));
    tempDirs.push(folder);
    await writeFile(path.join(folder, 'index.html'), '<!doctype html>');

    const resp = await fetch(`${baseUrl}/api/import/folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseDir: folder,
        name: 'Imported Draft Design System Project',
        designSystemId: draft.id,
      }),
    });

    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error?: { message?: string } };
    expect(body.error?.message).toMatch(/draft design systems cannot be used/i);
  });
});
