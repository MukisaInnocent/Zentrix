import { api } from '../core/api.js';
import { $ } from '../core/dom.js';
import { bindForm } from '../core/forms.js';

// Turns announcement emails off from the link in an email (/unsubscribe#t=...), without signing in. The token sits in
// the URL fragment; it is read once and removed from the address bar.
export function init() {
  const token = new URLSearchParams(location.hash.slice(1)).get('t');
  history.replaceState(null, '', location.pathname);
  const form = $('#unsubscribe-form');
  if (!token) {
    form.hidden = true;
    $('#unsubscribe-missing').hidden = false;
    return;
  }
  bindForm(form, async () => {
    await api.post(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`, {}, { noRedirect: true });
    form.hidden = true;
    $('#unsubscribe-done').hidden = false;
  });
}
