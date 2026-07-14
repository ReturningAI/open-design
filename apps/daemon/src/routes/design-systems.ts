import type { Express } from 'express';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { RouteDeps } from '../server-context.js';
import type {
  DesignSystemFileDetail,
  DesignSystemFileSummary,
  DesignSystemPackageInfo,
  DesignSystemRevision,
  DesignSystemSummary,
  CreateUserDesignSystemOwnership,
  UserDesignSystemInput,
} from '../design-systems/index.js';
import type { DesignTokenContractRebuildPreparation } from '../design-systems/token-contract-rebuild.js';
import type {
  DesignSystemGenerationJob,
  DesignSystemRevisionInput,
  DesignSystemTokenContractRebuildInput,
} from '../design-systems/generation-jobs.js';
import type { openDatabase } from '../db.js';
import type { Project, ProjectFile } from '@open-design/contracts';
import { withDesignSystemMutationLock } from '../design-systems/state-store.js';

type DbHandle = ReturnType<typeof openDatabase>;

type DesignSystemWorkspaceProject = {
  project: Project;
  files: ProjectFile[];
};

type AvailableDesignSystemSummary = DesignSystemSummary & {
  source?: 'built-in' | 'installed' | 'user';
};

const PACKAGED_SHOWCASE_PATH = 'system/kit.html';

export interface RegisterDesignSystemRoutesDeps extends RouteDeps<'db' | 'paths' | 'projectFiles' | 'projectStore'> {
  designSystems: {
    buildUserDesignSystemArchive: (
      root: string,
      id: string,
    ) => Promise<{ buffer: Buffer; baseName: string; title: string } | null>;
    createUserDesignSystem: (
      root: string,
      input: UserDesignSystemInput,
      ownershipRegistration?: CreateUserDesignSystemOwnership,
    ) => Promise<DesignSystemSummary>;
    createUserDesignSystemBackup: (db: DbHandle, id: string) => Promise<{
      id: string;
      createdAt: string;
      verified: true;
      manifest: unknown;
    } | null>;
    deleteUserDesignSystem: (root: string, id: string) => Promise<boolean>;
    ensureUserDesignSystemWorkspaceProject: (
      db: DbHandle,
      id: string,
      options?: { replaceConflicts?: boolean },
    ) => Promise<(DesignSystemWorkspaceProject & { sync?: unknown }) | null>;
    inspectUserDesignSystemWorkspaceProject: (db: DbHandle, id: string) => Promise<unknown | null>;
    listAllDesignSystems: () => Promise<AvailableDesignSystemSummary[]>;
    listUserDesignSystemBackups: (id: string) => Promise<Array<{
      id: string;
      createdAt: string;
      verified: true;
      manifest: unknown;
    }>>;
    listUserDesignSystemFiles: (root: string, id: string) => Promise<DesignSystemFileSummary[] | null>;
    listUserDesignSystemWorkspaceRevisions: (db: DbHandle, id: string) => Promise<DesignSystemRevision[] | null>;
    prepareUserDesignTokenContractRebuild: (db: DbHandle, id: string, options?: { force?: boolean }) => Promise<DesignTokenContractRebuildPreparation>;
    publishUserDesignSystemWorkspaceProject: (db: DbHandle, id: string) => Promise<unknown | null>;
    resolveUserPublishedSnapshot: (db: DbHandle, id: string) => Promise<{
      prompt: { body: string };
      packageRoot: string;
      manifest: {
        revisionId: string;
        files: Array<{ path: string; sha256: string; size: number; mode: number }>;
        [key: string]: unknown;
      };
    } | null>;
    restoreUserDesignSystemBackup: (
      db: DbHandle,
      id: string,
      backupId: string,
    ) => Promise<unknown | null>;
    readAvailableDesignSystem: (id: string) => Promise<string | null>;
    readAvailableDesignSystemPackageInfo: (id: string) => Promise<DesignSystemPackageInfo | null>;
    readAvailableDesignSystemStaticFile: (id: string, filePath: string) => Promise<{
      bytes: Buffer;
      contentType: string;
      updatedAt: string;
    } | null>;
    readDesignSystemWorkspaceFile: (db: DbHandle, id: string, filePath: string) => Promise<{
      buffer: Buffer;
      name?: string;
      path?: string;
      size?: number;
      mtime?: number;
      mime?: string;
      kind?: string;
    } | null>;
    readDesignSystemWorkspaceTextFile: (db: DbHandle, summary: AvailableDesignSystemSummary | undefined, filePath: string) => Promise<string | null>;
    readUserDesignSystemFile: (root: string, id: string, filePath: string) => Promise<DesignSystemFileDetail | null>;
    renderDesignSystemPreview: (id: string, body: string) => string;
    renderDesignSystemShowcase: (id: string, body: string) => string;
    updateUserDesignSystemDraft: (db: DbHandle, id: string, input: UserDesignSystemInput) => Promise<(DesignSystemSummary & { body: string }) | null>;
    updateUserDesignSystemWorkspaceRevisionStatus: (db: DbHandle, id: string, revisionId: string, status: 'accepted' | 'rejected') => Promise<DesignSystemRevision | null>;
  };
  generationJobs: {
    get: (jobId: string) => DesignSystemGenerationJob | null;
    rebuildTokenContract: (input: DesignSystemTokenContractRebuildInput) => DesignSystemGenerationJob;
    revise: (input: DesignSystemRevisionInput) => DesignSystemGenerationJob;
    start: (input: UserDesignSystemInput) => DesignSystemGenerationJob;
  };
};

