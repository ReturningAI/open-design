import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';

import { resolveDesignSystemPromptContextFromRoot, type DesignSystemPromptContext } from './index.js';
import {
  createDesignSystemBackup,
  designSystemStateDir,
  readDesignSystemOwnership,
  withDesignSystemMutationLock,
} from './state-store.js';

const SNAPSHOT_SCHEMA_VERSION = 1 as const;
const POINTER_SCHEMA_VERSION = 1 as const;
const MIGRATION_SCHEMA_VERSION = 1 as const;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const SAFE_REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export type PublishedDesignSystemSnapshotStatus = 'published' | 'legacy-captured';
export type PublishedDesignSystemMigrationStatus =
  | 'legacy-captured'
  | 'published-migration-blocked'
  | 'not-required';

export interface PublishedDesignSystemFileEntry {
  path: string;
  sha256: string;
  size: number;
  mode: number;
}

export interface PublishedDesignSystemManifest {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  designSystemId: string;
  revisionId: string;
  status: PublishedDesignSystemSnapshotStatus;
  title: string;
  createdAt: string;
  publishedPackageDigest: string;
  promptContextDigest: string;
  files: PublishedDesignSystemFileEntry[];
}

export interface PublishedDesignSystemMigration {
  schemaVersion: typeof MIGRATION_SCHEMA_VERSION;
  designSystemId: string;
  status: PublishedDesignSystemMigrationStatus;
  migratedAt: string;
  revisionId?: string;
  publishedPackageDigest?: string;
  promptContextDigest?: string;
  reason?: string;
}

export interface ResolvedPublishedDesignSystemSnapshot {
  revisionDir: string;
  packageParentRoot: string;
  packageRoot: string;
  manifest: PublishedDesignSystemManifest;
  prompt: DesignSystemPromptContext;
}

export class PublishedDesignSystemError extends Error {
  readonly code:
    | 'PUBLISHED_SNAPSHOT_INVALID'
    | 'DESIGN_SYSTEM_CONFLICT'
    | 'DESIGN_SYSTEM_NOT_REFRESHED';

  constructor(
    code: PublishedDesignSystemError['code'],
    message: string,
  ) {
    super(message);
    this.name = 'PublishedDesignSystemError';
    this.code = code;
  }
}

type SyncPlanInput = { status: string; conflicts: string[] };
type BeforePublishedPointerSwap = (
  previousSnapshot: ResolvedPublishedDesignSystemSnapshot | null,
) => void | Promise<void>;
type PublishTestHooks = { beforePointerSwap?: BeforePublishedPointerSwap };
type MigrationTestHooks = { beforeCapture?: () => void | Promise<void> };

export async function publishDesignSystemDraft(input: {
  runtimeDataDir: string;
  designSystemId: string;
  workspaceDir: string;
  title: string;
  project: Record<string, unknown>;
  registry: Record<string, unknown>;
  syncPlan: SyncPlanInput;
  revisionId?: string;
  now?: Date;
  beforePointerSwap?: BeforePublishedPointerSwap;
  testHooks?: PublishTestHooks;
}) {
  if (input.syncPlan.conflicts.length > 0) {
    throw new PublishedDesignSystemError(
      'DESIGN_SYSTEM_CONFLICT',
      `design-system draft has conflicts: ${input.syncPlan.conflicts.join(', ')}`,
    );
  }
  if (input.syncPlan.status !== 'clean' && input.syncPlan.status !== 'workspace-ahead') {
    throw new PublishedDesignSystemError(
      'DESIGN_SYSTEM_NOT_REFRESHED',
      `design-system draft must be refreshed before publish: ${input.syncPlan.status}`,
    );
  }
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    const ownership = await readDesignSystemOwnership(input.runtimeDataDir, input.designSystemId);
    if (!ownership || ownership.ownership === 'ownership-unknown' || ownership.ownership === 'built-in') {
      throw new PublishedDesignSystemError(
        'PUBLISHED_SNAPSHOT_INVALID',
        `design-system ownership is not publishable: ${input.designSystemId}`,
      );
    }
    const backup = await createDesignSystemBackup({
      runtimeDataDir: input.runtimeDataDir,
      designSystemId: input.designSystemId,
      workspaceDir: input.workspaceDir,
      project: input.project,
      registry: input.registry,
    });
    const captured = await captureSnapshot({
      runtimeDataDir: input.runtimeDataDir,
      designSystemId: input.designSystemId,
      sourceDir: input.workspaceDir,
      title: input.title,
      status: 'published',
      ...(input.revisionId ? { revisionId: input.revisionId } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.beforePointerSwap ? { beforePointerSwap: input.beforePointerSwap } : {}),
      ...(input.testHooks ? { testHooks: input.testHooks } : {}),
    });
    return { ...captured.manifest, packageRoot: captured.packageRoot, backupId: backup.id };
  });
}

