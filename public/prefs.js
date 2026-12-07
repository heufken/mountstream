(function () {
  'use strict';

  let current = {};
  let pending = Promise.resolve();

  function apply(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    const keys = Object.keys(prefs);
    if (keys.length === Object.keys(current).length && keys.every((key) => current[key] === prefs[key])) return;
    current = prefs;
    window.dispatchEvent(new CustomEvent('archive:prefs', { detail: current }));
  }

  function save(patch) {
    const request = pending.then(async () => {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefs: patch }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save preferences.');
      apply(data.prefs);
    });
    pending = request.catch(() => {});
    return request;
  }

  window.addEventListener('archive:status', (event) => apply(event.detail.prefs));
  window.ArchivePrefs = { apply, get: () => current, save };
})();
