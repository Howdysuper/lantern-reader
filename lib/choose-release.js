// Loaded only when the worker has a newer release than the one the listener chose.
(() => {
  const sw = navigator.serviceWorker, banner = document.getElementById('update');
  const button = document.getElementById('updatenow');
  banner.hidden = false;
  button.textContent = 'Update app';
  // Older installed pages only have a banner behind the settings panel.
  // Show a second, explicit action here even before they accept this release.
  const check = document.getElementById('check');
  let apply = document.getElementById('applyupdate');
  if (!apply) {
    apply = document.createElement('button');
    apply.className = 'solid'; apply.id = 'applyupdate'; apply.textContent = 'Update app';
    check.after(apply);
  }
  const note = document.getElementById('checknote');
  const show = () => {
    const message = 'Update ready. Your books and place will be kept.';
    if (note) { note.parentElement.hidden = false; note.textContent = message; }
    apply.hidden = false;
  };
  show();
  apply.addEventListener('click', (e) => { e.stopImmediatePropagation(); button.click(); }, true);
  check.addEventListener('click', (e) => {
    e.stopImmediatePropagation();
    show(); apply.scrollIntoView({block:'nearest'});
  }, true);
  let requested = false;
  sw.addEventListener('message', ({ data }) => {
    if (!requested) return;
    if (data === 'release-applied') location.reload();
    if (data === 'close-other-readers') {
      requested = false;
      const message = 'Close other Lantern Reader windows before updating.';
      banner.querySelector('span').textContent = message;
      if (note) note.textContent = message;
      else { const toast = document.getElementById('toast'); toast.textContent = message; toast.hidden = false; setTimeout(() => { if (toast.textContent === message) toast.hidden = true; }, 7000); }
    }
  });
  button.addEventListener('click', async (e) => {
    e.stopImmediatePropagation();
    if (requested) return;
    requested = true;
    const r = await sw.ready;
    (r.waiting || r.active).postMessage('apply-release');
  }, true);
})();
