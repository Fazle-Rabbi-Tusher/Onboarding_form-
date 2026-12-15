// file.scan: decide whether a quarantined upload may be released.
//
// Order of work, all without any database lock:
//   1. read the object from quarantine (gone -> verdict `missing`)
//   2. recompute size and SHA-256 and check the leading bytes against the declared type
//      (any difference -> verdict `mismatch`; the database raises an integrity alert)
//   3. ask the scanner (no answer -> the file stays in quarantine and the job is retried)
//   4. clean: copy the verified bytes to the file's final key, never overwriting
//   5. report the verdict; only after the database has recorded it is the quarantine
//      object deleted
//
// With no usable scanner nothing is read at all: the job waits with `scanner_unavailable`.
import { safeErrorCode } from '../errors.ts';
import { sha256Hex } from '../crypto.ts';
import { parseFileScanInstruction, type FileScanInstruction } from '../instructions.ts';
import { type Runtime } from '../runtime.ts';
import { CLAMAV_SECRET_REF, clamavScan, type ScanVerdict } from '../scan/clamav.ts';
import { checkIntegrity, mockScan } from '../scan/inspect.ts';
import { resolveSecret } from '../secrets.ts';
import { type ObjectStore } from '../types.ts';
import { delivered, failed, retry, type JobCall, type JobResult } from './types.ts';

async function removeQuietly(runtime: Runtime, store: ObjectStore, key: string, fileId: string): Promise<boolean> {
  try {
    await store.remove(key);
    return true;
  } catch (error) {
    // The hourly clean-up will try again.
    runtime.logger.log('warn', 'object_remove_failed', { fileId, errorCode: safeErrorCode(error) });
    return false;
  }
}

/** After a recorded verdict: the quarantine copy has served its purpose. */
function cleanup(runtime: Runtime, store: ObjectStore, file: FileScanInstruction, alsoFinal: boolean): JobResult['afterComplete'] {
  return async (completion) => {
    if (!completion.applied || completion.state !== 'delivered') return;
    if (alsoFinal) await removeQuietly(runtime, store, file.finalKey, file.fileId);
    if (!(await removeQuietly(runtime, store, file.quarantineKey, file.fileId))) return;
    try {
      await runtime.api.storageCleanupDone(file.companyId, file.fileId, true, false);
    } catch (error) {
      runtime.logger.log('warn', 'cleanup_record_failed', { fileId: file.fileId, errorCode: safeErrorCode(error) });
    }
  };
}

export async function handleFileScan(runtime: Runtime, instruction: Readonly<Record<string, unknown>>, call: JobCall): Promise<JobResult> {
  const parsed = parseFileScanInstruction({ ...instruction, companyId: call.companyId });
  if (!parsed.ok) return failed('instruction_invalid');
  const file = parsed.value;

  const scanner = runtime.policy.reportedScanner();
  const store = runtime.objectStore;
  const log = { scanner, fileId: file.fileId };
  if (scanner === 'none' || store === null) return retry('scanner_unavailable', log);

  let bytes: Uint8Array | null;
  try {
    bytes = await store.download(file.quarantineKey, call.signal);
  } catch (error) {
    return retry(safeErrorCode(error) === 'object_too_large' ? 'object_too_large' : 'storage_unavailable', log);
  }
  if (bytes === null) return delivered({ verdict: 'missing' }, { ...log, verdict: 'missing' });

  const integrity = await checkIntegrity(bytes, file);
  if (integrity.problem !== null) {
    // Not the bytes that were declared. The object is never released. It is also left where
    // it is: the database raises an integrity alert and a person may need to examine it.
    return delivered({ verdict: 'mismatch' }, { ...log, verdict: 'mismatch', reason: integrity.problem });
  }

  let verdict: ScanVerdict | null;
  if (scanner === 'mock') {
    verdict = mockScan(bytes);
  } else {
    const decision = runtime.policy.scannerNetwork();
    if (!decision.allowed || runtime.config.clamavUrl === null) return retry('scanner_unavailable', log);
    const token = resolveSecret(runtime.secrets, CLAMAV_SECRET_REF);
    verdict = await clamavScan({ fetch: runtime.fetch, url: runtime.config.clamavUrl, token: token.ok ? token.value : null }, bytes, call.signal);
  }
  if (verdict === null) return retry('scanner_unavailable', log);

  if (verdict === 'infected') {
    return {
      ...delivered({ verdict: 'infected' }, { ...log, verdict: 'infected' }),
      afterComplete: cleanup(runtime, store, file, true),
    };
  }

  // Clean. Put the verified bytes where released files live, then report.
  try {
    const written = await store.upload(file.finalKey, bytes, file.mime, call.signal);
    if (written === 'exists') {
      // An earlier attempt got this far. The object must be exactly these bytes.
      const existing = await store.download(file.finalKey, call.signal);
      if (existing === null || (await sha256Hex(existing)) !== integrity.sha256) return retry('final_object_conflict', log);
    }
  } catch (error) {
    return retry(safeErrorCode(error).startsWith('storage_') ? 'storage_unavailable' : safeErrorCode(error), log);
  }
  return {
    ...delivered({ verdict: 'clean', sha256: integrity.sha256 }, { ...log, verdict: 'clean' }),
    afterComplete: cleanup(runtime, store, file, false),
  };
}
