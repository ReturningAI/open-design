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

import {
  createDesignSystemBackup,
  designSystemStateDir,
  withDesignSystemMutationLock,
} from './state-store.js';

const BASELINE_SCHEMA_VERSION = 1 as const;
const BASELINE_FILENAME = 'workspace-baseline.json';
const SHA256_RE = /^[a-f0-9]{64}$/u;

export interface DesignSystemTreeEntry {
  sha256: string;
  size: number;
  mode: number;
}

export type DesignSystemTree = Record<string, DesignSystemTreeEntry>;

export type DesignSystemWorkspaceFileClassification =
  | 'clean'
  | 'source-ahead'
  | 'workspace-ahead'
  | 'diverged'
  | 'untracked-conflict'
  | 'source-removed'
  | 'orphaned-workspace-edit';

export type DesignSystemWorkspaceSyncStatus =
  | 'clean'
  | 'source-ahead'
  | 'workspace-ahead'
  | 'diverged'
  | 'untracked-conflict'
  | 'orphaned-workspace-edit';

export type DesignSystemWorkspaceSyncAction =
  | 'none'
  | 'add'
  | 'update'
  | 'remove'
  | 'adopt-baseline'
  | 'remove-baseline'
  | 'preserve';

export interface DesignSystemWorkspaceSyncFile {
  path: string;
  classification: DesignSystemWorkspaceFileClassification;
  action: DesignSystemWorkspaceSyncAction;
  source?: DesignSystemTreeEntry;
  workspace?: DesignSystemTreeEntry;
  baseline?: DesignSystemTreeEntry;
}

export interface DesignSystemWorkspaceSyncPlan {
  status: DesignSystemWorkspaceSyncStatus;
  files: DesignSystemWorkspaceSyncFile[];
  conflicts: string[];
  sourceDigest: string;
  workspaceDigest: string;
  baselineDigest: string;
}

export interface DesignSystemWorkspaceBaseline {
  schemaVersion: typeof BASELINE_SCHEMA_VERSION;
  designSystemId: string;
  updatedAt: string;
  digest: string;
  files: DesignSystemTree;
}

export interface InspectDesignSystemWorkspaceSyncInput {
  runtimeDataDir: string;
  designSystemId: string;
  sourceDir: string;
  workspaceDir: string;
}

export interface ApplyDesignSystemWorkspaceSyncInput extends InspectDesignSystemWorkspaceSyncInput {
  project: Record<string, unknown>;
  registry: Record<string, unknown>;
  backupId?: string;
  replaceConflicts?: boolean;
}

export interface ApplyDesignSystemWorkspaceSyncResult {
  applied: boolean;
  backupId: string | null;
  plan: DesignSystemWorkspaceSyncPlan;
  finalPlan: DesignSystemWorkspaceSyncPlan;
}

export function planDesignSystemWorkspaceSync(input: {
  source: DesignSystemTree;
  workspace: DesignSystemTree;
  baseline: DesignSystemTree;
}): DesignSystemWorkspaceSyncPlan {
  validateTree(input.source);
  validateTree(input.workspace);
  validateTree(input.baseline);
  const paths = new Set([
    ...Object.keys(input.source),
    ...Object.keys(input.workspace),
    ...Object.keys(input.baseline),
  ]);
  const files = [...paths]
    .sort((left, right) => left.localeCompare(right))
    .map((filePath): DesignSystemWorkspaceSyncFile => {
      const source = input.source[filePath];
      const workspace = input.workspace[filePath];
      const baseline = input.baseline[filePath];
      const classification = classifyFile(source, workspace, baseline);
      return {
        path: filePath,
        classification,
        action: actionFor(classification, source, workspace, baseline),
        ...(source ? { source } : {}),
        ...(workspace ? { workspace } : {}),
        ...(baseline ? { baseline } : {}),
      };
    });
  const conflicts = files
    .filter((file) => isConflict(file.classification))
    .map((file) => file.path);
  return {
    status: aggregateStatus(files),
    files,
    conflicts,
    sourceDigest: treeDigest(input.source),
    workspaceDigest: treeDigest(input.workspace),
    baselineDigest: treeDigest(input.baseline),
  };
}

