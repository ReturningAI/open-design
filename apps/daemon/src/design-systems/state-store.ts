import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const STATE_SCHEMA_VERSION = 1 as const;
const STATE_ROOT_NAME = 'design-system-state';

export type DesignSystemOwnership =
  | 'external-local'
  | 'external-github'
  | 'daemon-created'
  | 'brand-owned'
  | 'built-in'
  | 'ownership-unknown';

export type DesignSystemOwnershipMigrationStatus =
  | 'registered'
  | 'migrated'
  | 'ownership-unknown'
  | 'manually-classified';

export type DesignSystemOwnershipUnknownReason =
  | 'ambiguous-evidence'
  | 'moved-source'
  | 'changed-remote'
  | 'missing-evidence'
  | 'unsafe-path';

export interface DesignSystemOwnershipState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  designSystemId: string;
  ownership: DesignSystemOwnership;
  source?: {
    kind: DesignSystemOwnership;
    canonicalLocator?: string;
    locatorFingerprint?: string;
  };
  draftProjectId?: string;
  ownershipMigration: {
    status: DesignSystemOwnershipMigrationStatus;
    classifiedAt: string;
    reason?: DesignSystemOwnershipUnknownReason;
    backupId?: string;
  };
}

export interface RegisterDesignSystemOwnershipInput {
  runtimeDataDir: string;
  designSystemId: string;
  ownership: Exclude<DesignSystemOwnership, 'ownership-unknown'>;
  canonicalLocator?: string;
  locatorFingerprint?: string;
  draftProjectId?: string;
  now?: Date;
}

export interface LegacyDesignSystemCreationEvidence {
  createdByOpenDesign: boolean;
  designSystemId: string;
  projectDesignSystemId: string;
  projectId: string;
}

export interface LegacyDesignSystemExpectedSource {
  ownership: 'external-local' | 'external-github';
  canonicalLocator: string;
}

export interface MigrateLegacyDesignSystemOwnershipInput {
  runtimeDataDir: string;
  designSystemId: string;
  installedDir: string;
  brandDesignSystemIds?: Iterable<string>;
  builtInRoots?: Iterable<string>;
  creationEvidence?: LegacyDesignSystemCreationEvidence;
  expectedSource?: LegacyDesignSystemExpectedSource;
  now?: Date;
}

export interface ClassifyDesignSystemOwnershipInput {
  runtimeDataDir: string;
  designSystemId: string;
  ownership: Exclude<DesignSystemOwnership, 'ownership-unknown'>;
  canonicalLocator?: string;
  draftProjectId?: string;
  verifiedBackup?: { id: string; verified: boolean };
  now?: Date;
}

export interface DesignSystemOwnershipStatus {
  designSystemId: string;
  ownership: DesignSystemOwnership;
  migrationStatus: DesignSystemOwnershipMigrationStatus;
  readOnly: boolean;
  sourceKind?: DesignSystemOwnership;
  locatorFingerprint?: string;
  reason?: DesignSystemOwnershipUnknownReason;
  backupId?: string;
}

export function fingerprintDesignSystemLocator(
  ownership: DesignSystemOwnership,
  canonicalLocator: string,
): string {
  return createHash('sha256')
    .update(ownership)
    .update('\0')
    .update(canonicalLocator)
    .digest('hex');
}

export function designSystemStateDir(runtimeDataDir: string, designSystemId: string): string {
  assertRuntimeDataDir(runtimeDataDir);
  assertDesignSystemId(designSystemId);
  return path.join(runtimeDataDir, STATE_ROOT_NAME, encodeURIComponent(designSystemId));
}

