import { describe, expect, it } from 'vitest';
import { ONBOARD } from '../../shared/catalog.ts';
import { escapeHtml, requestEmail, signInCodeEmail } from '../../netlify/gateway/emails.ts';

const A = '0f8fad5b-d9cb-469f-a165-70867728950e';

function sample(overrides: Partial<Parameters<typeof requestEmail>[0]> = {}) {
  return requestEmail({
    reference: 'ICT-0007',
    schema: ONBOARD,
    subject: 'Jordan Lee',
    companyName: 'Acacia Architects',
    requestedBy: 'pat@acacia.example',
    createdAt: new Date('2026-12-16T01:30:00Z'),
    answers: { firstName: 'Jordan', lastName: 'Lee', jobTitle: 'Architect', startDate: '2027-01-11', licences: [{ licenceId: A, quantity: 1 }] },
    licenceName: () => 'Microsoft 365 Business Premium',
    licenceChanges: [{ name: 'Microsoft 365 Business Premium', change: 1, usedAfter: 21, totalAfter: 25 }],
    link: 'https://portal.example/requests/x',
    helpdesk: 'helpdesk@ictechnology.com.au',
    ...overrides,
  });
}

describe('request email', () => {
  it('goes to the helpdesk, copies the requester and sends replies to them', () => {
    const mail = sample();
    expect(mail.to).toBe('helpdesk@ictechnology.com.au');
    expect(mail.cc).toBe('pat@acacia.example');
    expect(mail.replyTo).toBe('pat@acacia.example');
    expect(mail.subject).toBe('ICT-0007 New starter: Jordan Lee (Acacia Architects)');
  });

  it('puts each list entry on its own line, even in classic Outlook', () => {
    const answers = { firstName: 'Jordan', lastName: 'Lee', jobTitle: 'Architect', startDate: '2027-01-11', distributionLists: ['All Staff', 'Ops <Team>'] };
    const mail = sample({ answers });
    expect(mail.html).toContain('All Staff<br>Ops &lt;Team&gt;');
    expect(mail.html).not.toContain('white-space');
    expect(mail.text).toContain('Email / distribution groups: \n  All Staff\n  Ops <Team>');
  });

  it('carries the answers, the seat change and Sydney time', () => {
    const mail = sample();
    expect(mail.text).toContain('Job title: Architect');
    expect(mail.text).toContain('Start date: 11/01/2027');
    expect(mail.text).toContain('Seat taken: Microsoft 365 Business Premium (now 21 of 25 used)');
    expect(mail.text).toContain('16/12/2026 12:30 AEDT');
  });

  it('escapes everything a person typed', () => {
    const mail = sample({
      subject: '<img src=x onerror=alert(1)>',
      answers: { firstName: '<script>alert(1)</script>', lastName: 'O\'Neil & "Co"', jobTitle: 'x', startDate: '2027-01-11' },
      companyName: '<b>Evil</b>',
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<img');
    expect(mail.html).not.toContain('<b>Evil');
    expect(mail.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(mail.html).toContain('O&#39;Neil &amp; &quot;Co&quot;');
  });

  it('keeps line breaks out of the subject header', () => {
    expect(sample({ subject: 'Jordan\r\nBcc: someone@evil.example' }).subject).not.toMatch(/[\r\n]/);
  });
});

describe('sign-in email', () => {
  it('contains the code in both parts', () => {
    const mail = signInCodeEmail('pat@acacia.example', '123456');
    expect(mail.subject).toMatch(/sign-in code/i);
    expect(mail.text).toContain('123456');
    expect(mail.html).toContain('123456');
  });

  it('escapes HTML special characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});