export async function unpublishDesignSystemSnapshot(input: {
  runtimeDataDir: string;
  designSystemId: string;
  workspaceDir: string;
  project: Record<string, unknown>;
  registry: Record<string, unknown>;
}) {
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    const current = await resolvePublishedDesignSystemSnapshot({
      runtimeDataDir: input.runtimeDataDir,
      designSystemId: input.designSystemId,
    });
    if (!current) return { unpublished: false, backupId: null };
    const backup = await createDesignSystemBackup({
      runtimeDataDir: input.runtimeDataDir,
      designSystemId: input.designSystemId,
      workspaceDir: input.workspaceDir,
      project: input.project,
      registry: input.registry,
    });
    const stateDir = designSystemStateDir(input.runtimeDataDir, input.designSystemId);
    const pointerPath = path.join(stateDir, 'current-published.json');
    const quarantinePath = path.join(stateDir, `.current-published-${randomUUID()}.unpublished`);
    await rename(pointerPath, quarantinePath);
    try {
      await syncDirectory(stateDir);
      await rm(quarantinePath, { force: true });
      await syncDirectory(stateDir);
    } catch (error) {
      await rename(quarantinePath, pointerPath).catch(() => undefined);
      await syncDirectory(stateDir).catch(() => undefined);
      throw error;
    }
    return {
      unpublished: true,
      backupId: backup.id,
      previousRevisionId: current.manifest.revisionId,
    };
  });
}

