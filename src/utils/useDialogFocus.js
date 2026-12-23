import { useEffect, useRef } from 'react';

// Focus handling for a modal dialog: when it opens, move keyboard focus into it
// (so Tab and screen readers start inside the dialog, not behind the overlay),
// and when it closes, give focus back to whatever opened it.
//
// Usage: const ref = useDialogFocus(isOpen);  <div ref={ref} tabIndex={-1} role="dialog" …>
export function useDialogFocus(isOpen) {
  const ref = useRef(null);
  useEffect(() => {
    if (!isOpen) return undefined;
    const opener = document.activeElement;
    ref.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && document.contains(opener)) opener.focus();
    };
  }, [isOpen]);
  return ref;
}
