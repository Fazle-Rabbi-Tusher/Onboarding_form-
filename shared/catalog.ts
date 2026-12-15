// The four request forms. Each section is one step of the guided form in the portal, and
// one block of the email the helpdesk receives.
import type { Answers, FormSchema, RequestKind } from './forms.ts';

const ACCESS_TYPES = [
  { value: 'shared_mailbox', label: 'Shared mailbox' },
  { value: 'distribution_list', label: 'Distribution list' },
  { value: 'teams', label: 'Microsoft Teams' },
  { value: 'sharepoint', label: 'SharePoint site or folder' },
  { value: 'security_group', label: 'Security group' },
  { value: 'vpn', label: 'VPN' },
  { value: 'printer', label: 'Printer' },
  { value: 'application', label: 'Application' },
  { value: 'other', label: 'Other' },
];

export const ONBOARD: FormSchema = {
  kind: 'onboard',
  title: 'New starter',
  summary: 'Account, software and equipment for someone joining.',
  intro: 'Tell us who is starting and what they need. Submitting sends the request straight to the IC Technology helpdesk.',
  sections: [
    {
      id: 'person', title: 'Employee details', help: 'Who is joining and what they will do. This shapes their account.',
      fields: [
        { id: 'firstName', type: 'text', label: 'First name', required: true, maxLength: 80 },
        { id: 'lastName', type: 'text', label: 'Last name', required: true, maxLength: 80 },
        { id: 'preferredName', type: 'text', label: 'Preferred name', help: 'Shown in the directory and email display name if different from the first name.', maxLength: 80 },
        { id: 'jobTitle', type: 'text', label: 'Job title', required: true, maxLength: 120 },
        { id: 'department', type: 'text', label: 'Department', maxLength: 120 },
        { id: 'location', type: 'text', label: 'Office or site', maxLength: 120 },
        {
          id: 'employmentType', type: 'select', label: 'Employment type',
          options: [
            { value: 'full_time', label: 'Full time' }, { value: 'part_time', label: 'Part time' }, { value: 'casual', label: 'Casual' },
            { value: 'contractor', label: 'Contractor' }, { value: 'temporary', label: 'Temporary' },
          ],
        },
      ],
    },
    {
      id: 'contact', title: 'Contact details', help: 'How to reach the new starter. Skip anything you do not have yet.',
      fields: [
        { id: 'requestedEmail', type: 'email', label: 'Requested work email', help: 'Leave blank to use the company standard.' },
        { id: 'mobile', type: 'phone', label: 'Mobile number', help: 'Only if it is needed for a work phone or the directory.' },
        { id: 'officePhone', type: 'phone', label: 'Office phone or extension', help: 'Only if a desk number is needed.' },
      ],
    },
    {
      id: 'reporting', title: 'Manager and business', help: 'Helps IC Technology confirm details. Skip any field you do not have.',
      fields: [
        { id: 'manager', type: 'text', label: 'Reporting manager', maxLength: 120 },
        { id: 'managerEmail', type: 'email', label: "Reporting manager's email" },
        { id: 'businessUnit', type: 'text', label: 'Business unit', maxLength: 120 },
      ],
    },
    {
      id: 'collaboration', title: 'Access', help: 'Email groups, shared mailboxes and SharePoint or Teams sites this person needs. Add as many as you need, or mark one as not applicable.',
      fields: [
        {
          id: 'distributionLists', type: 'list', label: 'Email / distribution groups', required: true, notApplicable: true,
          placeholder: 'Type a group and press Enter', help: 'For example All Staff, Operations Team.',
        },
        {
          id: 'sharedMailboxes', type: 'list', label: 'Shared mailbox access', required: true, notApplicable: true,
          placeholder: 'Type a mailbox email and press Enter', help: 'For example accounts@company.com.au.',
        },
        {
          id: 'sharepoint', type: 'list', label: 'SharePoint / Teams permissions', required: true, notApplicable: true,
          placeholder: 'Type a site or team and press Enter', help: 'For example Project Site, Intranet.',
        },
      ],
    },
    {
      id: 'software', title: 'Licences and software', help: 'Choosing a licence takes one of your company\'s seats as soon as the request is submitted.',
      fields: [
        { id: 'licences', type: 'licences', label: 'Licences', effect: 'take' },
        { id: 'vpn', type: 'checkbox', label: 'VPN access required' },
        { id: 'otherSoftware', type: 'list', label: 'Other software or access', placeholder: 'For example AutoCAD, Xero, a vendor portal' },
      ],
    },
    {
      id: 'equipment', title: 'Equipment',
      fields: [
        {
          id: 'computer', type: 'select', label: 'Computer',
          options: [
            { value: 'none', label: 'Not required' }, { value: 'laptop', label: 'New laptop' },
            { value: 'desktop', label: 'New desktop' }, { value: 'existing', label: 'Reuse an existing computer' },
          ],
        },
        {
          id: 'peripherals', type: 'multiselect', label: 'Peripherals',
          options: [
            { value: 'monitor', label: 'Monitor' }, { value: 'dock', label: 'Docking station' }, { value: 'keyboard_mouse', label: 'Keyboard and mouse' },
            { value: 'headset', label: 'Headset' }, { value: 'desk_phone', label: 'Desk phone' },
          ],
        },
        { id: 'printers', type: 'textarea', label: 'Printers', maxLength: 500 },
        { id: 'deliveryAddress', type: 'textarea', label: 'Delivery address for equipment', help: 'Leave blank to deliver to the office.', maxLength: 300 },
      ],
    },
    {
      id: 'when', title: 'Start date', help: 'When the new starter needs their account and equipment ready.',
      fields: [
        { id: 'startDate', type: 'date', label: 'Start date', required: true },
        { id: 'notes', type: 'textarea', label: 'Anything else IC Technology should know', help: 'Never include passwords here.', maxLength: 2000 },
      ],
    },
  ],
};

