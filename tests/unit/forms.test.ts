import { describe, expect, it } from 'vitest';
import {
  answerPresent, applyPreset, evaluate, fieldLabel, validate, walk, type Condition, type FormField, type FormSchema,
} from '../../shared/forms.ts';

function form(fields: FormField[], extra: Partial<FormSchema> = {}): FormSchema {
  return { schemaVersion: 1, sections: [{ id: 's1', title: 'Details', fields }], ...extra };
}

function codes(schema: FormSchema, answers: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(validate(schema, answers).issues.map((i) => [i.field, i.code]));
}

describe('answerPresent', () => {
  it.each([
    [null, false], [undefined, false], ['', false], ['   ', false], ['x', true],
    [false, false], [true, true], [[], false], [['a'], true], [{}, false], [{ a: 1 }, true], [0, true],
  ])('%j is present: %s', (value, expected) => {
    expect(answerPresent(value)).toBe(expected);
  });
});

describe('evaluate', () => {
  const answers = { role: 'architect', laptop: true, apps: ['revit', 'bluebeam'], blank: '  ' };

  it('equals and notEquals compare exactly', () => {
    expect(evaluate({ field: 'role', equals: 'architect' }, answers)).toBe(true);
    expect(evaluate({ field: 'role', equals: 'Architect' }, answers)).toBe(false);
    expect(evaluate({ field: 'role', notEquals: 'engineer' }, answers)).toBe(true);
    expect(evaluate({ field: 'laptop', equals: true }, answers)).toBe(true);
  });

  it('treats an unanswered checkbox as false and any other unanswered field as equal to nothing', () => {
    expect(evaluate({ field: 'missing', equals: false }, answers)).toBe(true);
    expect(evaluate({ field: 'missing', notEquals: true }, answers)).toBe(true);
    expect(evaluate({ field: 'missing', equals: '' }, answers)).toBe(false);
    expect(evaluate({ field: 'missing', notEquals: 'x' }, answers)).toBe(true);
  });

  it('in matches a single value or any member of a list, and never a blank', () => {
    expect(evaluate({ field: 'role', in: ['engineer', 'architect'] }, answers)).toBe(true);
    expect(evaluate({ field: 'apps', in: ['bluebeam'] }, answers)).toBe(true);
    expect(evaluate({ field: 'apps', in: ['autocad'] }, answers)).toBe(false);
    expect(evaluate({ field: 'missing', in: ['x'] }, answers)).toBe(false);
    expect(evaluate({ field: 'laptop', in: ['true'] }, answers)).toBe(false);
  });

  it('answered follows answerPresent', () => {
    expect(evaluate({ field: 'role', answered: true }, answers)).toBe(true);
    expect(evaluate({ field: 'blank', answered: true }, answers)).toBe(false);
    expect(evaluate({ field: 'blank', answered: false }, answers)).toBe(true);
  });

  it('combines with all, any and not', () => {
    const yes: Condition = { field: 'role', equals: 'architect' };
    const no: Condition = { field: 'role', equals: 'engineer' };
    expect(evaluate({ all: [yes, yes] }, answers)).toBe(true);
    expect(evaluate({ all: [yes, no] }, answers)).toBe(false);
    expect(evaluate({ any: [no, yes] }, answers)).toBe(true);
    expect(evaluate({ any: [no, no] }, answers)).toBe(false);
    expect(evaluate({ not: no }, answers)).toBe(true);
    expect(evaluate({ all: [] }, answers)).toBe(true);
    expect(evaluate({ any: [] }, answers)).toBe(false);
  });

  it('is false for a missing or unknown condition and for nesting deeper than four', () => {
    expect(evaluate(undefined, answers)).toBe(false);
    expect(evaluate({ field: 'role' } as unknown as Condition, answers)).toBe(false);
    const leaf: Condition = { field: 'role', equals: 'architect' };
    const nest = (depth: number): Condition => (depth === 0 ? leaf : { all: [nest(depth - 1)] });
    expect(evaluate(nest(4), answers)).toBe(true);
    expect(evaluate(nest(5), answers)).toBe(false);
  });
});

