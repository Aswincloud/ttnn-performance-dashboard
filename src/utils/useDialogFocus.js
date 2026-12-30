import { useEffect, useRef } from 'react';

// What Tab can land on inside a dialog.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Focus handling for a modal dialog:
//   - when it opens, move keyboard focus into it (so Tab and screen readers
//     start inside the dialog, not behind the overlay);
//   - while it is open, keep Tab / Shift+Tab inside it. The dialogs are
//     `aria-modal`, which tells assistive tech the page behind is inert, but
//     the browser still tabbed straight out into the (dimmed, covered) page;
//   - when it closes, give focus back to whatever opened it.
//
// Usage: const ref = useDialogFocus(isOpen);  <div ref={ref} tabIndex={-1} role="dialog" …>
export function useDialogFocus(isOpen) {
  const ref = useRef(null);
  useEffect(() => {
    if (!isOpen) return undefined;
    const opener = document.activeElement;
    ref.current?.focus();

    const onKeyDown = (event) => {
      const dialog = ref.current;
      if (event.key !== 'Tab' || !dialog) return;
      // Visible, tabbable elements, in DOM order.
      const items = [...dialog.querySelectorAll(FOCUSABLE)].filter(
        (el) => el.getClientRects().length > 0
      );
      if (items.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const outside = !dialog.contains(active);
      if (event.shiftKey) {
        if (outside || active === first || active === dialog) {
          event.preventDefault();
          last.focus();
        }
      } else if (outside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener instanceof HTMLElement && document.contains(opener)) opener.focus();
    };
  }, [isOpen]);
  return ref;
}
