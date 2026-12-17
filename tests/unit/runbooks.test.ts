import { describe, expect, it } from 'vitest';
import { DEFAULT_STEPS, fillStep, personOf, planSteps, type CompanyBackup } from '../../shared/runbooks.ts';

const leaver = { employeeName: 'Sam Patel', employeeEmail: 'Sam.Patel@Acacia.example', lastWorkingDay: '2027-02-05' };
const starter = { firstName: 'Ava', lastName: 'Ng', requestedEmail: 'ava.ng@acacia.example', startDate: '2027-01-11', manager: 'Jordan Lee' };

const acronis: CompanyBackup = { productId: 'p-acronis', productName: 'Acronis Cyber Protect', covers: ['mailbox', 'onedrive'], allUsers: false, notes: 'Keep 12 months' };
const datto: CompanyBackup = { productId: 'p-datto', productName: 'Datto SaaS Protection', covers: ['mailbox'], allUsers: true, notes: '' };

describe('personOf', () => {
  it('finds the person a request is about', () => {
    expect(personOf('offboard', leaver)).toEqual({ name: 'Sam Patel', email: 'sam.patel@acacia.example' });
    expect(personOf('onboard', starter)).toEqual({ name: 'Ava Ng', email: 'ava.ng@acacia.example' });
    expect(personOf('purchase', {})).toEqual({ name: '', email: '' });
  });
});

describe('fillStep', () => {
  it('fills in the placeholders, and says something sensible when an answer is missing', () => {
    expect(fillStep('Block {email} for {name} on {date}, asked by {requestedBy}', 'offboard', leaver, 'boss@acacia.example'))
      .toBe('Block sam.patel@acacia.example for Sam Patel on 2027-02-05, asked by boss@acacia.example');
    expect(fillStep('Tell {manager} about {email}', 'onboard', { firstName: 'Ava' }, 'x@y.example'))
      .toBe('Tell their manager about the standard address');
    expect(fillStep('Leave {unknown} alone', 'onboard', starter, 'x')).toBe('Leave {unknown} alone');
  });
});

describe('planSteps', () => {
  it('uses the defaults when the company has none, then adds the backups that cover a leaver', () => {
    const steps = planSteps({ kind: 'offboard', answers: leaver, requestedBy: 'boss@acacia.example', steps: null, backups: [acronis, datto], personBackups: ['p-acronis'] });
    expect(steps).toHaveLength(DEFAULT_STEPS.offboard.length + 2);
    expect(steps[1]).toBe('Block sign-in for sam.patel@acacia.example and sign out all sessions');
    expect(steps.at(-2)).toBe('Backup — Acronis Cyber Protect (mailbox, onedrive) covers Sam Patel. Keep their data until the retention ends, then release the seat: Keep 12 months');
    expect(steps.at(-1)).toContain('Datto SaaS Protection (mailbox) covers Sam Patel');
  });

  it('leaves out a backup that does not cover the leaver', () => {
    const steps = planSteps({ kind: 'offboard', answers: leaver, requestedBy: 'b', steps: ['Do it'], backups: [acronis], personBackups: [] });
    expect(steps).toEqual(['Do it']);
  });

  it('adds a new starter to backups for everyone, and asks about the rest', () => {
    const steps = planSteps({ kind: 'onboard', answers: starter, requestedBy: 'b', steps: ['Create {name}'], backups: [acronis, datto], personBackups: [] });
    expect(steps).toEqual([
      'Create Ava Ng',
      'Backup — ask whether Ava Ng needs Acronis Cyber Protect (mailbox, onedrive); only some people are covered: Keep 12 months',
      'Backup — add Ava Ng to Datto SaaS Protection (mailbox)',
    ]);
  });
});
