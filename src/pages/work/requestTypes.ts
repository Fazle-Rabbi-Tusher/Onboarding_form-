import type { Answers, FormSchema } from '@shared/forms.ts';
import type { RequestRow } from '../shared.tsx';

export interface Task {
  id: string;
  code: string;
  label: string;
  kind: string;
  timing: string;
  lineNo: number | null;
  state: string;
  blockedReason: string | null;
  evidenceNote: string | null;
  evidenceRef: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolvedBySystem: boolean;
  signedOffBy: string | null;
  version: number;
}

export interface Can {
  decide: boolean;
  acknowledge: boolean;
  start: boolean;
  work: boolean;
  complete: boolean;
  revise: boolean;
  cancel: boolean;
  cancelReview: boolean;
  reconcileTicket: boolean;
  upload: boolean;
  resolveIdentity: boolean;
}

export interface RequestFile {
  id: string;
  name: string;
  sizeBytes: number;
  scanState: string;
  uploadedAt: string;
  canDownload: boolean;
}

export interface RequestDetailData {
  request: RequestRow & {
    decidedAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    cancelledAt: string | null;
    createdByName: string | null;
    assigneeName: string | null;
    sensitiveForwarding: boolean | null;
    subjectUnresolved: boolean | null;
    acknowledgeDueAt: string | null;
    escalatedAt: string | null;
    accessRemovalUnconfirmed: boolean;
  };
  form: { id: string; name: string | null; version: number; schema: FormSchema | null };
  answers: Answers | null;
  revisions: Array<{ revision: number; createdAt: string; changeReason: string | null }>;
  lines: Array<{
    lineNo: number; kind: string; productId: string | null; productName: string | null; quantity: number;
    resourceType: string | null; resourceLabel: string | null; stockState: string;
  }>;
  requirements: Array<{ authority: string; satisfiedBy: string | null; satisfiedAt: string | null }>;
  decisions: Array<{ revision: number; decision: string; actor: string | null; decidedAt: string; reason: string | null; authorities: string[] | null; current: boolean }>;
  tasks: Task[] | null;
  taskSummary: { total: number; open: number; done: number };
  subject: { id: string; name: string; employeeRef: string; jobTitle: string | null; state: string } | null;
  ticket: { state: string; externalRef: string | null; pendingMarker: boolean; adapter?: string | null; mode: string };
  timeline: Array<{ at: string; action: string; actorKind: string; actor: string | null; from: string | null; to: string | null; revision: number | null; detail: unknown }>;
  files: RequestFile[];
  attachmentsEnabled: boolean;
  emergencyProcedure: string | null;
  can: Can;
}