describe('walk and visibleWhen', () => {
  const schema = form([
    { id: 'needsLaptop', type: 'checkbox', label: 'Needs a laptop' },
    { id: 'laptopModel', type: 'select', label: 'Model', visibleWhen: { field: 'needsLaptop', equals: true }, options: [{ value: 'x1', label: 'X1' }] },
    { id: 'note', type: 'info', label: 'Laptops take a week', visibleWhen: { field: 'needsLaptop', equals: true } },
    { id: 'email', type: 'email', label: 'Email' },
  ]);

  it('hides a field and leaves its answer out of the clean answers', () => {
    const { states, clean } = walk(schema, { needsLaptop: false, laptopModel: 'x1', email: '  Jo@Example.COM ' });
    expect(states.find((s) => s.field.id === 'laptopModel')?.visible).toBe(false);
    expect(states.find((s) => s.field.id === 'note')?.visible).toBe(false);
    expect(clean).toEqual({ email: 'jo@example.com' });
  });

  it('shows the field and keeps its answer once the condition holds', () => {
    const { states, clean } = walk(schema, { needsLaptop: true, laptopModel: 'x1' });
    expect(states.find((s) => s.field.id === 'laptopModel')?.visible).toBe(true);
    expect(clean).toEqual({ needsLaptop: true, laptopModel: 'x1' });
  });

  it('only lets a condition see earlier answers', () => {
    const backwards = form([
      { id: 'later', type: 'text', label: 'Later', visibleWhen: { field: 'first', answered: true } },
      { id: 'first', type: 'text', label: 'First' },
    ]);
    expect(walk(backwards, { first: 'a', later: 'b' }).clean).toEqual({ first: 'a' });
  });

  it('hides every field of a hidden section', () => {
    const schemaWithSection: FormSchema = {
      schemaVersion: 1,
      sections: [
        { id: 'a', title: 'A', fields: [{ id: 'leaving', type: 'checkbox', label: 'Leaving' }] },
        { id: 'b', title: 'B', visibleWhen: { field: 'leaving', equals: true }, fields: [{ id: 'lastDay', type: 'date', label: 'Last day', required: true }] },
      ],
    };
    const result = validate(schemaWithSection, { lastDay: '2027-01-01' });
    expect(result.clean).toEqual({});
    expect(result.issues).toEqual([]);
    expect(validate(schemaWithSection, { leaving: true }).issues).toEqual([{ field: 'lastDay', code: 'required' }]);
  });

  it('normalises textarea line endings and drops blank answers', () => {
    const notes = form([{ id: 'n', type: 'textarea', label: 'Notes' }, { id: 't', type: 'text', label: 'T' }]);
    expect(walk(notes, { n: ' a\r\nb ', t: '   ' }).clean).toEqual({ n: 'a\nb' });
  });
});

describe('requiredWhen', () => {
  const schema = form([
    { id: 'kind', type: 'select', label: 'Kind', options: [{ value: 'contractor', label: 'Contractor' }, { value: 'staff', label: 'Staff' }] },
    { id: 'endDate', type: 'date', label: 'End date', requiredWhen: { field: 'kind', equals: 'contractor' } },
  ]);

  it('requires the field only while the condition holds', () => {
    expect(codes(schema, { kind: 'contractor' })).toEqual({ endDate: 'required' });
    expect(codes(schema, { kind: 'staff' })).toEqual({});
    expect(codes(schema, { kind: 'contractor', endDate: '2027-06-30' })).toEqual({});
  });

  it('never requires a hidden field', () => {
    const hidden = form([{ id: 'x', type: 'text', label: 'X', required: true, visibleWhen: { field: 'y', answered: true } }]);
    expect(walk(hidden, {}).states[0]?.required).toBe(false);
    expect(codes(hidden, {})).toEqual({});
  });
});