export async function readDesignSystemOwnership(
  runtimeDataDir: string,
  designSystemId: string,
): Promise<DesignSystemOwnershipState | null> {
  const statePath = path.join(designSystemStateDir(runtimeDataDir, designSystemId), 'state.json');
  let raw: string;
  try {
    raw = await readFile(statePath, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
  return parseOwnershipState(raw, designSystemId);
}

export async function registerDesignSystemOwnership(
  input: RegisterDesignSystemOwnershipInput,
): Promise<DesignSystemOwnershipState> {
  const normalizedInput = await normalizeOwnershipRegistration(input);
  const existing = await readDesignSystemOwnership(
    normalizedInput.runtimeDataDir,
    normalizedInput.designSystemId,
  );
  const next = buildState({
    ...normalizedInput,
    migrationStatus: 'registered',
  });
  if (existing) {
    if (sameRegistration(existing, next)) return existing;
    throw new Error(`design system ownership is already registered for ${input.designSystemId}`);
  }
  await writeOwnershipState(input.runtimeDataDir, next);
  return next;
}

async function normalizeOwnershipRegistration(
  input: RegisterDesignSystemOwnershipInput,
): Promise<RegisterDesignSystemOwnershipInput> {
  if (input.ownership !== 'external-local' && input.ownership !== 'external-github') {
    return input;
  }
  const locator = input.canonicalLocator?.trim();
  if (!locator) {
    throw new Error(`${input.ownership} ownership requires a canonical locator`);
  }
  if (input.ownership === 'external-local') {
    if (!path.isAbsolute(locator)) {
      throw new Error('external-local ownership requires an absolute canonical locator');
    }
    return { ...input, canonicalLocator: await realpath(locator) };
  }
  return { ...input, canonicalLocator: canonicalizeDesignSystemGitLocator(locator) };
}

export async function migrateLegacyDesignSystemOwnership(
  input: MigrateLegacyDesignSystemOwnershipInput,
): Promise<DesignSystemOwnershipState> {
  const existing = await readDesignSystemOwnership(input.runtimeDataDir, input.designSystemId);
  if (existing) return existing;

  const unknown = async (reason: DesignSystemOwnershipUnknownReason) => {
    const state = buildUnknownState(input, reason);
    await writeOwnershipState(input.runtimeDataDir, state);
    return state;
  };

  if (!path.isAbsolute(input.installedDir) || path.resolve(input.installedDir) === path.parse(input.installedDir).root) {
    return unknown('unsafe-path');
  }

  let installedStats;
  try {
    installedStats = await lstat(input.installedDir);
  } catch {
    return unknown(input.expectedSource?.ownership === 'external-local' ? 'moved-source' : 'missing-evidence');
  }

  const runtimeRoot = await canonicalPath(input.runtimeDataDir);
  const candidates: Array<{
    ownership: Exclude<DesignSystemOwnership, 'ownership-unknown'>;
    canonicalLocator?: string;
    draftProjectId?: string;
  }> = [];

  if (installedStats.isSymbolicLink()) {
    let target: string;
    try {
      target = await realpath(input.installedDir);
    } catch {
      return unknown('moved-source');
    }
    if (!isWithin(runtimeRoot, target)) {
      if (input.expectedSource) {
        if (input.expectedSource.ownership !== 'external-local') return unknown('ambiguous-evidence');
        const expected = await canonicalPath(input.expectedSource.canonicalLocator);
        if (target !== expected) return unknown('moved-source');
      }
      candidates.push({ ownership: 'external-local', canonicalLocator: target });
    }
  } else if (installedStats.isDirectory()) {
    const remote = await readCanonicalGitOrigin(input.installedDir);
    if (remote) {
      if (input.expectedSource) {
        if (input.expectedSource.ownership !== 'external-github') return unknown('ambiguous-evidence');
        if (remote !== canonicalizeDesignSystemGitLocator(input.expectedSource.canonicalLocator)) {
          return unknown('changed-remote');
        }
      }
      candidates.push({ ownership: 'external-github', canonicalLocator: remote });
    }
  } else {
    return unknown('unsafe-path');
  }

  if (iterableHas(input.brandDesignSystemIds, input.designSystemId)) {
    candidates.push({ ownership: 'brand-owned' });
  }

  const installedCanonical = await canonicalPath(input.installedDir);
  const creation = input.creationEvidence;
  if (
    !installedStats.isSymbolicLink()
    && isWithin(runtimeRoot, installedCanonical)
    && creation?.createdByOpenDesign === true
    && creation.designSystemId === input.designSystemId
    && creation.projectDesignSystemId === input.designSystemId
    && Boolean(creation.projectId)
  ) {
    candidates.push({ ownership: 'daemon-created', draftProjectId: creation.projectId });
  }

  for (const builtInRoot of input.builtInRoots ?? []) {
    const canonicalRoot = await canonicalPath(builtInRoot);
    if (isWithin(canonicalRoot, installedCanonical)) {
      candidates.push({ ownership: 'built-in', canonicalLocator: installedCanonical });
      break;
    }
  }

  const distinct = uniqueCandidates(candidates);
  if (distinct.length > 1) return unknown('ambiguous-evidence');
  const candidate = distinct[0];
  if (!candidate) return unknown('missing-evidence');

  const state = buildState({
    runtimeDataDir: input.runtimeDataDir,
    designSystemId: input.designSystemId,
    ownership: candidate.ownership,
    ...(candidate.canonicalLocator ? { canonicalLocator: candidate.canonicalLocator } : {}),
    ...(candidate.draftProjectId ? { draftProjectId: candidate.draftProjectId } : {}),
    ...(input.now ? { now: input.now } : {}),
    migrationStatus: 'migrated',
  });
  await writeOwnershipState(input.runtimeDataDir, state);
  return state;
}

export async function classifyDesignSystemOwnership(
  input: ClassifyDesignSystemOwnershipInput,
): Promise<DesignSystemOwnershipState> {
  const existing = await readDesignSystemOwnership(input.runtimeDataDir, input.designSystemId);
  if (!existing || existing.ownership !== 'ownership-unknown') {
    throw new Error(`manual classification requires ownership-unknown state for ${input.designSystemId}`);
  }
  if (!input.verifiedBackup?.verified || !input.verifiedBackup.id.trim()) {
    throw new Error('manual ownership classification requires a verified backup');
  }

  let canonicalLocator = input.canonicalLocator?.trim();
  if (input.ownership === 'external-local') {
    if (!canonicalLocator || !path.isAbsolute(canonicalLocator)) {
      throw new Error('external-local classification requires an absolute canonical locator');
    }
    canonicalLocator = await realpath(canonicalLocator);
  } else if (input.ownership === 'external-github') {
    if (!canonicalLocator) throw new Error('external-github classification requires a canonical locator');
    canonicalLocator = canonicalizeDesignSystemGitLocator(canonicalLocator);
  }

  const state = buildState({
    runtimeDataDir: input.runtimeDataDir,
    designSystemId: input.designSystemId,
    ownership: input.ownership,
    ...(canonicalLocator ? { canonicalLocator } : {}),
    ...(input.draftProjectId ? { draftProjectId: input.draftProjectId } : {}),
    ...(input.now ? { now: input.now } : {}),
    migrationStatus: 'manually-classified',
    backupId: input.verifiedBackup.id,
  });
  await writeOwnershipState(input.runtimeDataDir, state);
  return state;
}

export async function getDesignSystemOwnershipStatus(
  runtimeDataDir: string,
  designSystemId: string,
): Promise<DesignSystemOwnershipStatus | null> {
  const state = await readDesignSystemOwnership(runtimeDataDir, designSystemId);
  if (!state) return null;
  return {
    designSystemId,
    ownership: state.ownership,
    migrationStatus: state.ownershipMigration.status,
    readOnly: state.ownership === 'ownership-unknown',
    ...(state.source?.kind ? { sourceKind: state.source.kind } : {}),
    ...(state.source?.locatorFingerprint
      ? { locatorFingerprint: state.source.locatorFingerprint }
      : {}),
    ...(state.ownershipMigration.reason ? { reason: state.ownershipMigration.reason } : {}),
    ...(state.ownershipMigration.backupId ? { backupId: state.ownershipMigration.backupId } : {}),
  };
}

type BuildStateInput = {
  runtimeDataDir: string;
  designSystemId: string;
  ownership: Exclude<DesignSystemOwnership, 'ownership-unknown'>;
  canonicalLocator?: string;
  locatorFingerprint?: string;
  draftProjectId?: string;
  now?: Date;
  migrationStatus: Exclude<DesignSystemOwnershipMigrationStatus, 'ownership-unknown'>;
  backupId?: string;
};

function buildState(input: BuildStateInput): DesignSystemOwnershipState {
  assertRuntimeDataDir(input.runtimeDataDir);
  assertDesignSystemId(input.designSystemId);
  const canonicalLocator = input.canonicalLocator?.trim();
  const locatorFingerprint = canonicalLocator
    ? fingerprintDesignSystemLocator(input.ownership, canonicalLocator)
    : input.locatorFingerprint?.trim();
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    designSystemId: input.designSystemId,
    ownership: input.ownership,
    source: {
      kind: input.ownership,
      ...(canonicalLocator ? { canonicalLocator } : {}),
      ...(locatorFingerprint ? { locatorFingerprint } : {}),
    },
    ...(input.draftProjectId ? { draftProjectId: input.draftProjectId } : {}),
    ownershipMigration: {
      status: input.migrationStatus,
      classifiedAt: (input.now ?? new Date()).toISOString(),
      ...(input.backupId ? { backupId: input.backupId } : {}),
    },
  };
}

function buildUnknownState(
  input: MigrateLegacyDesignSystemOwnershipInput,
  reason: DesignSystemOwnershipUnknownReason,
): DesignSystemOwnershipState {
  assertRuntimeDataDir(input.runtimeDataDir);
  assertDesignSystemId(input.designSystemId);
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    designSystemId: input.designSystemId,
    ownership: 'ownership-unknown',
    ownershipMigration: {
      status: 'ownership-unknown',
      classifiedAt: (input.now ?? new Date()).toISOString(),
      reason,
    },
  };
}

