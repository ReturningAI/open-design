import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import express from 'express';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { installFromTarget } from '../src/library-install.js';
import { createUserDesignSystem, listDesignSystems } from '../src/design-systems/index.js';
import { importLocalDesignSystemProject } from '../src/design-systems/import.js';
import { registerStaticResourceRoutes } from '../src/routes/static-resource.js';
import {
  classifyDesignSystemOwnership,
  designSystemStateDir,
  getDesignSystemOwnershipStatus,
  migrateLegacyDesignSystemOwnership,
  readDesignSystemOwnership,
  registerDesignSystemOwnership,
} from '../src/design-systems/state-store.js';

const execFileAsync = promisify(execFile);

async function treeDigest(root: string): Promise<string> {
  const hash = createHash('sha256');

  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute);
      hash.update(relative);
      if (entry.isDirectory()) {
        await visit(absolute);
      } else {
        hash.update(await readFile(absolute));
      }
    }
  }

  await visit(root);
  return hash.digest('hex');
}

describe('design-system ownership provenance', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('returns canonical external-local ownership without changing the source package', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-ownership-install-'));
    roots.push(root);
    const source = path.join(root, 'returning-ai');
    const userDesignSystems = path.join(root, 'runtime', 'design-systems');
    await mkdir(source, { recursive: true });
    await mkdir(userDesignSystems, { recursive: true });
    await writeFile(path.join(source, 'DESIGN.md'), '# ReturningAI\n', 'utf8');
    await writeFile(path.join(source, 'logo.bin'), Buffer.from([0, 255, 17, 34]));
    const canonicalSource = await realpath(source);
    const before = await treeDigest(source);

    const result = await installFromTarget(
      { source: 'local', path: source },
      userDesignSystems,
      'design-system',
    );

    expect(result).toMatchObject({
      ok: true,
      sourceKind: 'external-local',
      canonicalLocator: canonicalSource,
    });
    expect(result.ok && result.locatorFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.ok && result.locatorFingerprint).not.toContain(source);
    await expect(treeDigest(source)).resolves.toBe(before);
  });

  it('returns canonical external-github ownership from a GitHub install', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-ownership-github-install-'));
    roots.push(root);
    const binDir = path.join(root, 'bin');
    const userDesignSystems = path.join(root, 'runtime', 'design-systems');
    await mkdir(binDir, { recursive: true });
    await mkdir(userDesignSystems, { recursive: true });
    const fakeGit = path.join(binDir, 'git');
    await writeFile(fakeGit, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dest = process.argv[process.argv.length - 1];
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, 'DESIGN.md'), '# GitHub fixture\\n');
`, 'utf8');
    await chmod(fakeGit, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ''}`;

    try {
      const result = await installFromTarget(
        { source: 'github', url: 'https://github.com/Acme/system.git' },
        userDesignSystems,
        'design-system',
      );
      expect(result).toMatchObject({
        ok: true,
        sourceKind: 'external-github',
        canonicalLocator: 'https://github.com/Acme/system',
      });
      expect(result.ok && result.locatorFingerprint).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('persists first-known ownership under the daemon runtime root and is idempotent', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-ownership-register-'));
    roots.push(root);
    const runtimeDataDir = path.join(root, 'runtime');
    const source = path.join(root, 'source');
    await mkdir(source, { recursive: true });
    const canonicalSource = await realpath(source);

    const first = await registerDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:returning-ai',
      ownership: 'external-local',
      canonicalLocator: canonicalSource,
    });
    const second = await registerDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:returning-ai',
      ownership: 'external-local',
      canonicalLocator: canonicalSource,
    });

    expect(second).toEqual(first);
    expect(first.source?.locatorFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(first.source?.canonicalLocator).toBe(canonicalSource);
    expect(first.ownershipMigration.status).toBe('registered');
    await expect(
      readFile(
        path.join(runtimeDataDir, 'design-system-state', 'user%3Areturning-ai', 'state.json'),
        'utf8',
      ),
    ).resolves.toContain('external-local');

    await expect(registerDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:returning-ai',
      ownership: 'daemon-created',
    })).rejects.toThrow(/already registered/i);
  });

  it('rejects incomplete external provenance and state-path traversal identifiers', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-ownership-invalid-'));
    roots.push(root);
    const runtimeDataDir = path.join(root, 'runtime');

    await expect(registerDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:missing-source',
      ownership: 'external-local',
    })).rejects.toThrow(/canonical locator/i);
    expect(() => designSystemStateDir(runtimeDataDir, '..')).toThrow(/identifier/i);
  });

  it('persists local install ownership before the HTTP route returns success', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-ownership-route-'));
    roots.push(root);
    const source = path.join(root, 'returning-ai');
    const runtimeDataDir = path.join(root, 'runtime');
    const userDesignSystemsDir = path.join(runtimeDataDir, 'design-systems');
    await mkdir(source, { recursive: true });
    await mkdir(userDesignSystemsDir, { recursive: true });
    await writeFile(path.join(source, 'DESIGN.md'), '# ReturningAI\n', 'utf8');
    const before = await treeDigest(source);

    const app = express();
    app.use(express.json());
    registerStaticResourceRoutes(app, {
      http: {
        createSseResponse: () => undefined,
        isLocalSameOrigin: () => true,
        requireLocalDaemonRequest: (_req: unknown, _res: unknown, next: () => void) => next(),
        resolvedPortRef: { current: 0 },
        sendApiError: (res: express.Response, status: number, code: string, message: string) =>
          res.status(status).json({ error: message, code }),
        sendLiveArtifactRouteError: () => undefined,
        sendMulterError: () => undefined,
      },
      paths: {
        ARTIFACTS_DIR: path.join(runtimeDataDir, 'artifacts'),
        BRANDS_DIR: path.join(runtimeDataDir, 'brands'),
        BUNDLED_PETS_DIR: path.join(root, 'pets'),
        CRAFT_DIR: path.join(root, 'craft'),
        DESIGN_SYSTEMS_DIR: path.join(root, 'built-in-design-systems'),
        DESIGN_TEMPLATES_DIR: path.join(root, 'design-templates'),
        LIBRARY_DIR: path.join(runtimeDataDir, 'library'),
        OD_BIN: path.join(root, 'od'),
        PROJECT_ROOT: root,
        PROJECTS_DIR: path.join(runtimeDataDir, 'projects'),
        PROMPT_TEMPLATES_DIR: path.join(root, 'prompt-templates'),
        RUNTIME_DATA_DIR: runtimeDataDir,
        RUNTIME_DATA_DIR_CANONICAL: runtimeDataDir,
        SKILLS_DIR: path.join(root, 'skills'),
        USER_DESIGN_SYSTEMS_DIR: userDesignSystemsDir,
        USER_DESIGN_TEMPLATES_DIR: path.join(runtimeDataDir, 'design-templates'),
        USER_SKILLS_DIR: path.join(runtimeDataDir, 'skills'),
      },
      resources: {
        listAllDesignSystems: () => listDesignSystems(userDesignSystemsDir, {
          idPrefix: 'user:',
          source: 'user',
          isEditable: true,
          defaultStatus: 'draft',
        }),
        listAllSkills: async () => [],
        listAllDesignTemplates: async () => [],
        listAllSkillLikeEntries: async () => [],
        mimeFor: () => 'application/octet-stream',
      },
    });
    type RouteLayer = {
      route?: { path: string; stack: Array<{ handle: (req: unknown, res: unknown) => Promise<void> }> };
    };
    const layers = (app as unknown as { router: { stack: RouteLayer[] } }).router.stack;
    const route = layers.find((layer) => layer.route?.path === '/api/design-systems/install')?.route;
    expect(route).toBeDefined();
    let responseStatus = 200;
    let responseBody: unknown;
    const response = {
      status(code: number) {
        responseStatus = code;
        return this;
      },
      json(body: unknown) {
        responseBody = body;
        return this;
      },
    };
    await route!.stack[0]!.handle({ body: { source: 'local', path: source }, params: {} }, response);

    expect(responseStatus, JSON.stringify(responseBody)).toBe(200);
    expect(await readDesignSystemOwnership(runtimeDataDir, 'user:returning-ai')).toMatchObject({
      ownership: 'external-local',
      source: { canonicalLocator: await realpath(source) },
    });
    await expect(treeDigest(source)).resolves.toBe(before);
  });

  it('persists daemon-created and Brand-owned creation at the creation seam', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-ownership-create-'));
    roots.push(root);
    const runtimeDataDir = path.join(root, 'runtime');
    const userDesignSystemsRoot = path.join(runtimeDataDir, 'design-systems');

    const created = await createUserDesignSystem(
      userDesignSystemsRoot,
      { title: 'Agent Created', status: 'draft' },
      { runtimeDataDir, ownership: 'daemon-created', draftProjectId: 'ds-agent-created' },
    );
    const brand = await createUserDesignSystem(
      userDesignSystemsRoot,
      { title: 'Acme Brand', category: 'Brands', status: 'draft' },
      { runtimeDataDir, ownership: 'brand-owned', draftProjectId: 'brand-acme' },
    );

    expect(await readDesignSystemOwnership(runtimeDataDir, created.id)).toMatchObject({
      ownership: 'daemon-created',
      draftProjectId: 'ds-agent-created',
    });
    expect(await readDesignSystemOwnership(runtimeDataDir, brand.id)).toMatchObject({
      ownership: 'brand-owned',
      draftProjectId: 'brand-acme',
    });
  });

  it.each([
    ['local', 'external-local'],
    ['github', 'external-github'],
    ['shadcn', 'daemon-created'],
  ] as const)('persists %s import ownership without changing source bytes', async (sourceType, ownership) => {
    const root = await mkdtemp(path.join(tmpdir(), `od-ownership-import-${sourceType}-`));
    roots.push(root);
    const runtimeDataDir = path.join(root, 'runtime');
    const source = path.join(root, 'source-kit');
    const userDesignSystemsRoot = path.join(runtimeDataDir, 'design-systems');
    await mkdir(path.join(source, 'styles'), { recursive: true });
    await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: `${sourceType}-kit` }), 'utf8');
    await writeFile(path.join(source, 'styles', 'tokens.css'), ':root { --color-primary: #112233; }', 'utf8');
    const before = await treeDigest(source);
    const sourceEvidence = sourceType === 'local'
      ? { type: 'local' as const, path: await realpath(source) }
      : sourceType === 'github'
        ? { type: 'github' as const, url: 'https://github.com/acme/kit.git', commit: 'abc123' }
        : { type: 'shadcn' as const, reference: 'acme/kit/theme' };

    const imported = await importLocalDesignSystemProject(source, userDesignSystemsRoot, {
      runtimeDataDir,
      source: sourceEvidence,
    });

    expect(await readDesignSystemOwnership(runtimeDataDir, `user:${imported.id}`)).toMatchObject({
      ownership,
    });
    await expect(treeDigest(source)).resolves.toBe(before);
  });
});