export async function resolvePublishedDesignSystemSnapshot(input: {
  runtimeDataDir: string;
  designSystemId: string;
}): Promise<ResolvedPublishedDesignSystemSnapshot | null> {
  const stateDir = designSystemStateDir(input.runtimeDataDir, input.designSystemId);
  const pointerPath = path.join(stateDir, 'current-published.json');
  let pointerRaw: string;
  try {
    pointerRaw = await readFile(pointerPath, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw invalidSnapshot(input.designSystemId, error);
  }
  try {
    const pointer = parseObject(pointerRaw);
    if (
      pointer.schemaVersion !== POINTER_SCHEMA_VERSION
      || pointer.designSystemId !== input.designSystemId
      || typeof pointer.revisionId !== 'string'
      || !isSafeRevisionId(pointer.revisionId)
      || (pointer.status !== 'published' && pointer.status !== 'legacy-captured')
      || !isDigest(pointer.publishedPackageDigest)
      || !isDigest(pointer.promptContextDigest)
    ) {
      throw new Error('invalid published pointer');
    }
    const revisionDir = path.join(stateDir, 'published', pointer.revisionId);
    const resolved = await verifySnapshotDirectory(
      revisionDir,
      input.designSystemId,
      pointer.revisionId,
    );
    if (
      resolved.manifest.status !== pointer.status
      ||
      resolved.manifest.publishedPackageDigest !== pointer.publishedPackageDigest
      || resolved.manifest.promptContextDigest !== pointer.promptContextDigest
    ) {
      throw new Error('published pointer digest mismatch');
    }
    return resolved;
  } catch (error) {
    throw invalidSnapshot(input.designSystemId, error);
  }
}

export async function resolvePublishedDesignSystemRevisionSnapshot(input: {
  runtimeDataDir: string;
  designSystemId: string;
  revisionId: string;
}): Promise<ResolvedPublishedDesignSystemSnapshot> {
  try {
    userDirId(input.designSystemId);
    if (!isSafeRevisionId(input.revisionId)) {
      throw new Error('invalid published revision id');
    }
    const revisionDir = path.join(
      designSystemStateDir(input.runtimeDataDir, input.designSystemId),
      'published',
      input.revisionId,
    );
    return await verifySnapshotDirectory(
      revisionDir,
      input.designSystemId,
      input.revisionId,
    );
  } catch (error) {
    throw invalidSnapshot(input.designSystemId, error);
  }
}

export async function migrateLegacyPublishedDesignSystem(input: {
  runtimeDataDir: string;
  designSystemId: string;
  sourceDir: string;
  workspaceDir?: string;
  title: string;
  legacyStatus: string;
  revisionId?: string;
  now?: Date;
  testHooks?: MigrationTestHooks;
}): Promise<PublishedDesignSystemMigration> {
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    const existing = await readPublishedDesignSystemMigration(
      input.runtimeDataDir,
      input.designSystemId,
    );
    if (existing) return existing;
    const migratedAt = (input.now ?? new Date()).toISOString();
    if (input.legacyStatus !== 'published') {
      const notRequired: PublishedDesignSystemMigration = {
        schemaVersion: MIGRATION_SCHEMA_VERSION,
        designSystemId: input.designSystemId,
        status: 'not-required',
        migratedAt,
      };
      await writeMigration(input.runtimeDataDir, notRequired);
      return notRequired;
    }
    const ownership = await readDesignSystemOwnership(input.runtimeDataDir, input.designSystemId);
    if (!ownership || ownership.ownership === 'ownership-unknown') {
      const blocked: PublishedDesignSystemMigration = {
        schemaVersion: MIGRATION_SCHEMA_VERSION,
        designSystemId: input.designSystemId,
        status: 'published-migration-blocked',
        migratedAt,
        reason: 'verified ownership is required before legacy publication capture',
      };
      await writeMigration(input.runtimeDataDir, blocked);
      return blocked;
    }
    try {
      await input.testHooks?.beforeCapture?.();
      let designOverride: Buffer | undefined;
      if (input.workspaceDir) {
        try {
          designOverride = await readFile(path.join(input.workspaceDir, 'DESIGN.md'));
        } catch (error) {
          if (!isNodeError(error, 'ENOENT')) throw error;
        }
      }
      const captured = await captureSnapshot({
        runtimeDataDir: input.runtimeDataDir,
        designSystemId: input.designSystemId,
        sourceDir: input.sourceDir,
        title: input.title,
        status: 'legacy-captured',
        ...(input.revisionId ? { revisionId: input.revisionId } : {}),
        ...(input.now ? { now: input.now } : {}),
        ...(designOverride ? { designOverride } : {}),
      });
      const result: PublishedDesignSystemMigration = {
        schemaVersion: MIGRATION_SCHEMA_VERSION,
        designSystemId: input.designSystemId,
        status: 'legacy-captured',
        migratedAt,
        revisionId: captured.manifest.revisionId,
        publishedPackageDigest: captured.manifest.publishedPackageDigest,
        promptContextDigest: captured.manifest.promptContextDigest,
      };
      await writeMigration(input.runtimeDataDir, result);
      return result;
    } catch (error) {
      const blocked: PublishedDesignSystemMigration = {
        schemaVersion: MIGRATION_SCHEMA_VERSION,
        designSystemId: input.designSystemId,
        status: 'published-migration-blocked',
        migratedAt,
        reason: error instanceof Error ? error.message : String(error),
      };
      await writeMigration(input.runtimeDataDir, blocked);
      return blocked;
    }
  });
}