async function writeOwnershipState(
  runtimeDataDir: string,
  state: DesignSystemOwnershipState,
): Promise<void> {
  await writeJsonDurable(
    path.join(designSystemStateDir(runtimeDataDir, state.designSystemId), 'state.json'),
    state,
  );
}

function parseOwnershipState(raw: string, expectedDesignSystemId: string): DesignSystemOwnershipState {
  const parsed = JSON.parse(raw) as Partial<DesignSystemOwnershipState>;
  if (
    parsed.schemaVersion !== STATE_SCHEMA_VERSION
    || parsed.designSystemId !== expectedDesignSystemId
    || !isOwnership(parsed.ownership)
    || !parsed.ownershipMigration
  ) {
    throw new Error(`invalid design-system ownership state for ${expectedDesignSystemId}`);
  }
  return parsed as DesignSystemOwnershipState;
}

function sameRegistration(left: DesignSystemOwnershipState, right: DesignSystemOwnershipState): boolean {
  return left.designSystemId === right.designSystemId
    && left.ownership === right.ownership
    && left.source?.canonicalLocator === right.source?.canonicalLocator
    && left.source?.locatorFingerprint === right.source?.locatorFingerprint
    && left.draftProjectId === right.draftProjectId;
}

function uniqueCandidates<T extends { ownership: DesignSystemOwnership }>(candidates: T[]): T[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.ownership}\0${'canonicalLocator' in candidate ? candidate.canonicalLocator ?? '' : ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function readCanonicalGitOrigin(dir: string): Promise<string | null> {
  try {
    const inside = await execFileAsync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
      timeout: 10_000,
      encoding: 'utf8',
    });
    if (String(inside.stdout).trim() !== 'true') return null;
    const origin = await execFileAsync('git', ['-C', dir, 'config', '--get', 'remote.origin.url'], {
      timeout: 10_000,
      encoding: 'utf8',
    });
    const value = String(origin.stdout).trim();
    return value ? canonicalizeDesignSystemGitLocator(value) : null;
  } catch {
    return null;
  }
}

export function canonicalizeDesignSystemGitLocator(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const scp = /^git@([^:]+):(.+)$/.exec(trimmed);
  if (scp) return `https://${scp[1]!.toLowerCase()}/${scp[2]!.replace(/^\/+/, '')}`;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'ssh:') {
      const protocol = url.protocol === 'ssh:' ? 'https:' : url.protocol;
      const pathname = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
      return `${protocol}//${url.hostname.toLowerCase()}${pathname}`;
    }
  } catch {
    // Non-URL remotes are still stable locators; keep their normalized bytes.
  }
  return trimmed;
}

