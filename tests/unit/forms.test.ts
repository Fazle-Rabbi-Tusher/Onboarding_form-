import { describe, expect, it } from 'vitest';
import { CHANGE, FORMS, KINDS, OFFBOARD, ONBOARD, PURCHASE, isKind, referenceOf, subjectOf } from '../../shared/catalog.ts';
import { NOT_APPLICABLE, answerText, licenceChanges, validate, walk, type FormField } from '../../shared/forms.ts';

const A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const name = (id: string): string => (id === A ? 'Microsoft 365' : id === B ? 'Adobe Acrobat' : 'Unknown licence');

const starter = {
  firstName: 'Jordan', lastName: 'Lee', jobTitle: 'Architect', startDate: '2027-01-11',
  distributionLists: ['All Staff'], sharedMailboxes: NOT_APPLICABLE, sharepoint: NOT_APPLICABLE,
};

describe('catalog', () => {
  it('has the four request types, each with sections and unique field ids', () => {
    expect(KINDS).toEqual(['onboard', 'offboard', 'change', 'purchase']);
    for (const kind of KINDS) {
      const ids = FORMS[kind].sections.flatMap((section) => section.fields.map((field) => field.id));
      expect(new Set(ids).size, kind).toBe(ids.length);
      expect(FORMS[kind].kind).toBe(kind);
    }
    expect(isKind('onboard')).toBe(true);
    expect(isKind('approve')).toBe(false);
  });

  it('formats references with at least four digits', () => {
    expect(referenceOf(1)).toBe('ICT-0001');
    expect(referenceOf('12345')).toBe('ICT-12345');
  });
});

describe('validate', () => {
  it('accepts a minimal new starter', () => {
    expect(validate(ONBOARD, starter).issues).toEqual([]);
  });

  it('reports every missing required answer', () => {
    const fields = validate(ONBOARD, {}).issues.map((issue) => issue.field).sort();
    expect(fields).toEqual(['distributionLists', 'firstName', 'jobTitle', 'lastName', 'sharedMailboxes', 'sharepoint', 'startDate']);
    expect(validate(ONBOARD, {}).issues.every((issue) => issue.code === 'required')).toBe(true);
  });

  it('rejects impossible dates, bad emails and unknown options', () => {
    const { issues } = validate(ONBOARD, { ...starter, startDate: '2027-02-30', requestedEmail: 'nope', employmentType: 'boss' });
    expect(issues).toEqual(expect.arrayContaining([
      { field: 'startDate', code: 'date' },
      { field: 'requestedEmail', code: 'email' },
      { field: 'employmentType', code: 'option' },
    ]));
  });

  it('drops answers to fields that are hidden, and answers the form does not have', () => {
    const { clean, issues } = validate(OFFBOARD, {
      employeeName: 'Sam', employeeEmail: 'sam@acacia.example', lastWorkingDay: '2027-01-15', mailbox: 'convert_shared',
      forwardEmail: false, forwardTo: 'x@y.example', invented: 'value',
    });
    expect(issues).toEqual([]);
    expect(clean).not.toHaveProperty('forwardTo');
    expect(clean).not.toHaveProperty('invented');
  });

  it('requires the forwarding address only when forwarding is ticked', () => {
    const base = { employeeName: 'Sam', employeeEmail: 'sam@acacia.example', lastWorkingDay: '2027-01-15', mailbox: 'convert_shared' };
    expect(validate(OFFBOARD, { ...base, forwardEmail: true }).issues).toEqual([{ field: 'forwardTo', code: 'required' }]);
    expect(validate(OFFBOARD, { ...base, forwardEmail: true, forwardTo: 'pat@acacia.example' }).issues).toEqual([]);
  });

  it('checks licence lines: ids, duplicates and quantities', () => {
    expect(validate(ONBOARD, { ...starter, licences: [{ licenceId: 'not-a-uuid', quantity: 1 }] }).issues).toEqual([{ field: 'licences', code: 'type' }]);
    expect(validate(ONBOARD, { ...starter, licences: [{ licenceId: A, quantity: 1 }, { licenceId: A, quantity: 1 }] }).issues).toEqual([{ field: 'licences', code: 'type' }]);
    // A new starter takes one seat of each licence; a purchase can ask for many.
    expect(validate(ONBOARD, { ...starter, licences: [{ licenceId: A, quantity: 2 }] }).issues).toEqual([{ field: 'licences', code: 'quantity' }]);
    expect(validate(PURCHASE, { justification: 'Growing', licences: [{ licenceId: A, quantity: 20 }] }).issues).toEqual([]);
  });

  it('checks access lines', () => {
    const base = { employeeName: 'Sam', employeeEmail: 'sam@acacia.example', justification: 'Project' };
    expect(validate(CHANGE, { ...base, accessLines: [{ action: 'add', resourceType: 'teams', label: 'Design' }] }).issues).toEqual([]);
    expect(validate(CHANGE, { ...base, accessLines: [{ action: 'add', resourceType: 'teams', label: '  ' }] }).issues).toEqual([{ field: 'accessLines', code: 'label' }]);
    expect(validate(CHANGE, { ...base, accessLines: [{ action: 'add', resourceType: 'teleport', label: 'x' }] }).issues).toEqual([{ field: 'accessLines', code: 'option' }]);
    expect(validate(CHANGE, {
      ...base, accessLines: [{ action: 'add', resourceType: 'teams', label: 'Design' }, { action: 'remove', resourceType: 'teams', label: 'design' }],
    }).issues).toEqual([{ field: 'accessLines', code: 'duplicate' }]);
  });
});