export const OFFBOARD: FormSchema = {
  kind: 'offboard',
  title: 'Leaver',
  summary: 'Remove access and recover licences and equipment.',
  intro: 'Submitting sends the request to the IC Technology helpdesk. It does not disconnect anyone by itself: for an urgent cutoff, also phone IC Technology.',
  sections: [
    {
      id: 'leaver', title: 'Who is leaving', help: 'The person whose access should be removed.',
      fields: [
        { id: 'employeeName', type: 'text', label: 'Full name', required: true, maxLength: 160 },
        { id: 'employeeEmail', type: 'email', label: 'Work email', required: true },
        { id: 'jobTitle', type: 'text', label: 'Job title', maxLength: 120 },
        { id: 'lastWorkingDay', type: 'date', label: 'Last working day', required: true },
        { id: 'cutoffTime', type: 'text', label: 'Remove access at', help: 'For example 5 pm on the last working day.', maxLength: 80 },
        { id: 'urgent', type: 'checkbox', label: 'Urgent: remove access as soon as possible', help: 'Also phone IC Technology for an urgent cutoff.' },
      ],
    },
    {
      id: 'access', title: 'Access removal', help: 'Licences you choose here are returned to your company\'s pool when you submit.',
      fields: [
        { id: 'revokeAll', type: 'checkbox', label: 'Remove all access' },
        { id: 'licences', type: 'licences', label: 'Licences to return', effect: 'release' },
        { id: 'otherAccess', type: 'list', label: 'Other access to remove', help: 'Anything not covered above, such as a vendor portal or building system.', placeholder: 'Type a system and press Enter' },
      ],
    },
    {
      id: 'mailbox', title: 'Mailbox and files',
      fields: [
        {
          id: 'mailbox', type: 'select', label: 'Mailbox', required: true,
          options: [
            { value: 'convert_shared', label: 'Convert to a shared mailbox' }, { value: 'retain_30_days', label: 'Keep for 30 days, then review' },
            { value: 'retain_hold', label: 'Retain under a legal or HR hold' }, { value: 'delete_after_handover', label: 'Delete after handover' },
          ],
        },
        { id: 'mailboxAccess', type: 'text', label: 'Who should have access to the mailbox', maxLength: 160 },
        { id: 'forwardEmail', type: 'checkbox', label: 'Forward new email' },
        { id: 'forwardTo', type: 'email', label: 'Forward to', visibleWhen: { field: 'forwardEmail', equals: true }, requiredWhen: { field: 'forwardEmail', equals: true } },
        { id: 'oneDriveHandover', type: 'text', label: 'Who should receive their OneDrive files', maxLength: 160 },
      ],
    },
    {
      id: 'equipment', title: 'Equipment and notes',
      fields: [
        { id: 'equipmentToReturn', type: 'textarea', label: 'Equipment to return', help: 'For example laptop, phone, access card, keys.', maxLength: 500 },
        { id: 'equipmentCollector', type: 'text', label: 'Who will collect the equipment', maxLength: 160 },
        { id: 'notes', type: 'textarea', label: 'Anything else IC Technology should know', help: 'Never include passwords here.', maxLength: 2000 },
      ],
    },
  ],
};