async function canonicalPath(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch {
    return path.resolve(value);
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function iterableHas(values: Iterable<string> | undefined, needle: string): boolean {
  if (!values) return false;
  for (const value of values) {
    if (value === needle) return true;
  }
  return false;
}

function assertRuntimeDataDir(runtimeDataDir: string): void {
  if (!path.isAbsolute(runtimeDataDir)) throw new Error('runtimeDataDir must be absolute');
}

function assertDesignSystemId(designSystemId: string): void {
  if (
    !designSystemId.trim()
    || designSystemId === '.'
    || designSystemId === '..'
    || designSystemId.includes('\0')
  ) {
    throw new Error('designSystemId must be a non-empty identifier');
  }
}

function isOwnership(value: unknown): value is DesignSystemOwnership {
  return value === 'external-local'
    || value === 'external-github'
    || value === 'daemon-created'
    || value === 'brand-owned'
    || value === 'built-in'
    || value === 'ownership-unknown';
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}

const BACKUP_SCHEMA_VERSION = 1 as const;
const TRANSACTION_SCHEMA_VERSION = 1 as const;
const DEFAULT_BACKUP_RETENTION = 10;
const SAFE_STATE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const mutationLocks = new Set<string>();
const mutationLockContext = new AsyncLocalStorage<ReadonlySet<string>>();

type JsonRecord = Record<string, unknown>;
type RestorePhase = 'prepared' | 'filesystem-swapped' | 'database-committed' | 'complete';
type RestorePathKind = 'workspace' | 'state' | 'baseline' | 'pointer' | 'published';

interface BackupManifestEntry {
  path: string;
  sha256: string;
  size: number;
  mode: number;
}

export interface DesignSystemBackupManifest {
  schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  backupId: string;
  designSystemId: string;
  createdAt: string;
  workspaceDirName: string;
  publishedRevisionId?: string;
  entries: BackupManifestEntry[];
}

export interface CreateDesignSystemBackupInput {
  runtimeDataDir: string;
  designSystemId: string;
  workspaceDir: string;
  project: JsonRecord;
  registry: JsonRecord;
  backupId?: string;
  now?: Date;
  retention?: number;
  testHooks?: {
    beforeVerify?: (context: { stagingDir: string }) => Promise<void> | void;
    afterPromote?: (context: { backupDir: string }) => Promise<void> | void;
  };
}

export interface VerifyDesignSystemBackupInput {
  runtimeDataDir: string;
  designSystemId: string;
  backupId: string;
}

export interface DesignSystemBackupRecord {
  id: string;
  dir: string;
  createdAt: string;
  verified: true;
  manifest: DesignSystemBackupManifest;
}

export interface DesignSystemMetadataPair {
  project: JsonRecord;
  registry: JsonRecord;
}

interface RestorePaths {
  workspaceLive: string;
  workspaceNext: string;
  workspacePrevious: string;
  stateLive: string;
  stateNext: string;
  statePrevious: string;
  baselineLive: string;
  baselineNext: string;
  baselinePrevious: string;
  pointerLive: string;
  pointerNext: string;
  pointerPrevious: string;
  publishedLive: string;
  publishedNext: string;
  publishedPrevious: string;
}

interface RestorePresence {
  workspace: boolean;
  state: boolean;
  baseline: boolean;
  pointer: boolean;
  published: boolean;
  backupState: boolean;
  backupBaseline: boolean;
  backupPointer: boolean;
  backupPublished: boolean;
}

interface DesignSystemTransactionMarker {
  schemaVersion: typeof TRANSACTION_SCHEMA_VERSION;
  transactionId: string;
  designSystemId: string;
  backupId: string;
  phase: RestorePhase;
  createdAt: string;
  paths: RestorePaths;
  presence: RestorePresence;
  previousMetadata?: DesignSystemMetadataPair;
}

export interface RestoreDesignSystemBackupInput extends VerifyDesignSystemBackupInput {
  workspaceDir: string;
  commitMetadata: (metadata: DesignSystemMetadataPair) => Promise<void> | void;
  readMetadata: () => Promise<DesignSystemMetadataPair> | DesignSystemMetadataPair;
  testHooks?: {
    afterPhase?: (phase: RestorePhase) => Promise<void> | void;
    beforeSwapPath?: (kind: RestorePathKind) => Promise<void> | void;
  };
}

export interface RestoreDesignSystemBackupResult {
  backupId: string;
  restored: true;
  verified: true;
}

export interface RecoverDesignSystemTransactionsInput {
  runtimeDataDir: string;
  designSystemId: string;
  workspaceDir: string;
  commitMetadata: (metadata: DesignSystemMetadataPair) => Promise<void> | void;
  readMetadata?: () => Promise<DesignSystemMetadataPair> | DesignSystemMetadataPair;
}

export interface DesignSystemRecoveryResult {
  transactionId: string;
  backupId: string;
  action: 'rollback' | 'complete';
}

export class DesignSystemMutationBusyError extends Error {
  readonly code = 'DESIGN_SYSTEM_BUSY';
  readonly status = 409;

  constructor(readonly designSystemId: string) {
    super(`design system ${designSystemId} is busy`);
    this.name = 'DesignSystemMutationBusyError';
  }
}

export async function withDesignSystemMutationLock<T>(
  runtimeDataDir: string,
  designSystemId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(designSystemStateDir(runtimeDataDir, designSystemId));
  const heldByCaller = mutationLockContext.getStore();
  if (heldByCaller?.has(key)) return operation();
  const release = acquireDesignSystemMutationLock(runtimeDataDir, designSystemId);
  const nextContext = new Set(heldByCaller ?? []);
  nextContext.add(key);
  return mutationLockContext.run(nextContext, async () => {
    try {
      return await operation();
    } finally {
      release();
    }
  });
}

export function acquireDesignSystemMutationLock(
  runtimeDataDir: string,
  designSystemId: string,
): () => void {
  const key = path.resolve(designSystemStateDir(runtimeDataDir, designSystemId));
  if (mutationLocks.has(key)) throw new DesignSystemMutationBusyError(designSystemId);
  mutationLocks.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    mutationLocks.delete(key);
  };
}

export async function createDesignSystemBackup(
  input: CreateDesignSystemBackupInput,
): Promise<DesignSystemBackupRecord> {
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    assertWorkspaceDir(input.workspaceDir, input.runtimeDataDir);
    const backupId = input.backupId ?? defaultBackupId(input.now ?? new Date());
    assertSafeStateName(backupId, 'backup id');
    const stateDir = designSystemStateDir(input.runtimeDataDir, input.designSystemId);
    const backupsDir = path.join(stateDir, 'backups');
    const finalDir = path.join(backupsDir, backupId);
    const stagingDir = path.join(backupsDir, `.${backupId}.staging-${randomUUID()}`);
    let promoted = false;
    await mkdir(backupsDir, { recursive: true });
    if (await pathExists(finalDir)) throw new Error(`design-system backup already exists: ${backupId}`);

    try {
      await mkdir(stagingDir, { recursive: false });
      await copyRegularTree(input.workspaceDir, path.join(stagingDir, 'files'));
      await writeJsonDurable(path.join(stagingDir, 'project.json'), input.project);
      await writeJsonDurable(path.join(stagingDir, 'registry.json'), input.registry);

      const statePath = path.join(stateDir, 'state.json');
      if (await pathExists(statePath)) {
        await copyRegularFile(statePath, path.join(stagingDir, 'state.json'));
      }
      const workspaceBaselinePath = path.join(stateDir, 'workspace-baseline.json');
      if (await pathExists(workspaceBaselinePath)) {
        await copyRegularFile(
          workspaceBaselinePath,
          path.join(stagingDir, 'workspace-baseline.json'),
        );
      }
      const pointerPath = path.join(stateDir, 'current-published.json');
      let publishedRevisionId: string | undefined;
      if (await pathExists(pointerPath)) {
        const pointer = parseJsonObject(await readFile(pointerPath, 'utf8'), 'current published pointer');
        publishedRevisionId = safeRevisionId(pointer.revisionId);
        await copyRegularFile(pointerPath, path.join(stagingDir, 'current-published.json'));
        await copyRegularTree(
          path.join(stateDir, 'published', publishedRevisionId),
          path.join(stagingDir, 'published', publishedRevisionId),
        );
      }

      const manifest: DesignSystemBackupManifest = {
        schemaVersion: BACKUP_SCHEMA_VERSION,
        backupId,
        designSystemId: input.designSystemId,
        createdAt: (input.now ?? new Date()).toISOString(),
        workspaceDirName: path.basename(input.workspaceDir),
        ...(publishedRevisionId ? { publishedRevisionId } : {}),
        entries: await collectManifestEntries(stagingDir, new Set(['manifest.json'])),
      };
      await writeJsonDurable(path.join(stagingDir, 'manifest.json'), manifest);
      await input.testHooks?.beforeVerify?.({ stagingDir });
      await verifyBackupDirectory(stagingDir, input.designSystemId, backupId);
      await rename(stagingDir, finalDir);
      promoted = true;
      await syncDirectory(backupsDir);
      await input.testHooks?.afterPromote?.({ backupDir: finalDir });
      const verified = await verifyBackupDirectory(finalDir, input.designSystemId, backupId);
      await pruneDesignSystemBackups(
        input.runtimeDataDir,
        input.designSystemId,
        input.retention ?? DEFAULT_BACKUP_RETENTION,
      );
      return verified;
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (promoted) {
        await rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
        await syncDirectory(backupsDir);
      }
      throw error;
    }
  });
}

