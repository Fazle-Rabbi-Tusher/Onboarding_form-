// The signed-in frame: who you are, your company, and navigation. Hiding a link is a
// convenience only; the server checks every call.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router';
import { logoUrl } from '../lib/format.ts';
import { useSession } from '../lib/session.tsx';
import { Button } from '../ui/index.tsx';
import { ShellSlotsContext, type ShellSlots } from './slots.tsx';

export function Shell({ children }: { children: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  // Filled by the guided request form; see slots.tsx.
  const [railSlot, setRailSlot] = useState<HTMLElement | null>(null);
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const slots = useMemo<ShellSlots>(() => ({ rail: railSlot, bar: barSlot, closeMenu: () => setNavOpen(false) }), [railSlot, barSlot]);
  const me = session.me;
  const staff = me?.staff ?? false;
  const place = staff ? 'IC Technology' : (me?.company?.name ?? '');

  // Move focus to the page heading on navigation so screen-reader users hear the new page.
  useEffect(() => {
    setNavOpen(false);
    const heading = document.getElementById('page-title');
    if (heading && document.activeElement === document.body) heading.focus();
  }, [location.pathname]);

  const items = staff
    ? [{ to: '/', label: 'Companies', end: true }, { to: '/requests', label: 'All requests' }]
    : [{ to: '/', label: 'Dashboard', end: true }, { to: '/requests', label: 'Requests' }, { to: '/licences', label: 'Licences' }];
  const initials = (me?.email ?? '?').charAt(0).toUpperCase();

  return (
    <>
      <a className="skip" href="#main">Skip to main content</a>
      <div className="app">
        <header className="rail" data-open={navOpen ? 'true' : 'false'}>
          <div className="rail-top">
            {me?.company?.logoVersion ? (
              // A client sees their own company's logo; IC Technology stays as the small print.
              <Link className="brand brand-client" to="/">
                <span className="brand-logo"><img src={logoUrl(me.company.id, me.company.logoVersion)} alt={`${me.company.name} home`} /></span>
                <span className="brand-sub">Client portal by IC Technology</span>
              </Link>
            ) : (
              <Link className="brand" to="/">
                <span className="brand-mark" aria-hidden="true">IC</span>
                <span className="brand-text">
                  <span className="brand-name"><span className="brand-ic">IC</span>Technology</span>
                  <span className="brand-sub">Managed IT &amp; Microsoft 365</span>
                </span>
              </Link>
            )}
            <Button className="navtoggle btn-rail" small aria-expanded={navOpen} aria-controls="rail-panel" onClick={() => setNavOpen((open) => !open)}>Menu</Button>
          </div>
          <div className="rail-panel" id="rail-panel">
            <div className="rail-slot" ref={setRailSlot} />
            <div className="rail-company">
              <span className="dot" aria-hidden="true" />
              <span className="grow">
                <span className="name">{place}</span>
                <span className="kind">{staff ? 'Staff: all client companies' : 'Client portal'}</span>
              </span>
            </div>
            <nav id="site-nav" className="railnav" aria-label="Main">
              <h2>{place}</h2>
              <ul>
                {items.map((item) => <li key={item.to}><NavLink to={item.to} end={item.end}>{item.label}</NavLink></li>)}
              </ul>
            </nav>
            <div className="rail-foot">
              <div className="rail-who who">
                <span className="avatar" aria-hidden="true">{initials}</span>
                <span className="grow">
                  <span className="who-name">{me?.email ?? ''}</span>
                  <span className="who-sub">Signed in</span>
                </span>
              </div>
              <div className="rail-actions">
                <Button small className="btn-rail" onClick={() => void session.signOut()}>Sign out</Button>
              </div>
            </div>
          </div>
        </header>
        <main className="content" id="main">
          <div className="contentbar">
            <span className="crumb">{staff ? <>Signed in as <strong>IC Technology</strong> staff</> : <>Working in <strong>{place}</strong></>}</span>
            <span className="bar-slot" ref={setBarSlot} />
          </div>
          <div className="main">
            <div className="inner stack">
              <ShellSlotsContext.Provider value={slots}>{children}</ShellSlotsContext.Provider>
            </div>
          </div>
        </main>
      </div>
    </>
  );
}