export async function inspectDesignSystemWorkspaceSync(
  input: InspectDesignSystemWorkspaceSyncInput,
): Promise<DesignSystemWorkspaceSyncPlan> {
  assertAbsoluteDirectoryInput(input);
  const [source, workspace, baseline] = await Promise.all([
    snapshotDesignSystemTree(input.sourceDir, 'source'),
    snapshotDesignSystemTree(input.workspaceDir, 'workspace').catch((error) => {
      if (isNodeError(error, 'ENOENT')) return {};
      throw error;
    }),
    readDesignSystemWorkspaceBaseline(input.runtimeDataDir, input.designSystemId),
  ]);
  return planDesignSystemWorkspaceSync({
    source,
    workspace,
    baseline: baseline?.files ?? {},
  });
}

export async function readDesignSystemWorkspaceBaseline(
  runtimeDataDir: string,
  designSystemId: string,
): Promise<DesignSystemWorkspaceBaseline | null> {
  const baselinePath = path.join(designSystemStateDir(runtimeDataDir, designSystemId), BASELINE_FILENAME);
  let raw: string;
  try {
    raw = await readFile(baselinePath, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<DesignSystemWorkspaceBaseline>;
  if (
    parsed.schemaVersion !== BASELINE_SCHEMA_VERSION
    || parsed.designSystemId !== designSystemId
    || typeof parsed.updatedAt !== 'string'
    || typeof parsed.digest !== 'string'
    || !parsed.files
    || typeof parsed.files !== 'object'
    || Array.isArray(parsed.files)
  ) {
    throw new Error(`invalid design-system workspace baseline for ${designSystemId}`);
  }
  validateTree(parsed.files as DesignSystemTree);
  if (parsed.digest !== treeDigest(parsed.files as DesignSystemTree)) {
    throw new Error(`invalid design-system workspace baseline digest for ${designSystemId}`);
  }
  return parsed as DesignSystemWorkspaceBaseline;
}

export async function applyDesignSystemWorkspaceSync(
  input: ApplyDesignSystemWorkspaceSyncInput,
): Promise<ApplyDesignSystemWorkspaceSyncResult> {
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    const plan = await inspectDesignSystemWorkspaceSync(input);
    const baseline = await readDesignSystemWorkspaceBaseline(input.runtimeDataDir, input.designSystemId);
    const nextBaselineFiles = nextBaselineFor(plan, input.replaceConflicts === true);
    const expectedWorkspace = nextWorkspaceFor(plan, input.replaceConflicts === true);
    const workspaceWrites = plan.files.filter((file) => shouldApplyWorkspaceFile(file, input.replaceConflicts === true));
    const baselineChanged = treeDigest(nextBaselineFiles) !== treeDigest(baseline?.files ?? {});
    if (workspaceWrites.length === 0 && !baselineChanged) {
      return { applied: false, backupId: null, plan, finalPlan: plan };
    }

    const backup = await createDesignSystemBackup({
      runtimeDataDir: input.runtimeDataDir,
      designSystemId: input.designSystemId,
      workspaceDir: input.workspaceDir,
      project: input.project,
      registry: input.registry,
      ...(input.backupId ? { backupId: input.backupId } : {}),
    });

    if (workspaceWrites.length > 0) {
      await applyWorkspaceFilesAtomically(input, plan, expectedWorkspace, nextBaselineFiles);
    } else {
      await writeWorkspaceBaseline(input.runtimeDataDir, input.designSystemId, nextBaselineFiles);
    }
    const finalPlan = await inspectDesignSystemWorkspaceSync(input);
    return { applied: true, backupId: backup.id, plan, finalPlan };
  });
}

