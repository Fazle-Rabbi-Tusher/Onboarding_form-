// Places in the signed-in frame that a page may fill. The guided request form uses them to
// put its numbered steps in the dark rail and its step count in the bar above the page, the
// way the IC Technology onboarding site does, in place of the usual navigation.
import { createContext, useContext } from 'react';

export interface ShellSlots {
  /** Element inside the rail. While it has content the main navigation is hidden. */
  rail: HTMLElement | null;
  /** Element at the end of the bar above the page. */
  bar: HTMLElement | null;
  /** Closes the rail when it is shown as a menu on a small screen. */
  closeMenu(): void;
}

const NONE: ShellSlots = { rail: null, bar: null, closeMenu: () => {} };

export const ShellSlotsContext = createContext<ShellSlots>(NONE);

export function useShellSlots(): ShellSlots {
  return useContext(ShellSlotsContext);
}
