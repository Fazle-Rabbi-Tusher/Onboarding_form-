// The signed-in frame: who you are, which company this tab is working in, and navigation
// limited to what your role allows. Hiding a link is a convenience only; the server checks
// every call.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import { describeError } from '../lib/format.ts';
import { useSession } from '../lib/session.tsx';
import { Banner, Button, Dialog, useAction } from '../ui/index.tsx';
import { ShellSlotsContext, type ShellSlots } from './slots.tsx';

interface NavItem {
  to: string;
  label: string;
  show: boolean;
  end?: boolean;
}

function NavGroup({ title, items }: { title: string; items: NavItem[] }) {
  const visible = items.filter((item) => item.show);
  if (visible.length === 0) return null;
  return (
    <>
      <h2>{title}</h2>
      <ul>
        {visible.map((item) => (
          <li key={item.to}><NavLink to={item.to} end={item.end}>{item.label}</NavLink></li>
        ))}
      </ul>
    </>
  );
}

function CompanySwitcher({ open, onClose }: { open: boolean; onClose(): void }) {
  const session = useSession();
  const navigate = useNavigate();
  const choose = useAction(async (companyId: string | null, kind: 'member' | 'control' | 'support') => {
    await session.selectCompany(companyId, kind);
    onClose();
    void navigate('/');
  });
  const contexts = session.contexts;
  const current = session.me?.context ?? null;
  return (
    <Dialog open={open} title="Switch company" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <p className="muted">Switching changes every open tab of this portal. Unsaved work in other tabs will not be sent to the wrong company; those tabs will ask to be reloaded.</p>
      {choose.error ? <Banner tone="danger"><p>{describeError(choose.error)}</p></Banner> : null}
      <ul className="checklist">
        {contexts?.member.map((option) => (
          <li key={`m-${option.companyId}`}>
            <span className="grow"><strong>{option.name}</strong></span>
            {current?.companyId === option.companyId && current.kind === 'member'
              ? <span className="muted">Current</span>
              : <Button small busy={choose.busy} onClick={() => void choose.run(option.companyId, 'member')}>Open</Button>}
          </li>
        ))}
        {contexts?.support.map((option) => (
          <li key={`s-${option.companyId}`}>
            <span className="grow"><strong>{option.name}</strong> <span className="muted">(time-limited support access)</span></span>
            {current?.companyId === option.companyId && current.kind === 'support'
              ? <span className="muted">Current</span>
              : <Button small busy={choose.busy} onClick={() => void choose.run(option.companyId, 'support')}>Open</Button>}
          </li>
        ))}
        {contexts?.controlWorkspace ? (
          <li>
            <span className="grow"><strong>IC Technology workspace</strong> <span className="muted">(all companies you administer)</span></span>
            {current === null
              ? <span className="muted">Current</span>
              : <Button small busy={choose.busy} onClick={() => void choose.run(null, 'member')}>Open</Button>}
          </li>
        ) : null}
      </ul>
    </Dialog>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  const [switching, setSwitching] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  // Filled by the guided request form; see slots.tsx.
  const [railSlot, setRailSlot] = useState<HTMLElement | null>(null);
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const slots = useMemo<ShellSlots>(() => ({ rail: railSlot, bar: barSlot, closeMenu: () => setNavOpen(false) }), [railSlot, barSlot]);
  const me = session.me;
  const company = me?.company ?? null;
  const context = me?.context ?? null;
  const can = session.can;

  // Company branding is one validated colour, applied through the style object model so no
  // inline style attribute is needed.
  useEffect(() => {
    const colour = company?.brandPrimary && /^#[0-9a-fA-F]{6}$/.test(company.brandPrimary) ? company.brandPrimary : null;
    if (colour) document.documentElement.style.setProperty('--brand', colour);
    else document.documentElement.style.removeProperty('--brand');
  }, [company?.brandPrimary]);

  // Move focus to the page heading on navigation so screen-reader users hear the new page.
  useEffect(() => {
    setNavOpen(false);
    const heading = document.getElementById('page-title');
    if (heading && document.activeElement === document.body) heading.focus();
  }, [location.pathname]);

  const options = (session.contexts?.member.length ?? 0) + (session.contexts?.support.length ?? 0) + (session.contexts?.controlWorkspace ? 1 : 0);
  const staff = can('request.read.queue') || can('request.read.work');
  const inCompany = context !== null;

  const work: NavItem[] = [
    { to: '/', label: 'Dashboard', show: inCompany, end: true },
    { to: '/requests', label: staff ? 'Request queues' : 'My requests', show: inCompany && (can('request.read.own') || staff) },
    { to: '/inventory', label: 'Licence inventory', show: inCompany && can('stock.read.aggregate') },
    { to: '/employees', label: 'Employees', show: inCompany && (can('employee.read.work') || can('employee.directory.read')) },
  ];
  const manage: NavItem[] = [
    { to: '/people', label: 'People and access', show: inCompany && can('member.read') },
    { to: '/forms', label: 'Forms', show: inCompany && can('form.manage') },
    { to: '/catalogue', label: 'Software catalogue', show: inCompany && can('catalogue.manage') },
    { to: '/company', label: 'Company settings', show: inCompany && can('company.settings.read') },
    { to: '/operations', label: 'Helpdesk and delivery', show: inCompany && (can('mapping.read') || can('jobs.read') || can('ticket.reconcile')) },
    { to: '/audit', label: 'Audit and exports', show: inCompany && (can('audit.read') || can('export.bulk')) },
  ];
  const workspace: NavItem[] = [
    { to: '/', label: 'Companies', show: !inCompany && (me?.isOperator ?? false), end: true },
    { to: '/workspace/identity', label: 'Identity reviews', show: !inCompany && session.canControl('control.identity.review') },
    { to: '/workspace/grants', label: 'Support access', show: !inCompany && (session.canControl('control.grant.request') || session.canControl('control.grant.review')) },
    { to: '/workspace/operators', label: 'Operators', show: !inCompany && session.canControl('control.operator.manage') },
    { to: '/workspace/jobs', label: 'Connection health', show: !inCompany && session.canControl('control.jobs.manage') },
    { to: '/workspace/audit', label: 'Workspace audit', show: !inCompany && session.canControl('control.audit.read') },
  ];

  const initials = (me?.displayName ?? '')
    .split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join('') || '?';

  return (
    <>
      <a className="skip" href="#main">Skip to main content</a>
      <div className="app">
        <header className="rail" data-open={navOpen ? 'true' : 'false'}>
          <div className="rail-top">
            <Link className="brand" to="/">
              <span className="brand-mark" aria-hidden="true">IC</span>
              <span className="brand-text">
                <span className="brand-name"><span className="brand-ic">IC</span>Technology</span>
                <span className="brand-sub">Managed IT &amp; Microsoft 365</span>
              </span>
            </Link>
            <Button className="navtoggle btn-rail" small aria-expanded={navOpen} aria-controls="rail-panel" onClick={() => setNavOpen((open) => !open)}>Menu</Button>
          </div>
          <div className="rail-panel" id="rail-panel">
            <div className="rail-slot" ref={setRailSlot} />
            <div className="rail-company">
              <span className="dot" aria-hidden="true" />
              <span className="grow">
                <span className="name">{company ? (company.brandLogoText ?? company.name) : 'IC workspace'}</span>
                <span className="kind">{company ? 'Client portal' : 'All companies you administer'}</span>
              </span>
            </div>
            <nav id="site-nav" className="railnav" aria-label="Main">
              <NavGroup title={company ? company.name : 'IC workspace'} items={inCompany ? work : workspace} />
              <NavGroup title="Administration" items={manage} />
              <NavGroup title="You" items={[{ to: '/account', label: 'Account and sessions', show: true }]} />
            </nav>
            <div className="rail-foot">
              <Link to="/account" className="rail-who who">
                <span className="avatar" aria-hidden="true">{initials}</span>
                <span className="grow">
                  <span className="who-name">{me?.displayName ?? ''}</span>
                  <span className="who-sub">Your account</span>
                </span>
              </Link>
              <div className="rail-actions">
                {options > 1 ? <Button small className="btn-rail" onClick={() => setSwitching(true)}>Switch company</Button> : null}
                <Button small className="btn-rail" onClick={() => void session.signOut()}>Sign out</Button>
              </div>
            </div>
          </div>
        </header>
        <main className="content" id="main">
          <div className="contentbar">
            <span className="crumb">{company ? <>Working in <strong>{company.name}</strong></> : <>Working in the <strong>IC Technology workspace</strong></>}</span>
            {context && context.kind !== 'member' ? <span className="badge badge-warning">{context.kind === 'control' ? 'Configuring as IC Technology' : 'Support access'}</span> : null}
            <span className="bar-slot" ref={setBarSlot} />
          </div>
          <div className="main">
            <div className="inner stack">
              {session.idleWarning !== null ? (
                <Banner tone="warning" live>
                  <p>You will be signed out in about {Math.max(1, Math.ceil(session.idleWarning / 60))} minute(s) because the portal has not been used. <button type="button" className="link" onClick={() => void session.stayActive()}>Stay signed in</button></p>
                </Banner>
              ) : null}
              {company && company.state !== 'active' ? <Banner tone="warning"><p>This company is in <strong>{company.state}</strong> state. Requests cannot be raised until it is active.</p></Banner> : null}
              <ShellSlotsContext.Provider value={slots}>{children}</ShellSlotsContext.Provider>
            </div>
          </div>
        </main>
      </div>
      <CompanySwitcher open={switching} onClose={() => setSwitching(false)} />
      <Dialog open={session.stale} title="This tab is out of date" onClose={() => {}}>
        <p>The company or your access changed in another tab or window. To keep information from being saved against the wrong company, this tab has stopped.</p>
        <p>Anything typed here that was not yet saved has not been sent.</p>
        <div className="row row-end"><Button variant="primary" onClick={session.reloadTab}>Reload this tab</Button></div>
      </Dialog>
    </>
  );
}