export async function readPublishedDesignSystemMigration(
  runtimeDataDir: string,
  designSystemId: string,
): Promise<PublishedDesignSystemMigration | null> {
  const filePath = path.join(designSystemStateDir(runtimeDataDir, designSystemId), 'published-migration.json');
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
  const parsed = parseObject(raw) as Partial<PublishedDesignSystemMigration>;
  if (
    parsed.schemaVersion !== MIGRATION_SCHEMA_VERSION
    || parsed.designSystemId !== designSystemId
    || !isMigrationStatus(parsed.status)
    || typeof parsed.migratedAt !== 'string'
  ) {
    throw new Error(`invalid published migration state for ${designSystemId}`);
  }
  return parsed as PublishedDesignSystemMigration;
}

async function captureSnapshot(input: {
  runtimeDataDir: string;
  designSystemId: string;
  sourceDir: string;
  title: string;
  status: PublishedDesignSystemSnapshotStatus;
  revisionId?: string;
  designOverride?: Buffer;
  now?: Date;
  beforePointerSwap?: BeforePublishedPointerSwap;
  testHooks?: PublishTestHooks;
}): Promise<ResolvedPublishedDesignSystemSnapshot> {
  const revisionId = input.revisionId ?? defaultRevisionId(input.now ?? new Date());
  if (!isSafeRevisionId(revisionId)) throw new Error('invalid published revision id');
  const dirId = userDirId(input.designSystemId);
  const stateDir = designSystemStateDir(input.runtimeDataDir, input.designSystemId);
  const publishedDir = path.join(stateDir, 'published');
  const revisionDir = path.join(publishedDir, revisionId);
  const stagingDir = path.join(stateDir, `.published-${revisionId}-${randomUUID()}.next`);
  const packageParentRoot = path.join(stagingDir, 'package');
  const packageRoot = path.join(packageParentRoot, dirId);
  const pointerPath = path.join(stateDir, 'current-published.json');
  let previousPointer: Buffer | null = null;
  try {
    previousPointer = await readFile(pointerPath);
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error;
  }
  const previousSnapshot = previousPointer
    ? await resolvePublishedDesignSystemSnapshot({
        runtimeDataDir: input.runtimeDataDir,
        designSystemId: input.designSystemId,
      })
    : null;
  let promoted = false;
  try {
    if (await pathExists(revisionDir)) throw new Error(`published revision already exists: ${revisionId}`);
    await mkdir(packageRoot, { recursive: true });
    const sourceFiles = await collectPackageFiles(input.sourceDir);
    await materializePackage(input.sourceDir, packageRoot, sourceFiles);
    if (input.designOverride) {
      await writeBufferDurable(path.join(packageRoot, 'DESIGN.md'), input.designOverride, 0o644);
    }
    const files = await collectPackageFiles(packageRoot);
    if (!files.some((entry) => entry.path === 'DESIGN.md')) {
      throw new Error('published package is missing DESIGN.md');
    }
    const publishedPackageDigest = packageDigest(files);
    const prompt = await resolveDesignSystemPromptContextFromRoot(
      input.designSystemId,
      input.title,
      packageParentRoot,
    );
    const manifest: PublishedDesignSystemManifest = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      designSystemId: input.designSystemId,
      revisionId,
      status: input.status,
      title: input.title,
      createdAt: (input.now ?? new Date()).toISOString(),
      publishedPackageDigest,
      promptContextDigest: prompt.digest,
      files,
    };
    await writeJsonDurable(path.join(stagingDir, 'manifest.json'), manifest);
    await verifySnapshotDirectory(stagingDir, input.designSystemId, revisionId);
    await input.beforePointerSwap?.(previousSnapshot);
    await input.testHooks?.beforePointerSwap?.(previousSnapshot);
    await mkdir(publishedDir, { recursive: true });
    await rename(stagingDir, revisionDir);
    promoted = true;
    await syncDirectory(publishedDir);
    await writeJsonDurable(pointerPath, {
      schemaVersion: POINTER_SCHEMA_VERSION,
      designSystemId: input.designSystemId,
      revisionId,
      status: input.status,
      publishedPackageDigest,
      promptContextDigest: prompt.digest,
    });
    return verifySnapshotDirectory(revisionDir, input.designSystemId, revisionId);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (promoted) {
      if (previousPointer) await writeBufferDurable(pointerPath, previousPointer, 0o600);
      else await rm(pointerPath, { force: true }).catch(() => undefined);
      await rm(revisionDir, { recursive: true, force: true }).catch(() => undefined);
      await syncDirectory(publishedDir);
    }
    throw error;
  }
}