describe('list fields', () => {
  it('accepts several entries, tidying spaces and dropping blanks and repeats', () => {
    const { clean, issues } = validate(ONBOARD, { ...starter, distributionLists: ['  All  Staff ', '', 'all staff', 'Operations Team'] });
    expect(issues).toEqual([]);
    expect(clean.distributionLists).toEqual(['All Staff', 'Operations Team']);
  });

  it('treats Not applicable as an answer only where the form offers it', () => {
    expect(validate(ONBOARD, { ...starter, distributionLists: NOT_APPLICABLE }).issues).toEqual([]);
    expect(validate(ONBOARD, { ...starter, otherSoftware: NOT_APPLICABLE }).issues).toEqual([{ field: 'otherSoftware', code: 'type' }]);
  });

  it('needs at least one entry or Not applicable when required', () => {
    expect(validate(ONBOARD, { ...starter, sharepoint: [] }).issues).toEqual([{ field: 'sharepoint', code: 'required' }]);
    expect(validate(ONBOARD, { ...starter, sharepoint: ['   '] }).issues).toEqual([{ field: 'sharepoint', code: 'required' }]);
  });

  it('limits the number and length of entries', () => {
    const many = Array.from({ length: 51 }, (_, i) => `Group ${i}`);
    expect(validate(ONBOARD, { ...starter, distributionLists: many }).issues).toEqual([{ field: 'distributionLists', code: 'too_many' }]);
    expect(validate(ONBOARD, { ...starter, distributionLists: ['x'.repeat(161)] }).issues).toEqual([{ field: 'distributionLists', code: 'too_long' }]);
    expect(validate(ONBOARD, { ...starter, distributionLists: [42] }).issues).toEqual([{ field: 'distributionLists', code: 'type' }]);
  });

  it('reads back one entry per line, or Not applicable', () => {
    const field = (id: string): FormField => FORMS.onboard.sections.flatMap((s) => s.fields).find((f) => f.id === id) as FormField;
    expect(answerText(field('distributionLists'), ['All Staff', 'Operations Team'], name)).toBe('All Staff\nOperations Team');
    expect(answerText(field('sharepoint'), NOT_APPLICABLE, name)).toBe('Not applicable');
  });
});

describe('licenceChanges', () => {
  it('takes a seat for a new starter', () => {
    const { clean } = validate(ONBOARD, { ...starter, licences: [{ licenceId: A, quantity: 1 }] });
    expect([...licenceChanges(ONBOARD, clean)]).toEqual([[A, 1]]);
  });

  it('returns a seat for a leaver', () => {
    const { clean } = walk(OFFBOARD, { licences: [{ licenceId: A, quantity: 1 }, { licenceId: B, quantity: 1 }] });
    expect(Object.fromEntries(licenceChanges(OFFBOARD, clean))).toEqual({ [A]: -1, [B]: -1 });
  });

  it('nets out adding and removing the same licence in one change', () => {
    const { clean } = walk(CHANGE, { addLicences: [{ licenceId: A, quantity: 1 }], removeLicences: [{ licenceId: A, quantity: 1 }, { licenceId: B, quantity: 1 }] });
    expect(Object.fromEntries(licenceChanges(CHANGE, clean))).toEqual({ [B]: -1 });
  });

  it('never changes counts for a purchase request', () => {
    const { clean } = walk(PURCHASE, { licences: [{ licenceId: A, quantity: 5 }] });
    expect(licenceChanges(PURCHASE, clean).size).toBe(0);
  });
});

describe('subjectOf and answerText', () => {
  it('names the person, or the licences being bought', () => {
    expect(subjectOf('onboard', { firstName: ' Jordan ', lastName: 'Lee' }, name)).toBe('Jordan Lee');
    expect(subjectOf('offboard', { employeeName: 'Sam  Smith' }, name)).toBe('Sam Smith');
    expect(subjectOf('purchase', { licences: [{ licenceId: A, quantity: 3 }] }, name)).toBe('Microsoft 365 × 3');
    expect(subjectOf('purchase', { newProducts: 'Visio Plan 2 x2\nProject' }, name)).toBe('Visio Plan 2 x2');
    expect(subjectOf('change', {}, name)).toBe('Access change');
  });

  it('turns answers into readable text', () => {
    const field = (id: string): FormField => FORMS.onboard.sections.flatMap((s) => s.fields).find((f) => f.id === id) as FormField;
    expect(answerText(field('startDate'), '2027-01-11', name)).toBe('11/01/2027');
    expect(answerText(field('employmentType'), 'full_time', name)).toBe('Full time');
    expect(answerText(field('peripherals'), ['monitor', 'dock'], name)).toBe('Monitor, Docking station');
    expect(answerText(field('licences'), [{ licenceId: A, quantity: 1 }], name)).toBe('Microsoft 365');
    expect(answerText(field('vpn'), true, name)).toBe('Yes');
    expect(answerText(field('notes'), '', name)).toBe('—');
  });
});