export async function verifyDesignSystemBackup(
  input: VerifyDesignSystemBackupInput,
): Promise<DesignSystemBackupRecord> {
  assertSafeStateName(input.backupId, 'backup id');
  const dir = path.join(
    designSystemStateDir(input.runtimeDataDir, input.designSystemId),
    'backups',
    input.backupId,
  );
  return verifyBackupDirectory(dir, input.designSystemId, input.backupId);
}

export async function listDesignSystemBackups(
  runtimeDataDir: string,
  designSystemId: string,
): Promise<DesignSystemBackupRecord[]> {
  const backupsDir = path.join(designSystemStateDir(runtimeDataDir, designSystemId), 'backups');
  let entries;
  try {
    entries = await readdir(backupsDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return [];
    throw error;
  }
  const records: DesignSystemBackupRecord[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    records.push(await verifyDesignSystemBackup({
      runtimeDataDir,
      designSystemId,
      backupId: entry.name,
    }));
  }
  return records.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function restoreDesignSystemBackup(
  input: RestoreDesignSystemBackupInput,
): Promise<RestoreDesignSystemBackupResult> {
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    assertWorkspaceDir(input.workspaceDir, input.runtimeDataDir);
    const backup = await verifyDesignSystemBackup(input);
    const transactionId = `restore-${Date.now()}-${randomUUID()}`;
    const stateDir = designSystemStateDir(input.runtimeDataDir, input.designSystemId);
    const transactionsDir = path.join(stateDir, '.transactions');
    await mkdir(transactionsDir, { recursive: true });
    const markerPath = path.join(transactionsDir, `${transactionId}.json`);
    const paths = restorePaths(stateDir, input.workspaceDir, transactionId);
    const backupDir = backup.dir;
    const previousMetadata = input.readMetadata ? await input.readMetadata() : undefined;
    const marker: DesignSystemTransactionMarker = {
      schemaVersion: TRANSACTION_SCHEMA_VERSION,
      transactionId,
      designSystemId: input.designSystemId,
      backupId: input.backupId,
      phase: 'prepared',
      createdAt: new Date().toISOString(),
      paths,
      presence: {
        workspace: await pathExists(paths.workspaceLive),
        state: await pathExists(paths.stateLive),
        baseline: await pathExists(paths.baselineLive),
        pointer: await pathExists(paths.pointerLive),
        published: await pathExists(paths.publishedLive),
        backupState: await pathExists(path.join(backupDir, 'state.json')),
        backupBaseline: await pathExists(path.join(backupDir, 'workspace-baseline.json')),
        backupPointer: await pathExists(path.join(backupDir, 'current-published.json')),
        backupPublished: await pathExists(path.join(backupDir, 'published')),
      },
      ...(previousMetadata ? { previousMetadata } : {}),
    };

    await prepareRestoreFiles(marker, backupDir);
    await writeTransactionMarker(markerPath, marker);
    await runPhaseHook(input, 'prepared');

    try {
      await swapRestoreFiles(marker, input.testHooks);
      marker.phase = 'filesystem-swapped';
      await writeTransactionMarker(markerPath, marker);
      await runPhaseHook(input, 'filesystem-swapped');

      const metadata = await readBackupMetadata(backupDir);
      await input.commitMetadata(metadata);
      marker.phase = 'database-committed';
      await writeTransactionMarker(markerPath, marker);
      await runPhaseHook(input, 'database-committed');

      await verifyRestoredState(marker, backup, input.readMetadata);
      marker.phase = 'complete';
      await writeTransactionMarker(markerPath, marker);
      await runPhaseHook(input, 'complete');
      await finalizeRestoreTransaction(marker, markerPath);
      return { backupId: input.backupId, restored: true, verified: true };
    } catch (error) {
      if (isSimulatedInterruption(error)) throw error;
      if (marker.phase !== 'complete') {
        await rollbackRestoreFiles(marker);
        if (marker.phase === 'database-committed' && marker.previousMetadata) {
          await input.commitMetadata(marker.previousMetadata);
        }
        await cleanupRestoreTransaction(marker, markerPath);
      }
      throw error;
    }
  });
}

export async function recoverDesignSystemTransactions(
  input: RecoverDesignSystemTransactionsInput,
): Promise<DesignSystemRecoveryResult[]> {
  return withDesignSystemMutationLock(input.runtimeDataDir, input.designSystemId, async () => {
    assertWorkspaceDir(input.workspaceDir, input.runtimeDataDir);
    const stateDir = designSystemStateDir(input.runtimeDataDir, input.designSystemId);
    const transactionsDir = path.join(stateDir, '.transactions');
    const entries = await readdir(transactionsDir, { withFileTypes: true }).catch((error) => {
      if (isNodeError(error, 'ENOENT')) return [];
      throw error;
    });
    const results: DesignSystemRecoveryResult[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const markerPath = path.join(transactionsDir, entry.name);
      let marker: DesignSystemTransactionMarker;
      try {
        marker = parseTransactionMarker(await readFile(markerPath, 'utf8'));
      } catch (error) {
        if (entry.name.startsWith('restore-')) {
          throw new Error(`design-system startup recovery blocked by malformed marker ${entry.name}: ${String(error)}`);
        }
        continue;
      }
      assertRecoveryMarkerMatches(marker, markerPath, input);
      if (marker.phase === 'prepared' || marker.phase === 'filesystem-swapped') {
        await rollbackRestoreFiles(marker);
        if (marker.previousMetadata && marker.phase === 'filesystem-swapped') {
          await input.commitMetadata(marker.previousMetadata);
        }
        await cleanupRestoreTransaction(marker, markerPath);
        results.push({ transactionId: marker.transactionId, backupId: marker.backupId, action: 'rollback' });
        continue;
      }

      const backup = await verifyDesignSystemBackup({
        runtimeDataDir: input.runtimeDataDir,
        designSystemId: input.designSystemId,
        backupId: marker.backupId,
      });
      try {
        await verifyRestoredState(marker, backup, input.readMetadata);
      } catch {
        const metadata = await readBackupMetadata(backup.dir);
        await input.commitMetadata(metadata);
        await verifyRestoredState(marker, backup, input.readMetadata);
      }
      await finalizeRestoreTransaction(marker, markerPath);
      results.push({ transactionId: marker.transactionId, backupId: marker.backupId, action: 'complete' });
    }
    await removeEmptyDirectory(transactionsDir);
    return results;
  });
}