async function verifySnapshotDirectory(
  revisionDir: string,
  designSystemId: string,
  revisionId: string,
): Promise<ResolvedPublishedDesignSystemSnapshot> {
  const manifest = parseSnapshotManifest(
    await readFile(path.join(revisionDir, 'manifest.json'), 'utf8'),
    designSystemId,
    revisionId,
  );
  const dirId = userDirId(designSystemId);
  const packageParentRoot = path.join(revisionDir, 'package');
  const packageRoot = path.join(packageParentRoot, dirId);
  const files = await collectPackageFiles(packageRoot, {
    includeDaemonManagedSkills: manifest.files.some((entry) => entry.path.startsWith('.od-skills/')),
  });
  if (JSON.stringify(files) !== JSON.stringify(manifest.files)) {
    throw new Error('published package file manifest mismatch');
  }
  if (packageDigest(files) !== manifest.publishedPackageDigest) {
    throw new Error('published package digest mismatch');
  }
  const prompt = await resolveDesignSystemPromptContextFromRoot(
    designSystemId,
    manifest.title,
    packageParentRoot,
  );
  if (prompt.digest !== manifest.promptContextDigest) {
    throw new Error('published prompt context digest mismatch');
  }
  return { revisionDir, packageParentRoot, packageRoot, manifest, prompt };
}

async function collectPackageFiles(
  root: string,
  options: { includeDaemonManagedSkills?: boolean } = {},
): Promise<PublishedDesignSystemFileEntry[]> {
  const rootStats = await lstat(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error(`published package root is not a regular directory: ${root}`);
  }
  const entries: PublishedDesignSystemFileEntry[] = [];
  async function visit(dir: string, relativeDir: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (excludePackagePath(relativePath, entry.name, options)) continue;
      const absolute = path.join(dir, entry.name);
      const stats = await lstat(absolute);
      if (stats.isSymbolicLink()) throw new Error(`published package contains a symbolic link: ${relativePath}`);
      if (stats.isDirectory()) await visit(absolute, relativePath);
      else if (stats.isFile()) {
        const bytes = await readFile(absolute);
        entries.push({
          path: relativePath,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          size: bytes.length,
          mode: stats.mode & 0o777,
        });
      } else throw new Error(`published package contains an unsupported entry: ${relativePath}`);
    }
  }
  await visit(root, '');
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

async function materializePackage(
  sourceRoot: string,
  destinationRoot: string,
  files: PublishedDesignSystemFileEntry[],
): Promise<void> {
  for (const entry of files) {
    const sourcePath = safePackagePath(sourceRoot, entry.path);
    const bytes = await readFile(sourcePath);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== entry.sha256 || bytes.length !== entry.size) {
      throw new Error(`package changed during publication: ${entry.path}`);
    }
    await writeBufferDurable(safePackagePath(destinationRoot, entry.path), bytes, entry.mode);
  }
}

