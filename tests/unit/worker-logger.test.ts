import { describe, expect, it } from 'vitest';
import { REDACTED, createLogger, sanitiseLogRecord, type LogFields } from '../../supabase/functions/_shared/worker/logger.ts';

const AT = Date.UTC(2026, 11, 14, 1, 2, 3);

/** Things that must never appear in a log line, whatever field a caller puts them in. */
const SENSITIVE = [
  'postgresql://portal_worker:hunter2@db.internal.invalid:5432/postgres',
  'Bearer eyJhbGciOiJIUzI1NiJ9.synthetic.token',
  'k7Jq2mVx9LwZ4nB8sT1yR6uE3pA0cD5fGhIjKlMnOpQ',
  'maya.thornton@client.example',
  'Maya Thornton starts on 21/12/2026 as an architect',
  'https://localhost:8443/invite#token=abcdefghijklmnopqrstuvwxyz012345',
  'https://localhost:8443/invite#abcdefghijklmnopqrstuvwxyz012345',
  '{"clientSecret":"synthetic-secret-value"}',
  'smtp://user:password@relay.mail.invalid:587',
  // Keys that are all lowercase letters and digits, as many API keys and digests are.
  '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
  '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae',
  'correcthorsebatterystaple',
  // A made-up key-shaped string, assembled here so scanners do not mistake it for a real one.
  ['sk', 'live', 'EXAMPLEONLYnotARealKey00'].join('_'),
];

describe('structured logger', () => {
  it('writes one JSON line with the allowed fields', () => {
    const lines: string[] = [];
    const logger = createLogger((line) => lines.push(line), { now: () => AT });
    logger.log('info', 'job_finished', {
      eventId: '22222222-2222-4222-8222-222222222222',
      kind: 'ticket.create',
      outcome: 'delivered',
      durationMs: 12.6,
      attempt: 2,
      applied: true,
    });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      ts: '2026-12-14T01:02:03.000Z',
      level: 'info',
      event: 'job_finished',
      eventId: '22222222-2222-4222-8222-222222222222',
      kind: 'ticket.create',
      outcome: 'delivered',
      durationMs: 13,
      attempt: 2,
      applied: true,
    });
  });

  it('replaces any value that does not have the shape its field allows', () => {
    for (const value of SENSITIVE) {
      for (const field of ['errorCode', 'kind', 'reason', 'eventId', 'companyId', 'workerId', 'durationMs', 'applied', 'template', 'adapter']) {
        const record = sanitiseLogRecord('error', 'job_finished', { [field]: value }, AT);
        expect(record[field]).toBe(REDACTED);
        expect(JSON.stringify(record)).not.toContain(value);
      }
    }
  });

  it('drops fields it does not know, with their values', () => {
    for (const value of SENSITIVE) {
      const record = sanitiseLogRecord('info', 'run_finished', { message: value, body: value, token: value, error: value, email: value, url: value }, AT);
      expect(JSON.stringify(record)).not.toContain(value);
      expect(record.droppedFields).toBe(6);
      expect(Object.keys(record).sort()).toEqual(['droppedFields', 'event', 'level', 'ts']);
    }
  });

  it('never serialises an error object, a nested object or an array', () => {
    const error = new Error('connect ECONNREFUSED 10.1.2.3:5432 password=hunter2');
    const record = sanitiseLogRecord('error', 'step_failed', { errorCode: error, reason: { secret: 'hunter2' }, kind: ['hunter2'], error }, AT);
    const text = JSON.stringify(record);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('10.1.2.3');
    expect(record.errorCode).toBe(REDACTED);
    expect(record.reason).toBe(REDACTED);
    expect(record.kind).toBe(REDACTED);
  });

  it('cannot be tricked through the event name or reserved keys', () => {
    const record = sanitiseLogRecord('info', 'secret is hunter2', { ts: 'hunter2', level: 'hunter2', event: 'hunter2', constructor: 'hunter2', __proto__: 'x' } as unknown as LogFields, AT);
    expect(record.event).toBe('invalid_event');
    expect(record.ts).toBe('2026-12-14T01:02:03.000Z');
    expect(record.level).toBe('info');
    expect(JSON.stringify(record)).not.toContain('hunter2');
  });

  it('accepts only finite numbers and real booleans', () => {
    const record = sanitiseLogRecord('info', 'run_finished', { durationMs: Number.NaN, count: Number.POSITIVE_INFINITY, attempt: '3', ok: 'true', applied: 1 } as unknown as LogFields, AT);
    expect(record.durationMs).toBe(REDACTED);
    expect(record.count).toBe(REDACTED);
    expect(record.attempt).toBe(REDACTED);
    expect(record.ok).toBe(REDACTED);
    expect(record.applied).toBe(REDACTED);
  });

  it('never throws into the code that is delivering', () => {
    const logger = createLogger(() => {
      throw new Error('sink is broken');
    });
    expect(() => logger.log('info', 'run_started', { task: 'tick' })).not.toThrow();
  });
});
