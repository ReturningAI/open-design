import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import type { DesignSystemPublication } from '@open-design/contracts';

import {
  migrateLegacyPublishedDesignSystem,
  publishDesignSystemDraft,
  resolvePublishedDesignSystemRevisionSnapshot,
  resolvePublishedDesignSystemSnapshot,
  type ResolvedPublishedDesignSystemSnapshot,
  unpublishDesignSystemSnapshot,
} from './published-snapshot.js';
import {
  createDesignSystemBackup,
  designSystemStateDir,
  getDesignSystemOwnershipStatus,
  listDesignSystemBackups,
  migrateLegacyDesignSystemOwnership,
  readDesignSystemOwnership,
  restoreDesignSystemBackup,
  type DesignSystemMetadataPair,
} from './state-store.js';
import { applyDesignSystemWorkspaceSync, inspectDesignSystemWorkspaceSync } from './workspace-sync.js';
import {
  prepareDesignTokenContractRebuildFromDirectory,
  type DesignTokenContractRebuildPreparation,
} from './token-contract-rebuild.js';
import type {
  DesignSystemEditorEntryIssue,
  DesignSystemRevision,
  DesignSystemRevisionFileChange,
  UserDesignSystemInput,
  UserDesignSystemRevisionInput,
} from './index.js';
import { readDesignSystemProjectManifest } from './index.js';

type JsonRecord = Record<string, unknown>;
type SkillEntry = { id: string } & JsonRecord;
type DesignSystemSummary = {
  id: string;
  source?: string;
  status?: string;
  title?: string;
  updatedAt?: string;
  projectId?: string;
} & JsonRecord;

type DesignSystemStaticFile = {
  bytes: Buffer;
  contentType: string;
  updatedAt: string;
} & JsonRecord;

type ProjectMetadata = JsonRecord & {
  designSystemPublication?: DesignSystemPublication;
};

type ProjectRecord = {
  id: string;
  name?: string;
  skillId?: string | null;
  designSystemId?: string | null;
  pendingPrompt?: string | null;
  metadata?: ProjectMetadata;
  createdAt?: number;
  updatedAt?: number;
} & JsonRecord;

type ProjectInsert = {
  id: string;
  name?: string | null;
  skillId?: string | null;
  designSystemId?: string | null;
  pendingPrompt?: string | null;
  metadata?: ProjectMetadata;
  createdAt: number;
  updatedAt: number;
};

type ProjectPatch = Partial<Omit<ProjectInsert, 'id' | 'createdAt'>> & {
  updatedAt?: number;
};

type DesignSystemListOptions = {
  idPrefix?: string;
  source?: string;
  isEditable?: boolean;
  defaultStatus?: string;
};

function designSystemPublicationFromSnapshot(
  snapshot: ResolvedPublishedDesignSystemSnapshot,
): DesignSystemPublication {
  return {
    designSystemId: snapshot.manifest.designSystemId,
    revisionId: snapshot.manifest.revisionId,
    publishedPackageDigest: snapshot.manifest.publishedPackageDigest,
    promptContextDigest: snapshot.manifest.promptContextDigest,
  };
}