export const CHANGE: FormSchema = {
  kind: 'change',
  title: 'Access change',
  summary: 'Add or remove access or licences for a current employee.',
  intro: 'Add or remove access for someone who already works here. Submitting sends the request to the IC Technology helpdesk.',
  sections: [
    {
      id: 'who', title: 'Employee', help: 'The person whose access is changing.',
      fields: [
        { id: 'employeeName', type: 'text', label: 'Full name', required: true, maxLength: 160 },
        { id: 'employeeEmail', type: 'email', label: 'Work email', required: true },
      ],
    },
    {
      id: 'changes', title: 'Changes', help: 'Licences added take a seat, and licences removed return one, when you submit.',
      fields: [
        { id: 'accessLines', type: 'access', label: 'Access to add or remove', options: ACCESS_TYPES },
        { id: 'addLicences', type: 'licences', label: 'Licences to add', effect: 'take' },
        { id: 'removeLicences', type: 'licences', label: 'Licences to remove', effect: 'release' },
        { id: 'scope', type: 'text', label: 'Level of access', help: 'For example read only, contribute or full access.', maxLength: 200 },
      ],
    },
    {
      id: 'why', title: 'Reason and timing',
      fields: [
        { id: 'justification', type: 'textarea', label: 'Reason for the change', required: true, maxLength: 1000 },
        { id: 'effectiveDate', type: 'date', label: 'Effective from', help: 'Leave blank for as soon as possible.' },
        { id: 'endDate', type: 'date', label: 'End date', help: 'Leave blank for ongoing access.' },
      ],
    },
  ],
};

export const PURCHASE: FormSchema = {
  kind: 'purchase',
  title: 'Licence purchase',
  summary: 'Ask IC Technology to buy more licences.',
  intro: 'Submitting sends the request to the IC Technology helpdesk. Your licence totals are updated once the licences are bought.',
  sections: [
    {
      id: 'what', title: 'What to buy', help: 'Choose from your company\'s licences, or describe something new.',
      fields: [
        { id: 'licences', type: 'licences', label: 'More of an existing licence', effect: 'none', maxQuantity: 500 },
        { id: 'newProducts', type: 'textarea', label: 'Other products', help: 'Product name and quantity, one per line.', maxLength: 1000 },
        { id: 'justification', type: 'textarea', label: 'Reason for the purchase', required: true, maxLength: 1000 },
      ],
    },
    {
      id: 'budget', title: 'Budget and timing',
      fields: [
        { id: 'neededBy', type: 'date', label: 'Needed by', help: 'Leave blank if there is no particular date.' },
        { id: 'costCentre', type: 'text', label: 'Cost centre', maxLength: 80 },
        { id: 'budgetApprover', type: 'text', label: 'Budget approver', maxLength: 120 },
      ],
    },
  ],
};

export const FORMS: Record<RequestKind, FormSchema> = { onboard: ONBOARD, offboard: OFFBOARD, change: CHANGE, purchase: PURCHASE };
export const KINDS: RequestKind[] = ['onboard', 'offboard', 'change', 'purchase'];

export function isKind(value: string): value is RequestKind {
  return (KINDS as string[]).includes(value);
}

/** A short name for the request, used in lists and the email subject. */
export function subjectOf(kind: RequestKind, clean: Answers, licenceName: (id: string) => string): string {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  let subject: string;
  if (kind === 'onboard') subject = `${text(clean.firstName)} ${text(clean.lastName)}`.trim();
  else if (kind === 'offboard' || kind === 'change') subject = text(clean.employeeName);
  else {
    const lines = Array.isArray(clean.licences) ? (clean.licences as Array<{ licenceId: string; quantity: number }>) : [];
    subject = lines.map((line) => `${licenceName(line.licenceId)} × ${line.quantity}`).join(', ');
    if (!subject) subject = text(clean.newProducts).split('\n')[0] ?? '';
  }
  subject = subject.replace(/\s+/g, ' ').trim();
  return (subject || FORMS[kind].title).slice(0, 200);
}

/** "ICT-0042" */
export function referenceOf(number: number | string): string {
  return `ICT-${String(number).padStart(4, '0')}`;
}