// Strip a brand title down to a safe download filename stem (no path
// separators, control chars, or trailing dashes; capped so the OS accepts it).
function sanitizeArchiveFilename(raw: string): string {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function registerDesignSystemRoutes(app: Express, ctx: RegisterDesignSystemRoutesDeps) {
  const { db } = ctx;
  const { CRAFT_DIR, RUNTIME_DATA_DIR, USER_DESIGN_SYSTEMS_DIR } = ctx.paths;
  const {
    buildUserDesignSystemArchive,
    createUserDesignSystem,
    createUserDesignSystemBackup,
    deleteUserDesignSystem,
    ensureUserDesignSystemWorkspaceProject,
    inspectUserDesignSystemWorkspaceProject,
    listAllDesignSystems,
    listUserDesignSystemBackups,
    listUserDesignSystemFiles,
    listUserDesignSystemWorkspaceRevisions,
    prepareUserDesignTokenContractRebuild,
    publishUserDesignSystemWorkspaceProject,
    resolveUserPublishedSnapshot,
    restoreUserDesignSystemBackup,
    readAvailableDesignSystem,
    readAvailableDesignSystemPackageInfo,
    readAvailableDesignSystemStaticFile,
    readDesignSystemWorkspaceFile,
    readDesignSystemWorkspaceTextFile,
    readUserDesignSystemFile,
    renderDesignSystemPreview,
    renderDesignSystemShowcase,
    updateUserDesignSystemDraft,
    updateUserDesignSystemWorkspaceRevisionStatus,
  } = ctx.designSystems;
  const designSystemGenerationJobs = ctx.generationJobs;

  app.post('/api/design-systems', async (req, res) => {
    try {
      const created = await createUserDesignSystem(
        USER_DESIGN_SYSTEMS_DIR,
        req.body || {},
        { runtimeDataDir: RUNTIME_DATA_DIR, ownership: 'daemon-created' },
      );
      res.status(201).json({ ...created as object, designSystem: created });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.post('/api/design-systems/generation-jobs', async (req, res) => {
    try {
      const job = designSystemGenerationJobs.start(req.body || {});
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/generation-jobs/:jobId', async (req, res) => {
    try {
      const job = designSystemGenerationJobs.get(req.params.jobId);
      if (!job) {
        return res.status(404).json({ error: 'design system generation job not found' });
      }
      res.json({ job });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.post('/api/design-systems/:id/revision-jobs', async (req, res) => {
    try {
      const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback : '';
      if (!feedback.trim()) return res.status(400).json({ error: 'feedback is required' });
      const job = designSystemGenerationJobs.revise({
        designSystemId: req.params.id,
        feedback,
        sectionTitle: typeof req.body?.sectionTitle === 'string' ? req.body.sectionTitle : undefined,
        body: typeof req.body?.body === 'string' ? req.body.body : undefined,
      });
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  app.post('/api/design-systems/:id/token-contract/rebuild-jobs', async (req, res) => {
    try {
      const preparation = await withDesignSystemMutationLock(
        RUNTIME_DATA_DIR,
        req.params.id,
        () => prepareUserDesignTokenContractRebuild(
          db,
          req.params.id,
          { force: req.body?.force === true },
        ),
      );
      if (!preparation.decision.available) {
        return res.status(200).json({ decision: preparation.decision });
      }
      if (!preparation.revision) {
        return res.status(200).json({ decision: preparation.decision });
      }
      const job = designSystemGenerationJobs.rebuildTokenContract({
        designSystemId: req.params.id,
        decision: preparation.decision,
        ...preparation.revision,
      });
      res.status(202).json({ decision: preparation.decision, job });
    } catch (err: any) {
      if (err?.code === 'DESIGN_SYSTEM_BUSY') {
        return res.status(409).json({ error: { code: 'DESIGN_SYSTEM_BUSY', message: err.message } });
      }
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/revisions', async (req, res) => {
    try {
      const revisions = await listUserDesignSystemWorkspaceRevisions(db, req.params.id);
      if (!revisions) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.json({ revisions });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.patch('/api/design-systems/:id/revisions/:revisionId', async (req, res) => {
    try {
      const status = typeof req.body?.status === 'string' ? req.body.status : '';
      if (status !== 'accepted' && status !== 'rejected') {
        return res.status(400).json({ error: 'status must be accepted or rejected' });
      }
      const revision = await withDesignSystemMutationLock(
        RUNTIME_DATA_DIR,
        req.params.id,
        () => updateUserDesignSystemWorkspaceRevisionStatus(
          db,
          req.params.id,
          req.params.revisionId,
          status,
        ),
      );
      if (!revision) {
        return res.status(404).json({ error: 'design system revision not found' });
      }
      res.json({ revision });
    } catch (err: any) {
      if (err?.code === 'DESIGN_SYSTEM_BUSY') {
        return res.status(409).json({ error: { code: 'DESIGN_SYSTEM_BUSY', message: err.message } });
      }
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id', async (req, res) => {
    try {
      const systems = await listAllDesignSystems();
      const summary = systems.find((s) => s.id === req.params.id);
      const requestedView = req.query.view === 'published' ? 'published' : 'draft';
      const published = summary?.source === 'user'
        ? await resolveUserPublishedSnapshot(db, req.params.id)
        : null;
      if (requestedView === 'published' && summary?.source === 'user' && !published) {
        return res.status(409).json({
          error: { code: 'DESIGN_SYSTEM_NOT_PUBLISHED', message: 'no verified published snapshot exists' },
        });
      }
      const projectBody = requestedView === 'draft'
        ? await readDesignSystemWorkspaceTextFile(db, summary, 'DESIGN.md')
        : null;
      const body = requestedView === 'published' && published
        ? published.prompt.body
        : projectBody ?? await readAvailableDesignSystem(req.params.id);
      if (body === null || !summary) {
        return res.status(404).json({ error: 'design system not found' });
      }
      const packageInfo = await readAvailableDesignSystemPackageInfo(req.params.id);
      const state = summary.source === 'user'
        ? await inspectUserDesignSystemWorkspaceProject(db, req.params.id)
        : null;
      const detail = {
        ...summary,
        body,
        view: requestedView,
        ...(packageInfo ? { packageInfo } : {}),
        ...(state ? { state } : {}),
      };
      res.json({ ...detail, designSystem: detail });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/preview', async (req, res) => {
    try {
      const body = await readAvailableDesignSystem(req.params.id);
      if (body === null) return res.status(404).type('text/plain').send('not found');
      const html = renderDesignSystemPreview(req.params.id, body);
      res.type('text/html').send(html);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  app.get('/api/design-systems/:id/showcase', async (req, res) => {
    try {
      const packaged = await readAvailableDesignSystemStaticFile(req.params.id, PACKAGED_SHOWCASE_PATH);
      if (packaged?.contentType.startsWith('text/html')) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Last-Modified', packaged.updatedAt);
        return res.type('text/html').send(
          rewriteDesignSystemShowcaseAssetUrls(
            packaged.bytes.toString('utf8'),
            req.params.id,
            path.posix.dirname(PACKAGED_SHOWCASE_PATH),
          ),
        );
      }
      const body = await readAvailableDesignSystem(req.params.id);
      if (body === null) return res.status(404).type('text/plain').send('not found');
      const html = renderDesignSystemShowcase(req.params.id, body);
      res.type('text/html').send(html);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  app.get('/api/design-systems/:id/static', async (req, res) => {
    try {
      const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
      const file = await readAvailableDesignSystemStaticFile(req.params.id, requestedPath);
      if (!file) return res.status(404).type('text/plain').send('not found');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Last-Modified', file.updatedAt);
      if (file.contentType.startsWith('text/html')) {
        return res.type(file.contentType).send(
          rewriteDesignSystemShowcaseAssetUrls(
            file.bytes.toString('utf8'),
            req.params.id,
            path.posix.dirname(requestedPath),
          ),
        );
      }
      res.type(file.contentType).send(file.bytes);
    } catch (err) {
      res.status(500).type('text/plain').send(String(err));
    }
  });

  app.post('/api/design-systems/:id/workspace', async (req, res) => {
    try {
      const workspace = await withDesignSystemMutationLock(
        RUNTIME_DATA_DIR,
        req.params.id,
        () => ensureUserDesignSystemWorkspaceProject(db, req.params.id),
      );
      if (!workspace) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.status(201).json(workspace);
    } catch (err: any) {
      if (err?.code === 'DESIGN_SYSTEM_BUSY') {
        return res.status(409).json({ error: { code: 'DESIGN_SYSTEM_BUSY', message: err.message } });
      }
      res.status(400).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/status', async (req, res) => {
    try {
      const status = await inspectUserDesignSystemWorkspaceProject(db, req.params.id);
      if (!status) return res.status(404).json({ error: 'editable design system not found' });
      res.json({ status });
    } catch (err: any) {
      res.status(409).json({ error: { code: err?.code ?? 'DESIGN_SYSTEM_STATUS_BLOCKED', message: String(err?.message ?? err) } });
    }
  });

  app.post('/api/design-systems/:id/refresh', async (req, res) => {
    try {
      const apply = req.body?.apply === true;
      if (!apply) {
        const status = await inspectUserDesignSystemWorkspaceProject(db, req.params.id);
        if (!status) return res.status(404).json({ error: 'editable design system not found' });
        return res.json({ applied: false, status });
      }
      const workspace = await ensureUserDesignSystemWorkspaceProject(db, req.params.id, {
        ...(req.body?.replaceConflicts === true ? { replaceConflicts: true } : {}),
      });
      if (!workspace) return res.status(404).json({ error: 'editable design system not found' });
      const status = await inspectUserDesignSystemWorkspaceProject(db, req.params.id);
      res.json({ applied: true, workspace, status });
    } catch (err: any) {
      const code = err?.code ?? 'DESIGN_SYSTEM_REFRESH_BLOCKED';
      res.status(code === 'DESIGN_SYSTEM_BUSY' ? 409 : 400).json({
        error: { code, message: String(err?.message ?? err) },
      });
    }
  });

  app.post('/api/design-systems/:id/publish', async (req, res) => {
    try {
      const result = await publishUserDesignSystemWorkspaceProject(db, req.params.id);
      if (!result) return res.status(404).json({ error: 'design-system draft workspace not found' });
      const status = await inspectUserDesignSystemWorkspaceProject(db, req.params.id);
      res.status(201).json({ ...result as object, status });
    } catch (err: any) {
      const code = err?.code ?? 'DESIGN_SYSTEM_PUBLISH_BLOCKED';
      res.status(code === 'DESIGN_SYSTEM_BUSY' ? 409 : 400).json({
        error: { code, message: String(err?.message ?? err) },
      });
    }
  });

  app.get('/api/design-systems/:id/backups', async (req, res) => {
    try {
      const backups = await listUserDesignSystemBackups(req.params.id);
      res.json({
        backups: backups.map((backup) => ({
          id: backup.id,
          createdAt: backup.createdAt,
          verified: backup.verified,
          manifest: backup.manifest,
        })),
      });
    } catch (err: any) {
      res.status(400).json({ error: { code: 'DESIGN_SYSTEM_BACKUP_INVALID', message: String(err?.message ?? err) } });
    }
  });

  app.post('/api/design-systems/:id/backups', async (req, res) => {
    try {
      const backup = await createUserDesignSystemBackup(db, req.params.id);
      if (!backup) return res.status(404).json({ error: 'design-system draft workspace not found' });
      res.status(201).json({ backup });
    } catch (err: any) {
      const code = err?.code ?? 'DESIGN_SYSTEM_BACKUP_FAILED';
      res.status(code === 'DESIGN_SYSTEM_BUSY' ? 409 : 400).json({
        error: { code, message: String(err?.message ?? err) },
      });
    }
  });

  app.post('/api/design-systems/:id/restore', async (req, res) => {
    try {
      const backupId = typeof req.body?.backupId === 'string' ? req.body.backupId.trim() : '';
      if (!backupId || req.body?.confirm !== true) {
        return res.status(400).json({
          error: { code: 'RESTORE_CONFIRMATION_REQUIRED', message: 'backupId and confirm=true are required' },
        });
      }
      const restored = await restoreUserDesignSystemBackup(db, req.params.id, backupId);
      if (!restored) return res.status(404).json({ error: 'editable design system not found' });
      const status = await inspectUserDesignSystemWorkspaceProject(db, req.params.id);
      res.json({ restored, status });
    } catch (err: any) {
      const code = err?.code ?? 'DESIGN_SYSTEM_RESTORE_BLOCKED';
      res.status(code === 'DESIGN_SYSTEM_BUSY' ? 409 : 400).json({
        error: { code, message: String(err?.message ?? err) },
      });
    }
  });

  app.get('/api/design-systems/:id/files', async (req, res) => {
    try {
      const requestedView = req.query.view === 'draft' || req.query.view === 'published'
        ? req.query.view
        : 'source';
      if (requestedView === 'draft') {
        const status = await inspectUserDesignSystemWorkspaceProject(db, req.params.id) as {
          sync?: { files?: unknown[] };
        } | null;
        if (!status) return res.status(404).json({ error: 'editable design system not found' });
        return res.json({ view: requestedView, files: status.sync?.files ?? [] });
      }
      if (requestedView === 'published') {
        const snapshot = await resolveUserPublishedSnapshot(db, req.params.id);
        if (!snapshot) {
          return res.status(409).json({
            error: { code: 'DESIGN_SYSTEM_NOT_PUBLISHED', message: 'no verified published snapshot exists' },
          });
        }
        return res.json({
          view: requestedView,
          revisionId: snapshot.manifest.revisionId,
          files: snapshot.manifest.files,
        });
      }
      const files = await listUserDesignSystemFiles(USER_DESIGN_SYSTEMS_DIR, req.params.id);
      if (!files) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.json({ view: requestedView, files });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/design-systems/:id/file', async (req, res) => {
    try {
      const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
      const requestedView = req.query.view === 'draft' || req.query.view === 'published'
        ? req.query.view
        : 'source';
      if (requestedView === 'draft') {
        const file = await readDesignSystemWorkspaceFile(db, req.params.id, requestedPath);
        if (!file) return res.status(404).json({ error: 'design system draft file not found' });
        return res.json({
          file: {
            path: file.path ?? file.name ?? requestedPath,
            name: path.posix.basename(file.path ?? file.name ?? requestedPath),
            kind: file.kind ?? 'asset',
            size: file.buffer.length,
            ...(typeof file.mtime === 'number' ? { updatedAt: new Date(file.mtime).toISOString() } : {}),
            contentBase64: file.buffer.toString('base64'),
          },
        });
      }
      if (requestedView === 'published') {
        const snapshot = await resolveUserPublishedSnapshot(db, req.params.id);
        if (!snapshot) {
          return res.status(409).json({
            error: { code: 'DESIGN_SYSTEM_NOT_PUBLISHED', message: 'no verified published snapshot exists' },
          });
        }
        const entry = snapshot.manifest.files.find((candidate) => candidate.path === requestedPath);
        if (!entry) return res.status(404).json({ error: 'design system published file not found' });
        const bytes = await fsp.readFile(path.join(snapshot.packageRoot, entry.path));
        return res.json({
          file: {
            ...entry,
            name: path.posix.basename(entry.path),
            contentBase64: bytes.toString('base64'),
          },
        });
      }
      const file = await readUserDesignSystemFile(
        USER_DESIGN_SYSTEMS_DIR,
        req.params.id,
        requestedPath,
      );
      if (!file) return res.status(404).json({ error: 'design system file not found' });
      res.json({ file: { ...file, view: requestedView } });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Streams a .zip of the whole user design system directory plus a generated
  // SKILLS.md usage guide, so the "Download brand" action (and `od
  // design-systems download`) hand the recipient a self-contained, shareable
  // brand package. Only user systems have an editable dir; presets resolve to
  // null and surface as 404.
  app.get('/api/design-systems/:id/archive', async (req, res) => {
    try {
      const archive = await buildUserDesignSystemArchive(USER_DESIGN_SYSTEMS_DIR, req.params.id);
      if (!archive) {
        return res.status(404).json({ error: 'downloadable design system not found' });
      }
      const fileSlug = sanitizeArchiveFilename(archive.baseName) || 'design-system';
      const filename = `${fileSlug}.zip`;
      // RFC 5987: ASCII `filename=` fallback plus UTF-8 `filename*=` so brand
      // names with non-ASCII characters (CJK, accents) download without mojibake.
      const asciiFallback =
        filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_') || 'design-system.zip';
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      res.send(archive.buffer);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.patch('/api/design-systems/:id', async (req, res) => {
    try {
      const updated = await withDesignSystemMutationLock(
        RUNTIME_DATA_DIR,
        req.params.id,
        () => updateUserDesignSystemDraft(db, req.params.id, req.body || {}),
      );
      if (!updated) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.json({ ...updated as object, designSystem: updated });
    } catch (err: any) {
      if (err?.code === 'DESIGN_SYSTEM_BUSY') {
        return res.status(409).json({ error: { code: 'DESIGN_SYSTEM_BUSY', message: err.message } });
      }
      res.status(400).json({ error: String(err) });
    }
  });

  app.delete('/api/design-systems/:id', async (req, res) => {
    try {
      const ok = await withDesignSystemMutationLock(
        RUNTIME_DATA_DIR,
        req.params.id,
        () => deleteUserDesignSystem(USER_DESIGN_SYSTEMS_DIR, req.params.id),
      );
      if (!ok) {
        return res.status(404).json({ error: 'editable design system not found' });
      }
      res.status(204).end();
    } catch (err: any) {
      if (err?.code === 'DESIGN_SYSTEM_BUSY') {
        return res.status(409).json({ error: { code: 'DESIGN_SYSTEM_BUSY', message: err.message } });
      }
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/craft', async (_req, res) => {
    try {
      let entries;
      try {
        entries = await fsp.readdir(CRAFT_DIR, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return res.json({ craft: [] });
        }
        throw err;
      }
      const out = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const slug = entry.name.replace(/\.md$/, '');
        try {
          const fullPath = `${CRAFT_DIR}/${entry.name}`;
          const text = await fsp.readFile(fullPath, 'utf8');
          const heading = text.split('\n').find((line) => line.startsWith('# '));
          out.push({
            id: slug,
            label: heading ? heading.replace(/^#+\s*/, '').trim() : slug,
            bytes: Buffer.byteLength(text, 'utf8'),
          });
        } catch {
          // Skip unreadable files; surface what we can.
        }
      }
      res.json({ craft: out });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  app.get('/api/craft/:id', async (req, res) => {
    try {
      const slug = req.params.id;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
        return res.status(400).json({ error: 'invalid craft id' });
      }
      try {
        const text = await fsp.readFile(`${CRAFT_DIR}/${slug}.md`, 'utf8');
        res.json({ id: slug, body: text });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return res.status(404).json({ error: 'craft section not found' });
        }
        throw err;
      }
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });
}

export function rewriteDesignSystemShowcaseAssetUrls(
  html: string,
  designSystemId: string,
  baseDir: string,
): string {
  if (!html) return html;
  return html
    .replace(/\b(src|href)=(["'])([^"']+)\2/gi, (match, attr: string, quote: string, raw: string) => {
      const rewritten = rewriteDesignSystemShowcaseAssetUrl(raw, designSystemId, baseDir);
      return rewritten === raw ? match : `${attr}=${quote}${rewritten}${quote}`;
    })
    .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (match, quote: string, raw: string) => {
      const rewritten = rewriteDesignSystemShowcaseAssetUrl(raw, designSystemId, baseDir);
      return rewritten === raw ? match : `url(${quote}${rewritten}${quote})`;
    });
}

function rewriteDesignSystemShowcaseAssetUrl(
  rawUrl: string,
  designSystemId: string,
  baseDir: string,
): string {
  const value = rawUrl.trim();
  if (
    value.length === 0
    || value.startsWith('#')
    || value.startsWith('/')
    || /^[a-z][a-z0-9+.-]*:/i.test(value)
  ) {
    return rawUrl;
  }

  const match = /^([^?#]+)([?#].*)?$/.exec(value);
  if (!match) return rawUrl;
  const [, rawPath, suffix = ''] = match;
  if (!rawPath) return rawUrl;
  const relativePath = path.posix.normalize(path.posix.join(baseDir, rawPath));
  if (
    relativePath === '.'
    || relativePath.startsWith('../')
    || path.posix.isAbsolute(relativePath)
  ) {
    return rawUrl;
  }

  const staticUrl = `/api/design-systems/${encodeURIComponent(designSystemId)}/static?path=${encodeURIComponent(relativePath)}`;
  if (suffix.startsWith('?')) return `${staticUrl}&${suffix.slice(1)}`;
  return `${staticUrl}${suffix}`;
}
