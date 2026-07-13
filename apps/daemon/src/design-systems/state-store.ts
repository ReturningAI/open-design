import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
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
  const stateDir = designSystemStateDir(runtimeDataDir, state.designSystemId);
  await mkdir(stateDir, { recursive: true });
  const destination = path.join(stateDir, 'state.json');
  const temporary = path.join(stateDir, `.state-${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, destination);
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