async function applyWorkspaceFilesAtomically(
  input: ApplyDesignSystemWorkspaceSyncInput,
  plan: DesignSystemWorkspaceSyncPlan,
  expectedWorkspace: DesignSystemTree,
  nextBaselineFiles: DesignSystemTree,
): Promise<void> {
  const transactionId = `sync-${Date.now()}-${randomUUID()}`;
  const stagingDir = `${input.workspaceDir}.${transactionId}.next`;
  const previousDir = `${input.workspaceDir}.${transactionId}.previous`;
  await rm(stagingDir, { recursive: true, force: true });
  await rm(previousDir, { recursive: true, force: true });
  let swapped = false;
  try {
    await copyRegularTree(input.workspaceDir, stagingDir);
    for (const file of plan.files) {
      if (!shouldApplyWorkspaceFile(file, input.replaceConflicts === true)) continue;
      const target = safeTreePath(stagingDir, file.path);
      if (file.source) {
        const sourcePath = safeTreePath(input.sourceDir, file.path);
        const bytes = await readFile(sourcePath);
        assertBytesMatchEntry(bytes, file.source, file.path);
        await writeBufferDurable(target, bytes, file.source.mode);
      } else {
        await rm(target, { force: true });
        await pruneEmptyParents(path.dirname(target), stagingDir);
      }
    }
    const staged = await snapshotDesignSystemTree(stagingDir, 'workspace');
    assertTreesEqual(staged, expectedWorkspace, 'staged workspace');

    await rename(input.workspaceDir, previousDir);
    await rename(stagingDir, input.workspaceDir);
    swapped = true;
    await syncDirectory(path.dirname(input.workspaceDir));
    const restored = await snapshotDesignSystemTree(input.workspaceDir, 'workspace');
    assertTreesEqual(restored, expectedWorkspace, 'workspace readback');
    await writeWorkspaceBaseline(input.runtimeDataDir, input.designSystemId, nextBaselineFiles);
    await rm(previousDir, { recursive: true, force: true });
    await syncDirectory(path.dirname(input.workspaceDir));
  } catch (error) {
    if (swapped) {
      await rm(input.workspaceDir, { recursive: true, force: true });
      await rename(previousDir, input.workspaceDir).catch(() => undefined);
      await syncDirectory(path.dirname(input.workspaceDir));
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function snapshotDesignSystemTree(
  root: string,
  kind: 'source' | 'workspace',
): Promise<DesignSystemTree> {
  const rootStats = await lstat(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error(`design-system ${kind} root is not a regular directory: ${root}`);
  }
  const files: DesignSystemTree = {};
  async function visit(dir: string, relativeDir: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (shouldExclude(relativePath, entry.name, kind)) continue;
      const absolute = path.join(dir, entry.name);
      const stats = await lstat(absolute);
      if (stats.isSymbolicLink()) {
        throw new Error(`design-system ${kind} contains a symbolic link: ${relativePath}`);
      }
      if (stats.isDirectory()) {
        await visit(absolute, relativePath);
      } else if (stats.isFile()) {
        const bytes = await readFile(absolute);
        files[relativePath] = {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          size: bytes.length,
          mode: stats.mode & 0o777,
        };
      } else {
        throw new Error(`design-system ${kind} contains an unsupported entry: ${relativePath}`);
      }
    }
  }
  await visit(root, '');
  return files;
}

function shouldExclude(relativePath: string, name: string, kind: 'source' | 'workspace'): boolean {
  const segments = relativePath.split('/');
  if (segments.includes('.git') || segments.includes('node_modules')) return true;
  if (name === '.DS_Store' || isEditorTemporaryName(name)) return true;
  if (segments.length === 1 && name === 'metadata.json') return true;
  if (segments[0] === 'revisions') return true;
  if (
    kind === 'workspace'
    && (
      segments[0] === '.file-versions'
      || segments[0] === '.live-artifacts'
      || segments[0] === '.od-skills'
    )
  ) return true;
  return false;
}

function isEditorTemporaryName(name: string): boolean {
  return name.endsWith('~')
    || name.startsWith('.#')
    || /\.(?:swp|swo|tmp)$/iu.test(name)
    || /^#.*#$/u.test(name);
}

function classifyFile(
  source: DesignSystemTreeEntry | undefined,
  workspace: DesignSystemTreeEntry | undefined,
  baseline: DesignSystemTreeEntry | undefined,
): DesignSystemWorkspaceFileClassification {
  if (source && workspace && equalEntry(source, workspace)) return 'clean';
  if (source && workspace && !baseline) return 'untracked-conflict';
  if (source && workspace && baseline) {
    if (equalEntry(workspace, baseline) && !equalEntry(source, baseline)) return 'source-ahead';
    if (equalEntry(source, baseline) && !equalEntry(workspace, baseline)) return 'workspace-ahead';
    return 'diverged';
  }
  if (source && !workspace) {
    if (!baseline) return 'source-ahead';
    return equalEntry(source, baseline) ? 'workspace-ahead' : 'diverged';
  }
  if (!source && workspace) {
    if (!baseline) return 'workspace-ahead';
    return equalEntry(workspace, baseline) ? 'source-removed' : 'orphaned-workspace-edit';
  }
  return 'source-removed';
}

function actionFor(
  classification: DesignSystemWorkspaceFileClassification,
  source: DesignSystemTreeEntry | undefined,
  workspace: DesignSystemTreeEntry | undefined,
  baseline: DesignSystemTreeEntry | undefined,
): DesignSystemWorkspaceSyncAction {
  if (classification === 'clean') return baseline && source && equalEntry(baseline, source) ? 'none' : 'adopt-baseline';
  if (classification === 'source-ahead') return workspace ? 'update' : 'add';
  if (classification === 'source-removed') return workspace ? 'remove' : 'remove-baseline';
  return 'preserve';
}

function aggregateStatus(files: DesignSystemWorkspaceSyncFile[]): DesignSystemWorkspaceSyncStatus {
  const classifications = new Set(files.map((file) => file.classification));
  if (classifications.has('diverged')) return 'diverged';
  if (classifications.has('untracked-conflict')) return 'untracked-conflict';
  if (classifications.has('orphaned-workspace-edit')) return 'orphaned-workspace-edit';
  if (classifications.has('workspace-ahead')) return 'workspace-ahead';
  if (classifications.has('source-ahead') || classifications.has('source-removed')) return 'source-ahead';
  return 'clean';
}

function isConflict(classification: DesignSystemWorkspaceFileClassification): boolean {
  return classification === 'diverged'
    || classification === 'untracked-conflict'
    || classification === 'orphaned-workspace-edit';
}

function shouldApplyWorkspaceFile(file: DesignSystemWorkspaceSyncFile, replaceConflicts: boolean): boolean {
  return file.classification === 'source-ahead'
    || file.classification === 'source-removed'
    || (replaceConflicts && isConflict(file.classification));
}

function nextWorkspaceFor(plan: DesignSystemWorkspaceSyncPlan, replaceConflicts: boolean): DesignSystemTree {
  const next: DesignSystemTree = {};
  for (const file of plan.files) {
    if (shouldApplyWorkspaceFile(file, replaceConflicts)) {
      if (file.source) next[file.path] = file.source;
      continue;
    }
    if (file.workspace) next[file.path] = file.workspace;
  }
  return next;
}

function nextBaselineFor(plan: DesignSystemWorkspaceSyncPlan, replaceConflicts: boolean): DesignSystemTree {
  const next: DesignSystemTree = {};
  for (const file of plan.files) {
    if (file.classification === 'clean' || file.classification === 'source-ahead') {
      if (file.source) next[file.path] = file.source;
      continue;
    }
    if (file.classification === 'source-removed') continue;
    if (replaceConflicts && isConflict(file.classification)) {
      if (file.source) next[file.path] = file.source;
      continue;
    }
    if (file.baseline) next[file.path] = file.baseline;
  }
  return next;
}

async function writeWorkspaceBaseline(
  runtimeDataDir: string,
  designSystemId: string,
  files: DesignSystemTree,
): Promise<void> {
  const baseline: DesignSystemWorkspaceBaseline = {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    designSystemId,
    updatedAt: new Date().toISOString(),
    digest: treeDigest(files),
    files: sortedTree(files),
  };
  await writeBufferDurable(
    path.join(designSystemStateDir(runtimeDataDir, designSystemId), BASELINE_FILENAME),
    Buffer.from(`${JSON.stringify(baseline, null, 2)}\n`, 'utf8'),
    0o600,
  );
}

async function copyRegularTree(source: string, destination: string): Promise<void> {
  const stats = await lstat(source);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`design-system workspace is not a regular directory: ${source}`);
  }
  await mkdir(destination, { recursive: true, mode: stats.mode & 0o777 });
  await chmod(destination, stats.mode & 0o777);
  for (const entry of (await readdir(source, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    const entryStats = await lstat(sourcePath);
    if (entryStats.isSymbolicLink()) throw new Error(`design-system workspace contains a symbolic link: ${sourcePath}`);
    if (entryStats.isDirectory()) await copyRegularTree(sourcePath, destinationPath);
    else if (entryStats.isFile()) await writeBufferDurable(destinationPath, await readFile(sourcePath), entryStats.mode & 0o777);
    else throw new Error(`design-system workspace contains an unsupported entry: ${sourcePath}`);
  }
  await syncDirectory(destination);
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
    // Some supported filesystems reject directory fsync. File fsync still holds.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function pruneEmptyParents(start: string, boundary: string): Promise<void> {
  let current = start;
  const root = path.resolve(boundary);
  while (path.resolve(current) !== root && isWithin(root, path.resolve(current))) {
    try {
      if ((await readdir(current)).length > 0) return;
      await rm(current, { recursive: false });
      current = path.dirname(current);
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return;
      throw error;
    }
  }
}

function validateTree(tree: DesignSystemTree): void {
  for (const [filePath, value] of Object.entries(tree)) {
    if (!isSafeRelativePath(filePath)) throw new Error(`unsafe design-system path: ${filePath}`);
    if (
      !value
      || typeof value !== 'object'
      || !SHA256_RE.test(value.sha256)
      || !Number.isSafeInteger(value.size)
      || value.size < 0
      || !Number.isSafeInteger(value.mode)
    ) {
      throw new Error(`invalid design-system tree entry: ${filePath}`);
    }
  }
}

function treeDigest(tree: DesignSystemTree): string {
  const hash = createHash('sha256');
  for (const [filePath, value] of Object.entries(tree).sort(([left], [right]) => left.localeCompare(right))) {
    hash
      .update(filePath)
      .update('\0')
      .update(value.sha256)
      .update('\0')
      .update(String(value.size))
      .update('\0')
      .update(String(value.mode))
      .update('\n');
  }
  return hash.digest('hex');
}

function sortedTree(tree: DesignSystemTree): DesignSystemTree {
  return Object.fromEntries(Object.entries(tree).sort(([left], [right]) => left.localeCompare(right)));
}

function equalEntry(left: DesignSystemTreeEntry, right: DesignSystemTreeEntry): boolean {
  return left.sha256 === right.sha256 && left.size === right.size && left.mode === right.mode;
}

function assertBytesMatchEntry(bytes: Buffer, expected: DesignSystemTreeEntry, filePath: string): void {
  const actual = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  };
  if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) {
    throw new Error(`design-system source changed during sync: ${filePath}`);
  }
}

function assertTreesEqual(actual: DesignSystemTree, expected: DesignSystemTree, label: string): void {
  if (JSON.stringify(sortedTree(actual)) !== JSON.stringify(sortedTree(expected))) {
    throw new Error(`design-system sync verification failed: ${label} mismatch`);
  }
}

function safeTreePath(root: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) throw new Error(`unsafe design-system path: ${relativePath}`);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(root, ...relativePath.split('/'));
  if (!isWithin(resolvedRoot, resolved) || resolved === resolvedRoot) {
    throw new Error(`unsafe design-system path: ${relativePath}`);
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
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function assertAbsoluteDirectoryInput(input: InspectDesignSystemWorkspaceSyncInput): void {
  if (!path.isAbsolute(input.runtimeDataDir) || !path.isAbsolute(input.sourceDir) || !path.isAbsolute(input.workspaceDir)) {
    throw new Error('design-system sync paths must be absolute');
  }
  const runtimeRoot = path.resolve(input.runtimeDataDir);
  const workspace = path.resolve(input.workspaceDir);
  if (!isWithin(runtimeRoot, workspace) || workspace === runtimeRoot) {
    throw new Error('design-system workspace must be inside runtimeDataDir');
  }
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}