describe('validate error codes', () => {
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
  const schema = form([
    { id: 'text', type: 'text', label: 'Text', maxLength: 5 },
    { id: 'area', type: 'textarea', label: 'Area', maxLength: 99_999 },
    { id: 'email', type: 'email', label: 'Email' },
    { id: 'phone', type: 'phone', label: 'Phone' },
    { id: 'date', type: 'date', label: 'Date' },
    { id: 'select', type: 'select', label: 'Select', options },
    { id: 'multi', type: 'multiselect', label: 'Multi', options },
    { id: 'check', type: 'checkbox', label: 'Check' },
    { id: 'number', type: 'number', label: 'Number', min: 1, max: 10 },
    { id: 'products', type: 'products', label: 'Products', maxQuantity: 3 },
    { id: 'employee', type: 'employee', label: 'Employee' },
    { id: 'access', type: 'access', label: 'Access' },
    { id: 'must', type: 'text', label: 'Must', required: true },
  ]);

  it('accepts good answers', () => {
    expect(codes(schema, {
      text: 'abc', area: 'x', email: 'jo@client.example', phone: '+61 2 9999 0000', date: '2027-02-28',
      select: 'a', multi: ['a', 'b'], check: true, number: 10, products: [{ productId: 'p', quantity: 3 }],
      employee: { ref: 'E1001' }, access: [{ action: 'add', resourceType: 'share', label: 'Projects' }], must: 'yes',
    })).toEqual({});
  });

  it('reports each kind of problem with its own code', () => {
    expect(codes(schema, {
      text: 'abcdef', area: 'y'.repeat(4001), email: 'not-an-email', phone: 'call me', date: '2027-13-45',
      select: 'z', multi: ['a', 'z'], check: 'yes', number: 11, products: [{ productId: 'p', quantity: 4 }],
      employee: { ref: '   ' }, access: [{ action: 'add', resourceType: 'share', label: 'P' }, { action: 'remove', resourceType: 'share', label: 'p' }],
    })).toEqual({
      text: 'too_long', area: 'too_long', email: 'email', phone: 'phone', date: 'date', select: 'option', multi: 'option',
      check: 'type', number: 'range', products: 'quantity', employee: 'employee', access: 'incompatible_actions', must: 'required',
    });
  });

  it('separates number type from range, and checks access labels', () => {
    expect(codes(schema, { must: 'x', number: 2.5 })).toEqual({ number: 'number' });
    expect(codes(schema, { must: 'x', number: 0 })).toEqual({ number: 'range' });
    expect(codes(schema, { must: 'x', access: [{ action: 'add', resourceType: 'share', label: 'x'.repeat(161) }] })).toEqual({ access: 'label' });
    expect(codes(schema, { must: 'x', products: 'one' })).toEqual({ products: 'type' });
  });

  it('accepts only real calendar days, as the database date cast does', () => {
    expect(codes(schema, { must: 'x', date: '2028-02-29' })).toEqual({});
    for (const date of ['2027-02-29', '2027-02-30', '2027-04-31', '2027-00-10', '27-01-01']) {
      expect(codes(schema, { must: 'x', date }), date).toEqual({ date: 'date' });
    }
  });

  it('accepts an existing employee by id', () => {
    expect(codes(schema, { must: 'x', employee: { employeeId: '00000000-0000-4000-8000-000000000000' } })).toEqual({});
  });

  it('ignores info fields', () => {
    const info = form([{ id: 'i', type: 'info', label: 'Read this', required: true }]);
    expect(validate(info, {}).issues).toEqual([]);
  });
});

describe('applyPreset', () => {
  const schema = form([
    { id: 'role', type: 'text', label: 'Role' },
    { id: 'apps', type: 'multiselect', label: 'Apps', options: [{ value: 'revit', label: 'Revit' }] },
  ], {
    presets: [{ id: 'architect', label: 'Architect', values: { role: 'Architect', apps: ['revit'], isAdmin: true } }],
  });

  it('sets only fields that exist in the form and keeps other answers', () => {
    const before = { role: 'Old', other: 'kept' };
    const after = applyPreset(schema, before, 'architect');
    expect(after).toEqual({ role: 'Architect', apps: ['revit'], other: 'kept' });
    expect(after).not.toHaveProperty('isAdmin');
    expect(before).toEqual({ role: 'Old', other: 'kept' });
  });

  it('returns the answers unchanged for an unknown preset', () => {
    const before = { role: 'Old' };
    expect(applyPreset(schema, before, 'nope')).toBe(before);
    expect(applyPreset(form([]), before, 'architect')).toBe(before);
  });
});

describe('fieldLabel', () => {
  it('finds a label or falls back to the id', () => {
    const schema = form([{ id: 'role', type: 'text', label: 'Role' }]);
    expect(fieldLabel(schema, 'role')).toBe('Role');
    expect(fieldLabel(schema, 'gone')).toBe('gone');
  });
});