describe('one-time legacy ownership migration', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function fixture(prefix: string): Promise<{ root: string; runtimeDataDir: string }> {
    const root = await mkdtemp(path.join(tmpdir(), prefix));
    roots.push(root);
    const runtimeDataDir = path.join(root, 'runtime');
    await mkdir(runtimeDataDir, { recursive: true });
    return { root, runtimeDataDir };
  }

  it('classifies the ReturningAI-style external symlink without changing source bytes', async () => {
    const { root, runtimeDataDir } = await fixture('od-ownership-symlink-');
    const source = path.join(root, 'returning-ai');
    const installed = path.join(runtimeDataDir, 'design-systems', 'returning-ai');
    await mkdir(source, { recursive: true });
    await mkdir(path.dirname(installed), { recursive: true });
    await writeFile(path.join(source, 'DESIGN.md'), '# ReturningAI\n', 'utf8');
    await writeFile(path.join(source, 'assets.bin'), Buffer.from([0, 1, 254, 255]));
    await symlink(source, installed, 'junction');
    const before = await treeDigest(source);

    const migrated = await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:returning-ai',
      installedDir: installed,
    });

    expect(migrated.ownership).toBe('external-local');
    expect(migrated.source?.canonicalLocator).toBe(await realpath(source));
    expect(migrated.source?.locatorFingerprint).toMatch(/^[a-f0-9]{64}$/);
    await expect(treeDigest(source)).resolves.toBe(before);
    expect(await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:returning-ai',
      installedDir: installed,
      brandDesignSystemIds: ['user:returning-ai'],
    })).toEqual(migrated);
  });

  it('classifies a non-symlink Git checkout from canonical origin evidence', async () => {
    const { root, runtimeDataDir } = await fixture('od-ownership-git-');
    const installed = path.join(root, 'github-package');
    await mkdir(installed, { recursive: true });
    await writeFile(path.join(installed, 'DESIGN.md'), '# Git package\n', 'utf8');
    await execFileAsync('git', ['init', '-q', installed]);
    await execFileAsync('git', ['-C', installed, 'remote', 'add', 'origin', 'https://github.com/acme/system.git']);
    const before = await treeDigest(installed);

    const migrated = await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:github-package',
      installedDir: installed,
    });

    expect(migrated).toMatchObject({
      ownership: 'external-github',
      source: { canonicalLocator: 'https://github.com/acme/system' },
    });
    await expect(treeDigest(installed)).resolves.toBe(before);
  });

  it('classifies Brand and proven OpenDesign creation evidence', async () => {
    const { runtimeDataDir } = await fixture('od-ownership-owned-');
    const brandDir = path.join(runtimeDataDir, 'design-systems', 'brand-acme');
    const createdDir = path.join(runtimeDataDir, 'design-systems', 'created-kit');
    await mkdir(brandDir, { recursive: true });
    await mkdir(createdDir, { recursive: true });
    await writeFile(path.join(brandDir, 'DESIGN.md'), '# Brand\n', 'utf8');
    await writeFile(path.join(createdDir, 'DESIGN.md'), '# Created\n', 'utf8');

    const brand = await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:brand-acme',
      installedDir: brandDir,
      brandDesignSystemIds: ['user:brand-acme'],
    });
    const created = await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:created-kit',
      installedDir: createdDir,
      creationEvidence: {
        createdByOpenDesign: true,
        designSystemId: 'user:created-kit',
        projectDesignSystemId: 'user:created-kit',
        projectId: 'ds-created-kit',
      },
    });

    expect(brand.ownership).toBe('brand-owned');
    expect(created).toMatchObject({ ownership: 'daemon-created', draftProjectId: 'ds-created-kit' });
  });

  it('classifies a bundled directory only from an explicit built-in root', async () => {
    const { root, runtimeDataDir } = await fixture('od-ownership-built-in-');
    const builtInRoot = path.join(root, 'bundled-design-systems');
    const installedDir = path.join(builtInRoot, 'default');
    await mkdir(installedDir, { recursive: true });
    await writeFile(path.join(installedDir, 'DESIGN.md'), '# Default\n', 'utf8');

    const migrated = await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'default',
      installedDir,
      builtInRoots: [builtInRoot],
    });

    expect(migrated).toMatchObject({
      ownership: 'built-in',
      ownershipMigration: { status: 'migrated' },
    });
  });

  it.each([
    ['ambiguous overlap', 'ambiguous-evidence'],
    ['moved local source', 'moved-source'],
    ['changed Git remote', 'changed-remote'],
    ['missing creation evidence', 'missing-evidence'],
    ['unsafe filesystem path', 'unsafe-path'],
  ])('fails closed for %s', async (scenario, expectedReason) => {
    const { root, runtimeDataDir } = await fixture('od-ownership-unknown-');
    let installedDir = path.join(root, 'package');
    const input: Parameters<typeof migrateLegacyDesignSystemOwnership>[0] = {
      runtimeDataDir,
      designSystemId: `user:${expectedReason}`,
      installedDir,
    };

    if (scenario === 'ambiguous overlap') {
      const target = path.join(root, 'target');
      installedDir = path.join(runtimeDataDir, 'design-systems', 'ambiguous');
      await mkdir(target, { recursive: true });
      await mkdir(path.dirname(installedDir), { recursive: true });
      await writeFile(path.join(target, 'DESIGN.md'), '# target\n', 'utf8');
      await symlink(target, installedDir, 'junction');
      input.installedDir = installedDir;
      input.brandDesignSystemIds = [input.designSystemId];
    } else if (scenario === 'moved local source') {
      const target = path.join(root, 'gone');
      await mkdir(path.dirname(installedDir), { recursive: true });
      await symlink(target, installedDir, 'junction');
      input.expectedSource = { ownership: 'external-local', canonicalLocator: target };
    } else if (scenario === 'changed Git remote') {
      await mkdir(installedDir, { recursive: true });
      await execFileAsync('git', ['init', '-q', installedDir]);
      await execFileAsync('git', ['-C', installedDir, 'remote', 'add', 'origin', 'https://github.com/acme/changed.git']);
      input.expectedSource = {
        ownership: 'external-github',
        canonicalLocator: 'https://github.com/acme/original',
      };
    } else if (scenario === 'missing creation evidence') {
      installedDir = path.join(runtimeDataDir, 'design-systems', 'unproven');
      await mkdir(installedDir, { recursive: true });
      input.installedDir = installedDir;
    } else {
      input.installedDir = path.parse(runtimeDataDir).root;
    }

    const migrated = await migrateLegacyDesignSystemOwnership(input);
    expect(migrated).toMatchObject({
      ownership: 'ownership-unknown',
      ownershipMigration: { status: 'ownership-unknown', reason: expectedReason },
    });
    expect((await getDesignSystemOwnershipStatus(runtimeDataDir, input.designSystemId))).toMatchObject({
      ownership: 'ownership-unknown',
      readOnly: true,
      reason: expectedReason,
    });
  });

  it('requires a verified backup before guarded manual classification', async () => {
    const { root, runtimeDataDir } = await fixture('od-ownership-manual-');
    const installedDir = path.join(root, 'unknown');
    await mkdir(installedDir, { recursive: true });
    const unknown = await migrateLegacyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:unknown',
      installedDir,
    });
    expect(unknown.ownership).toBe('ownership-unknown');

    await expect(classifyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:unknown',
      ownership: 'external-local',
      canonicalLocator: installedDir,
    })).rejects.toThrow(/verified backup/i);

    const classified = await classifyDesignSystemOwnership({
      runtimeDataDir,
      designSystemId: 'user:unknown',
      ownership: 'external-local',
      canonicalLocator: await realpath(installedDir),
      verifiedBackup: { id: 'backup-001', verified: true },
    });
    expect(classified).toMatchObject({
      ownership: 'external-local',
      ownershipMigration: { status: 'manually-classified', backupId: 'backup-001' },
    });
    expect((await readDesignSystemOwnership(runtimeDataDir, 'user:unknown'))).toEqual(classified);
  });
});