async function verifyBackupDirectory(
  dir: string,
  expectedDesignSystemId: string,
  expectedBackupId: string,
): Promise<DesignSystemBackupRecord> {
  let manifest: DesignSystemBackupManifest;
  try {
    manifest = parseBackupManifest(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  } catch (error) {
    throw new Error(`backup verification failed: ${String(error)}`);
  }
  if (manifest.designSystemId !== expectedDesignSystemId || manifest.backupId !== expectedBackupId) {
    throw new Error('backup verification failed: identity mismatch');
  }
  const actual = await collectManifestEntries(dir, new Set(['manifest.json']));
  if (JSON.stringify(actual) !== JSON.stringify(manifest.entries)) {
    throw new Error('backup verification failed: byte manifest mismatch');
  }
  return {
    id: expectedBackupId,
    dir,
    createdAt: manifest.createdAt,
    verified: true,
    manifest,
  };
}

async function prepareRestoreFiles(marker: DesignSystemTransactionMarker, backupDir: string): Promise<void> {
  await cleanupRestorePaths(marker.paths);
  await copyRegularTree(path.join(backupDir, 'files'), marker.paths.workspaceNext);
  if (marker.presence.backupState) {
    await copyRegularFile(path.join(backupDir, 'state.json'), marker.paths.stateNext);
  }
  if (marker.presence.backupBaseline) {
    await copyRegularFile(
      path.join(backupDir, 'workspace-baseline.json'),
      marker.paths.baselineNext,
    );
  }
  if (marker.presence.backupPointer) {
    await copyRegularFile(path.join(backupDir, 'current-published.json'), marker.paths.pointerNext);
  }
  if (marker.presence.backupPublished) {
    await copyRegularTree(path.join(backupDir, 'published'), marker.paths.publishedNext);
  }
}

async function swapRestoreFiles(
  marker: DesignSystemTransactionMarker,
  testHooks?: RestoreDesignSystemBackupInput['testHooks'],
): Promise<void> {
  await testHooks?.beforeSwapPath?.('workspace');
  await swapPath(marker.paths.workspaceLive, marker.paths.workspaceNext, marker.paths.workspacePrevious, marker.presence.workspace, true);
  await testHooks?.beforeSwapPath?.('state');
  await swapPath(marker.paths.stateLive, marker.paths.stateNext, marker.paths.statePrevious, marker.presence.state, marker.presence.backupState);
  await testHooks?.beforeSwapPath?.('baseline');
  await swapPath(marker.paths.baselineLive, marker.paths.baselineNext, marker.paths.baselinePrevious, marker.presence.baseline, marker.presence.backupBaseline);
  await testHooks?.beforeSwapPath?.('pointer');
  await swapPath(marker.paths.pointerLive, marker.paths.pointerNext, marker.paths.pointerPrevious, marker.presence.pointer, marker.presence.backupPointer);
  await testHooks?.beforeSwapPath?.('published');
  await swapPath(marker.paths.publishedLive, marker.paths.publishedNext, marker.paths.publishedPrevious, marker.presence.published, marker.presence.backupPublished);
}

async function swapPath(
  live: string,
  next: string,
  previous: string,
  hadLive: boolean,
  hasReplacement: boolean,
): Promise<void> {
  await rm(previous, { recursive: true, force: true });
  if (hadLive && await pathExists(live)) await rename(live, previous);
  if (hasReplacement) await rename(next, live);
  await syncDirectory(path.dirname(live));
}

async function rollbackRestoreFiles(marker: DesignSystemTransactionMarker): Promise<void> {
  const values: Array<[string, string, string, boolean]> = [
    [marker.paths.workspaceLive, marker.paths.workspaceNext, marker.paths.workspacePrevious, marker.presence.workspace],
    [marker.paths.stateLive, marker.paths.stateNext, marker.paths.statePrevious, marker.presence.state],
    [marker.paths.baselineLive, marker.paths.baselineNext, marker.paths.baselinePrevious, marker.presence.baseline],
    [marker.paths.pointerLive, marker.paths.pointerNext, marker.paths.pointerPrevious, marker.presence.pointer],
    [marker.paths.publishedLive, marker.paths.publishedNext, marker.paths.publishedPrevious, marker.presence.published],
  ];
  for (const [live, next, previous, hadLive] of values) {
    if (await pathExists(previous)) {
      await rm(live, { recursive: true, force: true });
      await rename(previous, live);
    } else if (!hadLive && !(await pathExists(next))) {
      await rm(live, { recursive: true, force: true });
    }
    await rm(next, { recursive: true, force: true });
    await syncDirectory(path.dirname(live));
  }
}

async function verifyRestoredState(
  marker: DesignSystemTransactionMarker,
  backup: DesignSystemBackupRecord,
  readMetadata?: () => Promise<DesignSystemMetadataPair> | DesignSystemMetadataPair,
): Promise<void> {
  const workspaceExpected = backup.manifest.entries
    .filter((entry) => entry.path.startsWith('files/'))
    .map((entry) => ({ ...entry, path: entry.path.slice('files/'.length) }));
  const workspaceActual = await collectManifestEntries(marker.paths.workspaceLive);
  if (JSON.stringify(workspaceActual) !== JSON.stringify(workspaceExpected)) {
    throw new Error('restore verification failed: workspace mismatch');
  }
  await verifyRestoredFile(marker.paths.stateLive, backup, 'state.json', marker.presence.backupState);
  await verifyRestoredFile(
    marker.paths.baselineLive,
    backup,
    'workspace-baseline.json',
    marker.presence.backupBaseline,
  );
  await verifyRestoredFile(marker.paths.pointerLive, backup, 'current-published.json', marker.presence.backupPointer);
  if (marker.presence.backupPublished) {
    const expected = backup.manifest.entries
      .filter((entry) => entry.path.startsWith('published/'))
      .map((entry) => ({ ...entry, path: entry.path.slice('published/'.length) }));
    const actual = await collectManifestEntries(marker.paths.publishedLive);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error('restore verification failed: published snapshot mismatch');
    }
  } else if (await pathExists(marker.paths.publishedLive)) {
    throw new Error('restore verification failed: unexpected published snapshot');
  }
  if (readMetadata) {
    const expected = await readBackupMetadata(backup.dir);
    const actual = await readMetadata();
    if (stableJson(actual) !== stableJson(expected)) {
      throw new Error('restore verification failed: metadata mismatch');
    }
  }
}

async function verifyRestoredFile(
  livePath: string,
  backup: DesignSystemBackupRecord,
  relativePath: string,
  expected: boolean,
): Promise<void> {
  const entry = backup.manifest.entries.find((candidate) => candidate.path === relativePath);
  if (!expected || !entry) {
    if (await pathExists(livePath)) throw new Error(`restore verification failed: unexpected ${relativePath}`);
    return;
  }
  const actual = await manifestEntryForFile(livePath, relativePath);
  if (JSON.stringify(actual) !== JSON.stringify(entry)) {
    throw new Error(`restore verification failed: ${relativePath} mismatch`);
  }
}