export function createDesignSystemServerServices({
  db,
  roots,
  paths,
  skills,
  designSystems,
  projects,
}: {
  db: Database.Database;
  roots: {
    SKILL_ROOTS: string[];
    DESIGN_TEMPLATE_ROOTS: string[];
    ALL_SKILL_LIKE_ROOTS: string[];
  };
  paths: {
    RUNTIME_DATA_DIR: string;
    PROJECTS_DIR: string;
    DESIGN_SYSTEMS_DIR: string;
    USER_DESIGN_SYSTEMS_DIR: string;
  };
  skills: {
    listSkills: (roots: string[]) => Promise<SkillEntry[]>;
    findSkillById: (skills: SkillEntry[], id: string) => SkillEntry | undefined;
  };
  designSystems: {
    listDesignSystems: (root: string, options?: DesignSystemListOptions) => Promise<DesignSystemSummary[]>;
    readDesignSystem: (root: string, id: string, options?: Pick<DesignSystemListOptions, 'idPrefix'>) => Promise<string | null | undefined>;
    readDesignSystemPackageInfo: (root: string, id: string, options?: Pick<DesignSystemListOptions, 'idPrefix'>) => Promise<unknown>;
    readDesignSystemStaticFile: (root: string, id: string, filePath: string, options?: Pick<DesignSystemListOptions, 'idPrefix'>) => Promise<DesignSystemStaticFile | null | undefined>;
    listUserDesignSystemFiles: (root: string, id: string) => Promise<Array<{ kind?: string; path: string }> | null | undefined>;
    readUserDesignSystemFile: (root: string, id: string, filePath: string) => Promise<{ path: string; content: string } | null | undefined>;
  };
  projects: {
    getProject: (db: Database.Database, id: string) => ProjectRecord | null | undefined;
    listProjects: (db: Database.Database) => ProjectRecord[];
    insertProject: (db: Database.Database, project: ProjectInsert) => ProjectRecord | null | undefined;
    updateProject: (db: Database.Database, id: string, patch: ProjectPatch) => ProjectRecord | null | undefined;
    readProjectFile: (projectsDir: string, projectId: string, filePath: string, metadata?: JsonRecord) => Promise<{ buffer: Buffer }>;
    writeProjectFile: (projectsDir: string, projectId: string, filePath: string, content: Buffer, options?: JsonRecord, metadata?: JsonRecord) => Promise<unknown>;
    listFiles: (projectsDir: string, projectId: string, options?: { metadata?: JsonRecord }) => Promise<unknown[]>;
    resolveProjectDir: (projectsDir: string, projectId: string, metadata?: JsonRecord) => string;
    isSafeId: (id: string) => boolean;
  };
}) {
  async function listAllSkills() {
    return skills.listSkills(roots.SKILL_ROOTS);
  }

  async function listAllDesignTemplates() {
    return skills.listSkills(roots.DESIGN_TEMPLATE_ROOTS);
  }

  async function listAllSkillLikeEntries() {
    return skills.listSkills(roots.ALL_SKILL_LIKE_ROOTS);
  }

  async function listAllDesignSystems() {
    const builtIn = (await designSystems.listDesignSystems(paths.DESIGN_SYSTEMS_DIR)).map((s) => ({
      ...s,
      source: 'built-in',
      isEditable: false,
      status: 'published',
    }));
    let installed: DesignSystemSummary[] = [];
    try {
      installed = await designSystems.listDesignSystems(paths.USER_DESIGN_SYSTEMS_DIR, {
        idPrefix: 'user:',
        source: 'user',
        isEditable: true,
        defaultStatus: 'draft',
      });
    } catch {
      // User directory may not exist yet or be unreadable.
    }
    installed = await Promise.all(installed.map(async (summary) => {
      if (summary.source !== 'user') return summary;
      try {
        const dirId = summary.id.slice('user:'.length);
        const installedDir = path.join(paths.USER_DESIGN_SYSTEMS_DIR, dirId);
        const ownership = (await readDesignSystemOwnership(paths.RUNTIME_DATA_DIR, summary.id))
          ?? await migrateLegacyDesignSystemOwnership({
            runtimeDataDir: paths.RUNTIME_DATA_DIR,
            designSystemId: summary.id,
            installedDir,
            builtInRoots: [paths.DESIGN_SYSTEMS_DIR],
          });
        if (!ownership || ownership.ownership === 'ownership-unknown') return summary;
        const projectId = projectBackedDesignSystemProjectId(
          summary.id,
          summary,
          ownership.draftProjectId,
        );
        if (!projectId) return summary;
        const project = projects.getProject(db, projectId);
        const workspaceDir = projects.resolveProjectDir(
          paths.PROJECTS_DIR,
          projectId,
          project?.metadata,
        );
        const sourceDir = ownership.ownership === 'external-local'
          ? ownership.source?.canonicalLocator
          : path.join(paths.USER_DESIGN_SYSTEMS_DIR, dirId);
        if (sourceDir && path.isAbsolute(sourceDir)) {
          await migrateLegacyPublishedDesignSystem({
            runtimeDataDir: paths.RUNTIME_DATA_DIR,
            designSystemId: summary.id,
            sourceDir,
            workspaceDir,
            title: project?.name ?? summary.title ?? summary.id,
            legacyStatus: summary.status ?? 'draft',
          });
        }
        const published = await resolvePublishedDesignSystemSnapshot({
          runtimeDataDir: paths.RUNTIME_DATA_DIR,
          designSystemId: summary.id,
        });
        return {
          ...summary,
          ...(project?.name ? { title: project.name } : {}),
          projectId,
          status: published ? 'published' : 'draft',
        };
      } catch {
        return summary;
      }
    }));
    const seen = new Set(builtIn.map((s) => s.id));
    return [
      ...installed
        .filter((s) => s.source === 'user')
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')),
      ...builtIn,
      ...installed.filter((s) => s.source !== 'user' && !seen.has(s.id)),
    ];
  }

  async function readAvailableDesignSystem(id: string) {
    if (typeof id === 'string' && id.startsWith('user:')) {
      return designSystems.readDesignSystem(paths.USER_DESIGN_SYSTEMS_DIR, id, { idPrefix: 'user:' });
    }
    return (
      (await designSystems.readDesignSystem(paths.DESIGN_SYSTEMS_DIR, id))
      ?? (await designSystems.readDesignSystem(paths.USER_DESIGN_SYSTEMS_DIR, id))
    );
  }

  async function readAvailableDesignSystemPackageInfo(id: string) {
    if (typeof id === 'string' && id.startsWith('user:')) {
      return designSystems.readDesignSystemPackageInfo(paths.USER_DESIGN_SYSTEMS_DIR, id, { idPrefix: 'user:' });
    }
    return (
      (await designSystems.readDesignSystemPackageInfo(paths.DESIGN_SYSTEMS_DIR, id))
      ?? (await designSystems.readDesignSystemPackageInfo(paths.USER_DESIGN_SYSTEMS_DIR, id))
    );
  }

  async function readAvailableDesignSystemStaticFile(id: string, filePath: string) {
    if (typeof id === 'string' && id.startsWith('user:')) {
      return designSystems.readDesignSystemStaticFile(paths.USER_DESIGN_SYSTEMS_DIR, id, filePath, { idPrefix: 'user:' });
    }
    return (
      (await designSystems.readDesignSystemStaticFile(paths.DESIGN_SYSTEMS_DIR, id, filePath))
      ?? (await designSystems.readDesignSystemStaticFile(paths.USER_DESIGN_SYSTEMS_DIR, id, filePath))
    );
  }

  function isProjectUsableDesignSystem(summary: DesignSystemSummary | null | undefined) {
    return summary?.source === 'built-in';
  }

  async function validateProjectDesignSystemId(id: unknown) {
    if (id === undefined || id === null || id === '') {
      return { ok: true, id: null, publication: null };
    }
    if (typeof id !== 'string') {
      return {
        ok: false,
        code: 'INVALID_DESIGN_SYSTEM',
        message: 'designSystemId must be a string or null',
      };
    }
    const systems = await listAllDesignSystems();
    const summary = systems.find((system) => system.id === id);
    if (!summary) {
      return {
        ok: false,
        code: 'DESIGN_SYSTEM_NOT_FOUND',
        message: 'design system not found',
      };
    }
    if (summary.source === 'user') {
      const snapshot = await resolveUserPublishedSnapshot(db, id);
      if (snapshot) {
        return {
          ok: true,
          id,
          publication: designSystemPublicationFromSnapshot(snapshot),
        };
      }
    }
    if (!isProjectUsableDesignSystem(summary)) {
      return {
        ok: false,
        code: 'DESIGN_SYSTEM_NOT_PUBLISHED',
        message: 'draft design systems cannot be used by projects',
      };
    }
    return { ok: true, id, publication: null };
  }

  async function validateProjectSkillId(id: unknown) {
    if (id === undefined || id === null || id === '') {
      return { ok: true, id: null };
    }
    if (typeof id !== 'string') {
      return {
        ok: false,
        code: 'INVALID_SKILL_ID',
        message: 'skillId must be a string or null',
      };
    }
    const allSkills = await listAllSkillLikeEntries();
    const resolved = skills.findSkillById(allSkills, id);
    if (!resolved) {
      return {
        ok: false,
        code: 'SKILL_NOT_FOUND',
        message: 'skill not found',
      };
    }
    return { ok: true, id: resolved.id };
  }

  function userDesignSystemWorkspaceProjectId(id: string) {
    if (typeof id !== 'string' || !id.startsWith('user:')) return null;
    const dirId = id.slice('user:'.length);
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(dirId)) return null;
    return `ds-${dirId}`.slice(0, 128);
  }

  function projectBackedDesignSystemProjectId(
    id: string,
    summary: DesignSystemSummary,
    draftProjectId?: string,
  ) {
    if (typeof draftProjectId === 'string' && projects.isSafeId(draftProjectId)) {
      return draftProjectId;
    }
    if (typeof summary?.projectId === 'string' && projects.isSafeId(summary.projectId)) {
      return summary.projectId;
    }
    return userDesignSystemWorkspaceProjectId(id);
  }

  async function resolveUserDesignSystemWorkspaceContext(dbHandle: Database.Database, id: string) {
    const systems = await listAllDesignSystems();
    const summary = systems.find((s) => s.id === id && s.source === 'user');
    if (!summary) return null;
    const registry = (await designSystems.listDesignSystems(paths.USER_DESIGN_SYSTEMS_DIR, {
      idPrefix: 'user:',
      source: 'user',
      isEditable: true,
      defaultStatus: 'draft',
    })).find((entry) => entry.id === id) ?? summary;
    const ownership = await readDesignSystemOwnership(paths.RUNTIME_DATA_DIR, id);
    if (!ownership || ownership.ownership === 'ownership-unknown') {
      throw new Error(`design system ${id} has no verified writable ownership`);
    }
    const projectId = projectBackedDesignSystemProjectId(id, summary, ownership.draftProjectId);
    if (!projectId) return null;

    const dirId = id.slice('user:'.length);
    const sourceDir = ownership.ownership === 'external-local'
      ? ownership.source?.canonicalLocator
      : path.join(paths.USER_DESIGN_SYSTEMS_DIR, dirId);
    if (!sourceDir || !path.isAbsolute(sourceDir)) {
      throw new Error(`design system ${id} has no verified source directory`);
    }
    const manifestRead = await readDesignSystemProjectManifest(sourceDir, dirId);
    let entryFile = manifestRead.manifest?.editor?.entryFile ?? 'DESIGN.md';
    let entryIssue: DesignSystemEditorEntryIssue | undefined = manifestRead.entryIssue;
    if (!entryIssue && manifestRead.manifest?.editor) {
      try {
        if (!(await stat(path.join(sourceDir, entryFile))).isFile()) throw new Error('not a file');
      } catch {
        entryIssue = {
          code: 'MISSING_EDITOR_ENTRY',
          message: `The declared editor entry ${entryFile} is missing. Opening DESIGN.md instead.`,
          fallbackFile: 'DESIGN.md',
          entryFile,
        };
        entryFile = 'DESIGN.md';
      }
    }

    const now = Date.now();
    const metadata = {
      kind: 'other',
      importedFrom: 'design-system',
      entryFile,
      sourceFileName: id,
    };
    const existing = projects.getProject(dbHandle, projectId);
    // The package title seeds a draft name once. A later workspace rename is
    // draft-owned state and must neither be overwritten from nor propagated
    // back into the source package on subsequent opens.
    const projectName = existing?.name ?? summary.title ?? id;
    const desiredProject = existing
      ? {
          ...existing,
          name: projectName,
          designSystemId: id,
          metadata: { ...(existing.metadata ?? {}), ...metadata },
          updatedAt: now,
        }
      : {
          id: projectId,
          name: projectName,
          skillId: null,
          designSystemId: id,
          pendingPrompt: null,
          metadata,
          createdAt: now,
          updatedAt: now,
        };
    const workspaceDir = projects.resolveProjectDir(
      paths.PROJECTS_DIR,
      projectId,
      desiredProject.metadata,
    );
    return {
      summary,
      registry,
      ownership,
      projectId,
      existing,
      projectName,
      desiredProject,
      workspaceDir,
      sourceDir,
      now,
      metadata,
      entryIssue,
    };
  }

  async function migrateLegacyPublication(
    context: NonNullable<Awaited<ReturnType<typeof resolveUserDesignSystemWorkspaceContext>>>,
  ) {
    return migrateLegacyPublishedDesignSystem({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: context.summary.id,
      sourceDir: context.sourceDir,
      workspaceDir: context.workspaceDir,
      title: context.summary.title ?? context.summary.id,
      legacyStatus: context.registry.status ?? 'draft',
    });
  }

  async function inspectUserDesignSystemWorkspaceProject(dbHandle: Database.Database, id: string) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context) return null;
    const migration = await migrateLegacyPublication(context);
    const [sync, ownershipStatus, published] = await Promise.all([
      inspectDesignSystemWorkspaceSync({
        runtimeDataDir: paths.RUNTIME_DATA_DIR,
        designSystemId: id,
        sourceDir: context.sourceDir,
        workspaceDir: context.workspaceDir,
      }),
      getDesignSystemOwnershipStatus(paths.RUNTIME_DATA_DIR, id),
      resolvePublishedDesignSystemSnapshot({
        runtimeDataDir: paths.RUNTIME_DATA_DIR,
        designSystemId: id,
      }),
    ]);
    return {
      designSystemId: id,
      ownership: ownershipStatus,
      migration,
      sync,
      draftProjectId: context.projectId,
      draftPackageDigest: sync.workspaceDigest,
      sourcePackageDigest: sync.sourceDigest,
      published: published
        ? {
            revisionId: published.manifest.revisionId,
            status: published.manifest.status,
            publishedPackageDigest: published.manifest.publishedPackageDigest,
            promptContextDigest: published.manifest.promptContextDigest,
            createdAt: published.manifest.createdAt,
          }
        : null,
    };
  }

  async function ensureUserDesignSystemWorkspaceProject(
    dbHandle: Database.Database,
    id: string,
    options: { replaceConflicts?: boolean } = {},
  ) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context) return null;
    await migrateLegacyPublication(context);
    await mkdir(context.workspaceDir, { recursive: true });
    const sync = await applyDesignSystemWorkspaceSync({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
      sourceDir: context.sourceDir,
      workspaceDir: context.workspaceDir,
      project: context.existing ?? context.desiredProject,
      registry: context.registry,
      ...(options.replaceConflicts === true ? { replaceConflicts: true } : {}),
    });
    const project = context.existing
      ? projects.updateProject(dbHandle, context.projectId, {
          name: context.desiredProject.name,
          designSystemId: context.desiredProject.designSystemId,
          metadata: context.desiredProject.metadata,
          updatedAt: context.now,
        })
      : projects.insertProject(dbHandle, {
          id: context.projectId,
          name: context.projectName,
          skillId: null,
          designSystemId: id,
          pendingPrompt: null,
          metadata: context.metadata,
          createdAt: context.now,
          updatedAt: context.now,
        });
    if (!project) return null;
    const projectFiles = await projects.listFiles(
      paths.PROJECTS_DIR,
      context.projectId,
      project.metadata ? { metadata: project.metadata } : {},
    );
    return {
      project,
      files: projectFiles,
      sync,
      ...(context.entryIssue ? { entryIssue: context.entryIssue } : {}),
    };
  }

  async function publishUserDesignSystemWorkspaceProject(dbHandle: Database.Database, id: string) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context?.existing) return null;
    await migrateLegacyPublication(context);
    const syncPlan = await inspectDesignSystemWorkspaceSync({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
      sourceDir: context.sourceDir,
      workspaceDir: context.workspaceDir,
    });
    const publishedResult = await publishDesignSystemDraft({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
      workspaceDir: context.workspaceDir,
      title: context.existing.name ?? context.summary.title ?? id,
      project: context.existing,
      registry: context.registry,
      syncPlan,
      beforePointerSwap: (previousSnapshot) => {
        if (!previousSnapshot) return;
        const publication = designSystemPublicationFromSnapshot(previousSnapshot);
        const backfill = dbHandle.transaction(() => {
          for (const project of projects.listProjects(dbHandle)) {
            if (project.designSystemId !== id) continue;
            if (project.metadata?.importedFrom === 'design-system') continue;
            if (project.metadata?.designSystemPublication !== undefined) continue;
            projects.updateProject(dbHandle, project.id, {
              metadata: {
                ...(project.metadata ?? {}),
                designSystemPublication: publication,
              },
            });
          }
        });
        backfill();
      },
    });
    const { packageRoot: _packageRoot, ...published } = publishedResult;
    return { published, sync: syncPlan };
  }

  async function createUserDesignSystemBackup(dbHandle: Database.Database, id: string) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context?.existing) return null;
    return createDesignSystemBackup({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
      workspaceDir: context.workspaceDir,
      project: context.existing,
      registry: context.registry,
    });
  }

  async function updateUserDesignSystemDraft(
    dbHandle: Database.Database,
    id: string,
    input: UserDesignSystemInput,
  ) {
    const ensured = await ensureUserDesignSystemWorkspaceProject(dbHandle, id);
    if (!ensured) return null;
    let project = ensured.project as ProjectRecord;
    if (typeof input.body === 'string' && input.body.trim()) {
      await projects.writeProjectFile(
        paths.PROJECTS_DIR,
        project.id,
        'DESIGN.md',
        Buffer.from(input.body, 'utf8'),
        {},
        project.metadata,
      );
    }
    if (typeof input.title === 'string' && input.title.trim()) {
      project = projects.updateProject(dbHandle, project.id, {
        name: input.title.trim(),
        updatedAt: Date.now(),
      }) ?? project;
    }
    let publication: unknown = null;
    if (input.status === 'published') {
      publication = await publishUserDesignSystemWorkspaceProject(dbHandle, id);
    } else if (input.status === 'draft') {
      const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
      if (context?.existing) {
        publication = await unpublishDesignSystemSnapshot({
          runtimeDataDir: paths.RUNTIME_DATA_DIR,
          designSystemId: id,
          workspaceDir: context.workspaceDir,
          project: context.existing,
          registry: context.registry,
        });
      }
    }
    const systems = await listAllDesignSystems();
    const summary = systems.find((entry) => entry.id === id);
    const body = await readDesignSystemWorkspaceTextFile(dbHandle, summary, 'DESIGN.md');
    if (!summary || body === null) return null;
    return { ...summary, body, ...(publication ? { publication } : {}) };
  }

  async function readUserDesignSystemDraft(dbHandle: Database.Database, id: string) {
    const workspace = await ensureUserDesignSystemWorkspaceProject(dbHandle, id);
    if (!workspace) return null;
    try {
      const file = await projects.readProjectFile(
        paths.PROJECTS_DIR,
        workspace.project.id,
        'DESIGN.md',
        workspace.project.metadata,
      );
      return file.buffer.toString('utf8');
    } catch {
      return null;
    }
  }

  async function prepareUserDesignTokenContractRebuild(
    dbHandle: Database.Database,
    id: string,
    options: { force?: boolean } = {},
  ): Promise<DesignTokenContractRebuildPreparation> {
    const workspace = await ensureUserDesignSystemWorkspaceProject(dbHandle, id);
    if (!workspace) {
      return {
        decision: {
          designSystemId: id,
          available: false,
          recommended: false,
          forced: options.force === true,
          reason: 'Editable design system was not found.',
          triggers: [],
        },
      };
    }
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context) throw new Error('editable design-system workspace not found');
    return prepareDesignTokenContractRebuildFromDirectory(
      context.workspaceDir,
      id,
      options,
    );
  }

  async function createUserDesignSystemWorkspaceRevision(
    dbHandle: Database.Database,
    id: string,
    input: UserDesignSystemRevisionInput,
  ): Promise<DesignSystemRevision | null> {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context?.existing) return null;
    const feedback = cleanRequiredText(input.feedback);
    const baseBody = cleanRequiredBody(input.baseBody);
    const proposedBody = cleanRequiredBody(input.proposedBody);
    if (!feedback || !baseBody || !proposedBody) return null;
    const now = new Date().toISOString();
    const sectionTitle = cleanOptionalText(input.sectionTitle);
    const jobId = cleanOptionalText(input.jobId);
    const fileChanges = normalizeRevisionFileChanges(input.fileChanges);
    const revision: DesignSystemRevision = {
      id: randomUUID(),
      designSystemId: id,
      status: 'pending',
      feedback,
      baseBody,
      proposedBody,
      createdAt: now,
      updatedAt: now,
      ...(sectionTitle ? { sectionTitle } : {}),
      ...(jobId ? { jobId } : {}),
      ...(fileChanges.length > 0 ? { fileChanges } : {}),
    };
    await writeWorkspaceRevision(paths.RUNTIME_DATA_DIR, revision);
    return revision;
  }

  async function listUserDesignSystemWorkspaceRevisions(
    dbHandle: Database.Database,
    id: string,
  ): Promise<DesignSystemRevision[] | null> {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context) return null;
    const revisionsDir = workspaceRevisionsDir(paths.RUNTIME_DATA_DIR, id);
    let entries;
    try {
      entries = await readdir(revisionsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const revisions: DesignSystemRevision[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const revision = await readWorkspaceRevision(
        paths.RUNTIME_DATA_DIR,
        id,
        entry.name.slice(0, -'.json'.length),
      );
      if (revision) revisions.push(revision);
    }
    return revisions.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async function updateUserDesignSystemWorkspaceRevisionStatus(
    dbHandle: Database.Database,
    id: string,
    revisionId: string,
    status: 'accepted' | 'rejected',
  ): Promise<DesignSystemRevision | null> {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context?.existing) return null;
    const revision = await readWorkspaceRevision(paths.RUNTIME_DATA_DIR, id, revisionId);
    if (!revision) return null;
    const next = { ...revision, status, updatedAt: new Date().toISOString() } as DesignSystemRevision;
    if (status === 'rejected') {
      await writeWorkspaceRevision(paths.RUNTIME_DATA_DIR, next);
      return next;
    }
    const currentBody = await readUserDesignSystemDraft(dbHandle, id);
    if (currentBody !== revision.baseBody) {
      throw typedDraftError(
        'DESIGN_SYSTEM_REVISION_STALE',
        'the draft changed after this revision was created',
      );
    }
    for (const change of revision.fileChanges ?? []) {
      const current = await readProjectTextOrEmpty(context, change.path);
      if (current !== change.baseContent) {
        throw typedDraftError(
          'DESIGN_SYSTEM_REVISION_STALE',
          `the draft changed after this revision was created: ${change.path}`,
        );
      }
    }
    const backup = await createUserDesignSystemBackup(dbHandle, id);
    if (!backup) throw new Error('could not create a verified revision backup');
    try {
      await projects.writeProjectFile(
        paths.PROJECTS_DIR,
        context.projectId,
        'DESIGN.md',
        Buffer.from(revision.proposedBody, 'utf8'),
        {},
        context.existing.metadata,
      );
      for (const change of revision.fileChanges ?? []) {
        await projects.writeProjectFile(
          paths.PROJECTS_DIR,
          context.projectId,
          change.path,
          Buffer.from(change.proposedContent, 'utf8'),
          {},
          context.existing.metadata,
        );
      }
      await writeWorkspaceRevision(paths.RUNTIME_DATA_DIR, next);
      return next;
    } catch (error) {
      await restoreUserDesignSystemBackup(dbHandle, id, backup.id).catch(() => undefined);
      throw error;
    }
  }

  async function readProjectTextOrEmpty(
    context: NonNullable<Awaited<ReturnType<typeof resolveUserDesignSystemWorkspaceContext>>>,
    filePath: string,
  ) {
    try {
      const file = await projects.readProjectFile(
        paths.PROJECTS_DIR,
        context.projectId,
        filePath,
        context.existing?.metadata,
      );
      return file.buffer.toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  async function listUserDesignSystemBackups(id: string) {
    return listDesignSystemBackups(paths.RUNTIME_DATA_DIR, id);
  }

  async function restoreUserDesignSystemBackup(
    dbHandle: Database.Database,
    id: string,
    backupId: string,
  ) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context) return null;
    let committedMetadata: DesignSystemMetadataPair | null = null;
    const commitMetadata = (metadata: DesignSystemMetadataPair) => {
      const restored = metadata.project as ProjectRecord;
      const existing = projects.getProject(dbHandle, context.projectId);
      if (existing) {
        const { id: _id, createdAt: _createdAt, ...patch } = restored;
        projects.updateProject(dbHandle, context.projectId, patch);
      } else {
        projects.insertProject(dbHandle, {
          id: context.projectId,
          name: restored.name ?? context.projectName,
          skillId: restored.skillId ?? null,
          designSystemId: restored.designSystemId ?? id,
          pendingPrompt: restored.pendingPrompt ?? null,
          metadata: restored.metadata ?? context.metadata,
          createdAt: restored.createdAt ?? Date.now(),
          updatedAt: restored.updatedAt ?? Date.now(),
        });
      }
      const actualProject = projects.getProject(dbHandle, context.projectId) ?? {};
      if (stableJson(actualProject) !== stableJson(metadata.project)) {
        throw new Error('restored project metadata did not persist byte-equivalently');
      }
      if (stableJson(context.registry) !== stableJson(metadata.registry)) {
        throw new Error('registry metadata changed and cannot be restored into a read-only package');
      }
      committedMetadata = JSON.parse(JSON.stringify({
        project: actualProject,
        registry: context.registry,
      })) as DesignSystemMetadataPair;
    };
    const readMetadata = (): DesignSystemMetadataPair => committedMetadata ?? (
      JSON.parse(JSON.stringify({
        project: projects.getProject(dbHandle, context.projectId) ?? {},
        registry: context.registry,
      })) as DesignSystemMetadataPair
    );
    return restoreDesignSystemBackup({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
      backupId,
      workspaceDir: context.workspaceDir,
      commitMetadata,
      readMetadata,
    });
  }

  async function resolveUserPublishedSnapshot(dbHandle: Database.Database, id: string) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context) return null;
    await migrateLegacyPublication(context);
    return resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
    });
  }

  async function resolveUserPublishedRevisionSnapshot(id: string, revisionId: string) {
    return resolvePublishedDesignSystemRevisionSnapshot({
      runtimeDataDir: paths.RUNTIME_DATA_DIR,
      designSystemId: id,
      revisionId,
    });
  }

  async function readDesignSystemWorkspaceTextFile(
    dbHandle: Database.Database,
    summary: DesignSystemSummary | null | undefined,
    filePath: string,
  ) {
    if (!summary || summary.source !== 'user') return null;
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, summary.id);
    const project = context?.existing;
    if (!project) return null;
    try {
      const file = await projects.readProjectFile(
        paths.PROJECTS_DIR,
        project.id,
        filePath,
        project.metadata,
      );
      const text = file.buffer.toString('utf8');
      if (text.includes('\0')) return null;
      return text;
    } catch {
      return null;
    }
  }

  async function readDesignSystemWorkspaceFile(
    dbHandle: Database.Database,
    id: string,
    filePath: string,
  ) {
    const context = await resolveUserDesignSystemWorkspaceContext(dbHandle, id);
    if (!context?.existing) return null;
    try {
      return await projects.readProjectFile(
        paths.PROJECTS_DIR,
        context.projectId,
        filePath,
        context.existing.metadata,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  return {
    createUserDesignSystemBackup,
    createUserDesignSystemWorkspaceRevision,
    ensureUserDesignSystemWorkspaceProject,
    inspectUserDesignSystemWorkspaceProject,
    isProjectUsableDesignSystem,
    listAllDesignSystems,
    listAllDesignTemplates,
    listAllSkillLikeEntries,
    listAllSkills,
    listUserDesignSystemBackups,
    listUserDesignSystemWorkspaceRevisions,
    readAvailableDesignSystem,
    readAvailableDesignSystemPackageInfo,
    readAvailableDesignSystemStaticFile,
    readDesignSystemWorkspaceFile,
    readDesignSystemWorkspaceTextFile,
    readUserDesignSystemDraft,
    publishUserDesignSystemWorkspaceProject,
    prepareUserDesignTokenContractRebuild,
    resolveUserPublishedSnapshot,
    resolveUserPublishedRevisionSnapshot,
    restoreUserDesignSystemBackup,
    updateUserDesignSystemDraft,
    updateUserDesignSystemWorkspaceRevisionStatus,
    validateProjectDesignSystemId,
    validateProjectSkillId,
  };
}

function workspaceRevisionsDir(runtimeDataDir: string, designSystemId: string) {
  return path.join(designSystemStateDir(runtimeDataDir, designSystemId), 'revisions');
}

async function writeWorkspaceRevision(
  runtimeDataDir: string,
  revision: DesignSystemRevision,
) {
  const revisionsDir = workspaceRevisionsDir(runtimeDataDir, revision.designSystemId);
  await mkdir(revisionsDir, { recursive: true });
  const target = path.join(revisionsDir, `${revision.id}.json`);
  const staging = path.join(revisionsDir, `.${revision.id}-${randomUUID()}.next`);
  await writeFile(staging, `${JSON.stringify(revision, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(staging, target);
}

async function readWorkspaceRevision(
  runtimeDataDir: string,
  designSystemId: string,
  revisionId: string,
): Promise<DesignSystemRevision | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(revisionId)) return null;
  try {
    const parsed = JSON.parse(await readFile(
      path.join(workspaceRevisionsDir(runtimeDataDir, designSystemId), `${revisionId}.json`),
      'utf8',
    )) as Partial<DesignSystemRevision>;
    if (
      parsed.id !== revisionId
      || parsed.designSystemId !== designSystemId
      || (parsed.status !== 'pending' && parsed.status !== 'accepted' && parsed.status !== 'rejected')
      || !cleanRequiredText(parsed.feedback)
      || !cleanRequiredBody(parsed.baseBody)
      || !cleanRequiredBody(parsed.proposedBody)
      || typeof parsed.createdAt !== 'string'
      || typeof parsed.updatedAt !== 'string'
    ) return null;
    return {
      ...parsed,
      feedback: cleanRequiredText(parsed.feedback)!,
      baseBody: cleanRequiredBody(parsed.baseBody)!,
      proposedBody: cleanRequiredBody(parsed.proposedBody)!,
      fileChanges: normalizeRevisionFileChanges(parsed.fileChanges),
    } as DesignSystemRevision;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function normalizeRevisionFileChanges(raw: unknown): DesignSystemRevisionFileChange[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const changes: DesignSystemRevisionFileChange[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const value = entry as Partial<DesignSystemRevisionFileChange>;
    if (
      typeof value.path !== 'string'
      || !isSafeDraftPath(value.path)
      || value.path === 'DESIGN.md'
      || typeof value.baseContent !== 'string'
      || typeof value.proposedContent !== 'string'
      || value.baseContent.length > 200_000
      || value.proposedContent.length > 200_000
      || seen.has(value.path)
    ) continue;
    seen.add(value.path);
    changes.push({
      path: value.path,
      baseContent: value.baseContent,
      proposedContent: value.proposedContent,
    });
  }
  return changes;
}

function isSafeDraftPath(value: string) {
  return value.length > 0
    && value.length <= 240
    && !value.startsWith('/')
    && !value.includes('\\')
    && !value.split('/').some((part) => part === '' || part === '.' || part === '..')
    && value !== 'metadata.json'
    && !value.startsWith('revisions/');
}

function cleanRequiredText(value: unknown) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\r\n/g, '\n').trim();
  return clean || null;
}

function cleanRequiredBody(value: unknown) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\r\n/g, '\n').trim();
  return clean ? `${clean}\n` : null;
}

function cleanOptionalText(value: unknown) {
  return cleanRequiredText(value) ?? undefined;
}

function typedDraftError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
