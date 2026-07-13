import type http from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Workspace names are draft-owned state. Opening or renaming a workspace must
// never write through to the source package, including external-local sources.
describe('PATCH /api/projects/:id design-system workspace rename', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const { startServer } = await import('../../src/server.js');
    const started = (await startServer({ port: 0, returnServer: true })) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(() => {
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function createWorkspaceProject(title: string): Promise<{
    designSystemId: string;
    projectId: string;
  }> {
    const createResp = await fetch(`${baseUrl}/api/design-systems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as { designSystem: { id: string } };
    const designSystemId = created.designSystem.id;

    const workspaceResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(designSystemId)}/workspace`,
      { method: 'POST' },
    );
    expect(workspaceResp.status).toBe(201);
    const workspace = (await workspaceResp.json()) as { project: { id: string } };
    return { designSystemId, projectId: workspace.project.id };
  }

  async function designSystemTitle(designSystemId: string): Promise<string | undefined> {
    const resp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(designSystemId)}`,
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { designSystem: { title?: string } };
    return body.designSystem.title;
  }

  it('a rename survives the next workspace ensure (the original bug)', async () => {
    const { designSystemId, projectId } = await createWorkspaceProject('Rename Survives');
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const sourceDir = path.join(dataDir, 'design-systems', designSystemId.slice('user:'.length));
    const sourceBefore = {
      design: await readFile(path.join(sourceDir, 'DESIGN.md')),
      metadata: await readFile(path.join(sourceDir, 'metadata.json')),
    };

    const patchResp = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed Workspace' }),
    });
    expect(patchResp.status).toBe(200);
    expect(await designSystemTitle(designSystemId)).toBe('Rename Survives');

    // Re-open the workspace: the ensure-sync must reinforce the rename,
    // not re-stamp the stale title over it.
    const ensureResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(designSystemId)}/workspace`,
      { method: 'POST' },
    );
    expect(ensureResp.status).toBe(201);
    const ensured = (await ensureResp.json()) as { project: { name: string } };
    expect(ensured.project.name).toBe('Renamed Workspace');
    expect(await readFile(path.join(sourceDir, 'DESIGN.md'))).toEqual(sourceBefore.design);
    expect(await readFile(path.join(sourceDir, 'metadata.json'))).toEqual(sourceBefore.metadata);
  });

  it('does not rename a design system the same PATCH detaches from', async () => {
    const { designSystemId, projectId } = await createWorkspaceProject('Detach Keeps Title');

    const patchResp = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Detached Name', designSystemId: null }),
    });
    expect(patchResp.status).toBe(200);
    const patched = (await patchResp.json()) as {
      project: { name: string; designSystemId?: string | null };
    };
    expect(patched.project.name).toBe('Detached Name');
    expect(patched.project.designSystemId ?? null).toBeNull();

    // The design system the project just left keeps its own title.
    expect(await designSystemTitle(designSystemId)).toBe('Detach Keeps Title');
  });

  it('does not rename the design system a PATCH is switching away from', async () => {
    const { designSystemId: oldId, projectId } = await createWorkspaceProject('Old Binding');
    const { designSystemId: newId } = await createWorkspaceProject('New Binding');

    // Draft design systems cannot be bound to projects; publish the target
    // so the rebind passes validateProjectDesignSystemId.
    const publishResp = await fetch(
      `${baseUrl}/api/design-systems/${encodeURIComponent(newId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'published' }),
      },
    );
    expect(publishResp.status).toBe(200);

    const patchResp = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Switched Name', designSystemId: newId }),
    });
    expect(patchResp.status).toBe(200);

    // Project-row changes never write through to either package.
    expect(await designSystemTitle(oldId)).toBe('Old Binding');
    expect(await designSystemTitle(newId)).toBe('New Binding');
  });

  it('renames the draft row even when its source package is unavailable', async () => {
    const { projectId } = await createWorkspaceProject('Broken Binding');

    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    // ds-<dirId> project ids mirror user:<dirId> design-system ids.
    const dirId = projectId.replace(/^ds-/, '');
    await rm(path.join(dataDir, 'design-systems', dirId), { recursive: true, force: true });

    const patchResp = await fetch(`${baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Draft Rename' }),
    });
    expect(patchResp.status).toBe(200);

    const detailResp = await fetch(`${baseUrl}/api/projects/${projectId}`);
    expect(detailResp.status).toBe(200);
    const detail = (await detailResp.json()) as { project: { name: string } };
    expect(detail.project.name).toBe('Draft Rename');
  });
});