function packageDigest(files: PublishedDesignSystemFileEntry[]): string {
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

function parseSnapshotManifest(
  raw: string,
  designSystemId: string,
  revisionId: string,
): PublishedDesignSystemManifest {
  const parsed = parseObject(raw) as Partial<PublishedDesignSystemManifest>;
  if (
    parsed.schemaVersion !== SNAPSHOT_SCHEMA_VERSION
    || parsed.designSystemId !== designSystemId
    || parsed.revisionId !== revisionId
    || (parsed.status !== 'published' && parsed.status !== 'legacy-captured')
    || typeof parsed.title !== 'string'
    || !parsed.title.trim()
    || typeof parsed.createdAt !== 'string'
    || !isDigest(parsed.publishedPackageDigest)
    || !isDigest(parsed.promptContextDigest)
    || !Array.isArray(parsed.files)
  ) {
    throw new Error('invalid published snapshot manifest');
  }
  for (const entry of parsed.files) {
    if (
      !entry
      || typeof entry.path !== 'string'
      || !isSafeRelativePath(entry.path)
      || !isDigest(entry.sha256)
      || !Number.isSafeInteger(entry.size)
      || !Number.isSafeInteger(entry.mode)
    ) throw new Error('invalid published snapshot file entry');
  }
  return parsed as PublishedDesignSystemManifest;
}

async function writeMigration(
  runtimeDataDir: string,
  migration: PublishedDesignSystemMigration,
): Promise<void> {
  await writeJsonDurable(
    path.join(designSystemStateDir(runtimeDataDir, migration.designSystemId), 'published-migration.json'),
    migration,
  );
}

async function writeJsonDurable(filePath: string, value: unknown): Promise<void> {
  await writeBufferDurable(filePath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'), 0o600);
}

async function writeBufferDurable(filePath: string, bytes: Buffer, mode: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${randomUUID()}`;
  try {
    const handle = await open(temporary, 'wx', mode);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, mode);
    await rename(temporary, filePath);
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function syncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    // File fsync remains authoritative on filesystems that reject directory fsync.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function excludePackagePath(
  relativePath: string,
  name: string,
  options: { includeDaemonManagedSkills?: boolean } = {},
): boolean {
  const segments = relativePath.split('/');
  if (segments.includes('.git') || segments.includes('node_modules')) return true;
  if (name === '.DS_Store' || isEditorTemporaryName(name)) return true;
  if (segments.length === 1 && name === 'metadata.json') return true;
  if (segments[0] === 'revisions') return true;
  if (
    segments[0] === '.file-versions'
    || segments[0] === '.live-artifacts'
    || (!options.includeDaemonManagedSkills && segments[0] === '.od-skills')
  ) return true;
  return false;
}

function isEditorTemporaryName(name: string): boolean {
  return name.endsWith('~')
    || name.startsWith('.#')
    || /\.(?:swp|swo|tmp)$/iu.test(name)
    || /^#.*#$/u.test(name);
}

function userDirId(designSystemId: string): string {
  if (!designSystemId.startsWith('user:')) throw new Error('published snapshots require a user design-system id');
  const dirId = designSystemId.slice('user:'.length);
  if (!/^[A-Za-z0-9._-]{1,120}$/u.test(dirId)) throw new Error('invalid user design-system id');
  return dirId;
}

function safePackagePath(root: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) throw new Error(`unsafe package path: ${relativePath}`);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(root, ...relativePath.split('/'));
  if (!isWithin(resolvedRoot, resolved) || resolved === resolvedRoot) {
    throw new Error(`unsafe package path: ${relativePath}`);
  }
  return resolved;
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value)) return false;
  const normalized = path.posix.normalize(value);
  return normalized === value
    && normalized !== '.'
    && normalized !== '..'
    && !normalized.startsWith('../')
    && !normalized.includes('/../');
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function parseObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected JSON object');
  return parsed as Record<string, unknown>;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function isSafeRevisionId(value: string): boolean {
  return SAFE_REVISION_RE.test(value) && value !== '.' && value !== '..';
}

function isMigrationStatus(value: unknown): value is PublishedDesignSystemMigrationStatus {
  return value === 'legacy-captured'
    || value === 'published-migration-blocked'
    || value === 'not-required';
}

function defaultRevisionId(now: Date): string {
  return `revision-${now.toISOString().replace(/[^0-9TZ]/gu, '')}-${randomUUID()}`;
}

function invalidSnapshot(designSystemId: string, cause: unknown): PublishedDesignSystemError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new PublishedDesignSystemError(
    'PUBLISHED_SNAPSHOT_INVALID',
    `published snapshot is invalid for ${designSystemId}: ${detail}`,
  );
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}
