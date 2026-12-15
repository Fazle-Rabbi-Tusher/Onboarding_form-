// Checks made on every quarantined upload before any scanner is asked, plus the simulated
// scanner used on a developer machine.
import { sha256Hex, utf8 } from '../crypto.ts';
import { type AttachmentMime } from '../instructions.ts';

const MAGIC: Readonly<Record<AttachmentMime, readonly number[]>> = {
  // %PDF-
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d],
  // \x89PNG\r\n\x1a\n
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  // SOI marker followed by the start of the next marker
  'image/jpeg': [0xff, 0xd8, 0xff],
};

/** Does the content start the way a file of the declared type must start? */
export function magicMatches(bytes: Uint8Array, mime: AttachmentMime): boolean {
  const magic = MAGIC[mime];
  if (bytes.byteLength < magic.length) return false;
  return magic.every((byte, i) => bytes[i] === byte);
}

export type IntegrityProblem = 'size' | 'digest' | 'type';

export interface Integrity {
  /** SHA-256 of the bytes that were actually read from quarantine, hex. */
  readonly sha256: string;
  /** Null when the bytes are exactly what the uploader declared. */
  readonly problem: IntegrityProblem | null;
}

/**
 * Recomputes size and digest and checks the leading bytes against the declared type. The
 * object in quarantine was written by a browser; nothing it claimed is taken on trust.
 */
export async function checkIntegrity(
  bytes: Uint8Array,
  declared: { readonly mime: AttachmentMime; readonly sizeBytes: number; readonly uploadSha256: string },
): Promise<Integrity> {
  const sha256 = await sha256Hex(bytes);
  if (bytes.byteLength !== declared.sizeBytes) return { sha256, problem: 'size' };
  if (sha256 !== declared.uploadSha256.toLowerCase()) return { sha256, problem: 'digest' };
  if (!magicMatches(bytes, declared.mime)) return { sha256, problem: 'type' };
  return { sha256, problem: null };
}

// The EICAR anti-virus test string, kept in two parts so that this source file is not
// itself flagged by a scanner.
const EICAR_PARTS = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD', '-ANTIVIRUS-TEST-FILE!$H+H*'] as const;

export function eicarTestString(): string {
  return EICAR_PARTS.join('');
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  const last = haystack.byteLength - needle.byteLength;
  outer: for (let i = 0; i <= last; i += 1) {
    for (let j = 0; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export function containsEicar(bytes: Uint8Array): boolean {
  return indexOfBytes(bytes, utf8(eicarTestString())) >= 0;
}

/**
 * The simulated scanner. It recognises the EICAR test string and nothing else, so it is a
 * rehearsal aid for a developer machine and never a control: configuration refuses it
 * outside local mode.
 */
export function mockScan(bytes: Uint8Array): 'clean' | 'infected' {
  return containsEicar(bytes) ? 'infected' : 'clean';
}