async function finalizeRestoreTransaction(
  marker: DesignSystemTransactionMarker,
  markerPath: string,
): Promise<void> {
  await rm(marker.paths.workspacePrevious, { recursive: true, force: true });
  await rm(marker.paths.statePrevious, { recursive: true, force: true });
  await rm(marker.paths.baselinePrevious, { recursive: true, force: true });
  await rm(marker.paths.pointerPrevious, { recursive: true, force: true });
  await rm(marker.paths.publishedPrevious, { recursive: true, force: true });
  await cleanupRestoreTransaction(marker, markerPath);
}

async function cleanupRestoreTransaction(
  marker: DesignSystemTransactionMarker,
  markerPath: string,
): Promise<void> {
  await cleanupRestorePaths(marker.paths);
  await rm(markerPath, { force: true });
  await syncDirectory(path.dirname(markerPath));
}

async function cleanupRestorePaths(paths: RestorePaths): Promise<void> {
  await Promise.all([
    paths.workspaceNext,
    paths.stateNext,
    paths.baselineNext,
    paths.pointerNext,
    paths.publishedNext,
  ].map((target) => rm(target, { recursive: true, force: true })));
}

function restorePaths(stateDir: string, workspaceDir: string, transactionId: string): RestorePaths {
  return {
    workspaceLive: workspaceDir,
    workspaceNext: `${workspaceDir}.${transactionId}.next`,
    workspacePrevious: `${workspaceDir}.${transactionId}.previous`,
    stateLive: path.join(stateDir, 'state.json'),
    stateNext: path.join(stateDir, `.state.${transactionId}.next`),
    statePrevious: path.join(stateDir, `.state.${transactionId}.previous`),
    baselineLive: path.join(stateDir, 'workspace-baseline.json'),
    baselineNext: path.join(stateDir, `.workspace-baseline.${transactionId}.next`),
    baselinePrevious: path.join(stateDir, `.workspace-baseline.${transactionId}.previous`),
    pointerLive: path.join(stateDir, 'current-published.json'),
    pointerNext: path.join(stateDir, `.current-published.${transactionId}.next`),
    pointerPrevious: path.join(stateDir, `.current-published.${transactionId}.previous`),
    publishedLive: path.join(stateDir, 'published'),
    publishedNext: path.join(stateDir, `.published.${transactionId}.next`),
    publishedPrevious: path.join(stateDir, `.published.${transactionId}.previous`),
  };
}

async function readBackupMetadata(backupDir: string): Promise<DesignSystemMetadataPair> {
  return {
    project: parseJsonObject(await readFile(path.join(backupDir, 'project.json'), 'utf8'), 'project backup'),
    registry: parseJsonObject(await readFile(path.join(backupDir, 'registry.json'), 'utf8'), 'registry backup'),
  };
}

async function writeTransactionMarker(
  markerPath: string,
  marker: DesignSystemTransactionMarker,
): Promise<void> {
  await writeJsonDurable(markerPath, marker);
}

function parseTransactionMarker(raw: string): DesignSystemTransactionMarker {
  const parsed = parseJsonObject(raw, 'transaction marker') as Partial<DesignSystemTransactionMarker>;
  if (
    parsed.schemaVersion !== TRANSACTION_SCHEMA_VERSION
    || typeof parsed.transactionId !== 'string'
    || typeof parsed.designSystemId !== 'string'
    || typeof parsed.backupId !== 'string'
    || !isRestorePhase(parsed.phase)
    || !parsed.paths
    || !parsed.presence
  ) {
    throw new Error('invalid design-system transaction marker');
  }
  return parsed as DesignSystemTransactionMarker;
}

function assertRecoveryMarkerMatches(
  marker: DesignSystemTransactionMarker,
  markerPath: string,
  input: RecoverDesignSystemTransactionsInput,
): void {
  assertSafeStateName(marker.transactionId, 'transaction id');
  assertSafeStateName(marker.backupId, 'backup id');
  if (
    marker.designSystemId !== input.designSystemId
    || path.basename(markerPath) !== `${marker.transactionId}.json`
  ) {
    throw new Error('design-system transaction marker identity mismatch');
  }
  const expected = restorePaths(
    designSystemStateDir(input.runtimeDataDir, input.designSystemId),
    input.workspaceDir,
    marker.transactionId,
  );
  for (const key of Object.keys(expected) as Array<keyof RestorePaths>) {
    const actualPath = marker.paths[key];
    if (typeof actualPath !== 'string' || path.resolve(actualPath) !== path.resolve(expected[key])) {
      throw new Error(`design-system transaction marker path mismatch: ${key}`);
    }
  }
  const presenceKeys: Array<keyof RestorePresence> = [
    'workspace',
    'state',
    'baseline',
    'pointer',
    'published',
    'backupState',
    'backupBaseline',
    'backupPointer',
    'backupPublished',
  ];
  for (const key of presenceKeys) {
    if (typeof marker.presence[key] !== 'boolean') {
      throw new Error(`design-system transaction marker presence mismatch: ${key}`);
    }
  }
  if (marker.previousMetadata) {
    if (
      !marker.previousMetadata.project
      || typeof marker.previousMetadata.project !== 'object'
      || Array.isArray(marker.previousMetadata.project)
      || !marker.previousMetadata.registry
      || typeof marker.previousMetadata.registry !== 'object'
      || Array.isArray(marker.previousMetadata.registry)
    ) {
      throw new Error('design-system transaction marker metadata mismatch');
    }
  }
}

async function pruneDesignSystemBackups(
  runtimeDataDir: string,
  designSystemId: string,
  retention: number,
): Promise<void> {
  if (!Number.isInteger(retention) || retention < 1) throw new Error('backup retention must be a positive integer');
  const stateDir = designSystemStateDir(runtimeDataDir, designSystemId);
  const backupsDir = path.join(stateDir, 'backups');
  const protectedIds = await incompleteTransactionBackupIds(path.join(stateDir, '.transactions'));
  const entries = await readdir(backupsDir, { withFileTypes: true }).catch(() => []);
  const backups: Array<{ id: string; createdAt: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      const manifest = parseBackupManifest(
        await readFile(path.join(backupsDir, entry.name, 'manifest.json'), 'utf8'),
      );
      backups.push({ id: entry.name, createdAt: manifest.createdAt });
    } catch {
      // Unverified legacy directories are neither trusted nor pruned here.
    }
  }
  backups.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
  const keep = new Set(backups.slice(0, retention).map((backup) => backup.id));
  for (const id of protectedIds) keep.add(id);
  for (const backup of backups) {
    if (!keep.has(backup.id)) {
      await rm(path.join(backupsDir, backup.id), { recursive: true, force: true });
    }
  }
}

