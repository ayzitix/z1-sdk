/**
 * `@z1/checkpoints` — the workspace's undo history.
 *
 * A checkpoint is taken before one mutating tool call and committed after it;
 * `z1 rewind n` restores the workspace to the state it had immediately before
 * checkpoint `n`, byte-identically, all or nothing. The console and the `z1`
 * verb are the only callers: a model cannot rewind, on purpose (§D.1).
 *
 * The package is built for the packaged `z1.exe`: it imports only `node:` core
 * modules, takes every path from an absolute workspace or `os.homedir()`, never
 * starts a child, and never creates a symbolic link — a Node SEA cannot run
 * `-e`, and a Windows install without Developer Mode cannot make links anyway
 * (§E). `tests/packaged.spec.ts` asserts those constraints against this
 * directory rather than promising them.
 *
 * @module @z1/checkpoints
 */

export const PACKAGE = '@z1/checkpoints'

export {
	CAPTURE_BUDGET_MS,
	CHECKPOINT_SCHEMA_VERSION,
	CheckpointError,
	KEEP_AT_LEAST,
	KEY_FILE_NAME,
	KEY_PATH_ENV,
	LOCAL_SESSION,
	LOCK_RETRY_MS,
	LOCK_STALE_MS,
	LOCK_WAIT_MS,
	MAX_CALL_BYTES,
	MAX_CAPTURE_BYTES,
	MAX_CHECKPOINTS_PER_SESSION,
	MAX_CHECKPOINTS_TOTAL,
	MAX_FILES_PER_CALL,
	MAX_INDEX_ENTRY_BYTES,
	STALE_TMP_MS,
	STORE_MAX_BYTES,
} from './types.js'
export type {
	CaptureInput,
	CaptureReceipt,
	CapturedNote,
	CapturedPath,
	CheckpointEntry,
	CheckpointErrorCode,
	CheckpointIndex,
	CheckpointManifest,
	CheckpointState,
	FileState,
	FileStateAbsent,
	FileStateFile,
	FileStateSymlink,
	FileStateUnknown,
	IndexEntry,
	MutationOp,
	PruneReport,
	RewindAction,
	RewindEntry,
	RewindMode,
	RewindPlan,
	RewindRefusal,
	RewindReport,
	RewindRow,
	RewindVerdict,
} from './types.js'

export {
	blobPath,
	insideWorkspace,
	isUnaddressable,
	modeWord,
	ownStateReason,
	resolveTarget,
	samePath,
	sessionDirectory,
	storePaths,
	toStorePath,
	type ResolvedTarget,
	type StorePaths,
} from './paths.js'
export { ensureDirectory, withLock as withStoreLock } from './lock.js'
export { keyPath, loadSigner, verifyFile, type Signer } from './signing.js'
export {
	allocate,
	blobBytesOnDisk,
	emptyIndex,
	entryFromManifest,
	parseIndex,
	readIndex,
	writeIndex,
	type IndexRead,
} from './index-file.js'
export {
	manifestDirectory,
	parseManifest,
	readManifest,
	serializeManifest,
	writeManifest,
	type ManifestRead,
} from './manifest.js'
export {
	copyAndHash,
	digestFile,
	formatBytes,
	readBlob,
	rewindTempName,
	sameState,
	stateOf,
	writeOver,
} from './files.js'
export {
	createCheckpointStore,
	DEFAULT_RETENTION,
	dedupeMutations,
	type CheckpointDescription,
	type CheckpointLog,
	type CheckpointStore,
	type CheckpointStoreOptions,
	type RetentionLimits,
	type RewindRequest,
} from './store.js'
export { applyRewind, label as rewindLabel, planRewind, type ApplyOptions, type PlanInput, type RewindContext } from './rewind.js'
export { withCheckpoints, type CheckpointDecoratorOptions, type CheckpointScope } from './decorator.js'