async function incompleteTransactionBackupIds(transactionsDir: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const entries = await readdir(transactionsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const parsed = parseJsonObject(await readFile(path.join(transactionsDir, entry.name), 'utf8'), 'transaction');
      if (parsed.phase !== 'complete' && typeof parsed.backupId === 'string') ids.add(parsed.backupId);
    } catch {
      // Invalid markers are left for explicit recovery review and do not authorize pruning.
    }
  }
  return ids;
}

async function collectManifestEntries(
  root: string,
  excludedRelativePaths: Set<string> = new Set(),
): Promise<BackupManifestEntry[]> {
  const out: BackupManifestEntry[] = [];
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (excludedRelativePaths.has(relative)) continue;
      const stats = await lstat(absolute);
      if (stats.isSymbolicLink()) throw new Error(`backup verification failed: symbolic link ${relative}`);
      if (stats.isDirectory()) await visit(absolute);
      else if (stats.isFile()) out.push(await manifestEntryForFile(absolute, relative));
      else throw new Error(`backup verification failed: unsupported entry ${relative}`);
    }
  }
  await visit(root);
  return out.sort((left, right) => left.path.localeCompare(right.path));
}

async function manifestEntryForFile(filePath: string, relativePath: string): Promise<BackupManifestEntry> {
  const buffer = await readFile(filePath);
  const stats = await stat(filePath);
  return {
    path: relativePath,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    size: buffer.length,
    mode: stats.mode & 0o777,
  };
}

async function copyRegularTree(source: string, destination: string): Promise<void> {
  const sourceStats = await lstat(source);
  if (!sourceStats.isDirectory() || sourceStats.isSymbolicLink()) {
    throw new Error(`backup source is not a regular directory: ${source}`);
  }
  await mkdir(destination, { recursive: true, mode: sourceStats.mode & 0o777 });
  await chmod(destination, sourceStats.mode & 0o777);
  for (const entry of (await readdir(source, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    const stats = await lstat(sourcePath);
    if (stats.isSymbolicLink()) throw new Error(`backup source contains symbolic link: ${sourcePath}`);
    if (stats.isDirectory()) await copyRegularTree(sourcePath, destinationPath);
    else if (stats.isFile()) await copyRegularFile(sourcePath, destinationPath);
    else throw new Error(`backup source contains unsupported entry: ${sourcePath}`);
  }
  await syncDirectory(destination);
}

async function copyRegularFile(source: string, destination: string): Promise<void> {
  const stats = await lstat(source);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`backup source is not a regular file: ${source}`);
  await writeBufferDurable(destination, await readFile(source), stats.mode & 0o777);
}

async function writeJsonDurable(filePath: string, value: unknown): Promise<void> {
  await writeBufferDurable(filePath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'), 0o600);
}

async function writeBufferDurable(filePath: string, buffer: Buffer, mode: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${randomUUID()}`;
  try {
    const handle = await open(temporary, 'wx', mode);
    try {
      await handle.writeFile(buffer);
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
    // Some supported filesystems reject fsync on directories. File fsync still holds.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parseBackupManifest(raw: string): DesignSystemBackupManifest {
  const parsed = parseJsonObject(raw, 'backup manifest') as Partial<DesignSystemBackupManifest>;
  if (
    parsed.schemaVersion !== BACKUP_SCHEMA_VERSION
    || typeof parsed.backupId !== 'string'
    || typeof parsed.designSystemId !== 'string'
    || typeof parsed.createdAt !== 'string'
    || typeof parsed.workspaceDirName !== 'string'
    || !Array.isArray(parsed.entries)
  ) {
    throw new Error('invalid backup manifest');
  }
  const entries = parsed.entries as BackupManifestEntry[];
  for (const entry of entries) {
    if (
      !entry
      || typeof entry.path !== 'string'
      || !isSafeRelativePath(entry.path)
      || !/^[a-f0-9]{64}$/u.test(entry.sha256)
      || !Number.isSafeInteger(entry.size)
      || !Number.isSafeInteger(entry.mode)
    ) {
      throw new Error('invalid backup manifest entry');
    }
  }
  return parsed as DesignSystemBackupManifest;
}

function parseJsonObject(raw: string, label: string): JsonRecord {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid ${label}`);
  }
  return parsed as JsonRecord;
}

function safeRevisionId(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_STATE_NAME_RE.test(value) || value === '.' || value === '..') {
    throw new Error('invalid current published revision id');
  }
  return value;
}

function defaultBackupId(now: Date): string {
  return `backup-${now.toISOString().replace(/[^0-9TZ]/gu, '')}-${randomUUID()}`;
}

function assertSafeStateName(value: string, label: string): void {
  if (!SAFE_STATE_NAME_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`invalid ${label}`);
  }
}

function assertWorkspaceDir(workspaceDir: string, runtimeDataDir: string): void {
  if (!path.isAbsolute(workspaceDir)) throw new Error('workspaceDir must be absolute');
  const runtimeRoot = path.resolve(runtimeDataDir);
  const workspace = path.resolve(workspaceDir);
  if (!isWithin(runtimeRoot, workspace) || workspace === runtimeRoot) {
    throw new Error('workspaceDir must be inside runtimeDataDir');
  }
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\')) return false;
  const normalized = path.posix.normalize(value);
  return normalized === value && !normalized.startsWith('../') && normalized !== '..' && !path.posix.isAbsolute(normalized);
}

function isRestorePhase(value: unknown): value is RestorePhase {
  return value === 'prepared'
    || value === 'filesystem-swapped'
    || value === 'database-committed'
    || value === 'complete';
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as JsonRecord)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function isSimulatedInterruption(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'simulateInterruption' in error
    && (error as { simulateInterruption?: unknown }).simulateInterruption === true);
}

async function runPhaseHook(input: RestoreDesignSystemBackupInput, phase: RestorePhase): Promise<void> {
  await input.testHooks?.afterPhase?.(phase);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

async function removeEmptyDirectory(dir: string): Promise<void> {
  try {
    if ((await readdir(dir)).length === 0) await rm(dir, { recursive: false });
  } catch (error) {
    if (!isNodeError(error, 'ENOENT') && !isNodeError(error, 'ENOTEMPTY')) throw error;
  }
}
