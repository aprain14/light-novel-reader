// Loaded before the stylesheet, as a plain script, so the right theme shows from the first frame.
(() => {
  const system = matchMedia('(prefers-color-scheme: dark)');
  // The same values as --page in style.css.
  const colours = { light: '#fcfdff', sepia: '#f6efdf', dark: '#161d2d', black: '#000000' };
  let choice = 'auto';

  function apply(theme) {
    choice = theme || 'auto';
    const resolved = choice === 'auto' ? (system.matches ? 'dark' : 'light') : choice;
    document.documentElement.dataset.theme = resolved;
    // Some iOS versions only notice a new tag, not a change to the old one.
    const old = document.querySelector('meta[name=theme-color]');
    const meta = old.cloneNode();
    meta.content = colours[resolved];
    old.replaceWith(meta);
    refreshStatusBar();
  }

  /** iOS 26 and later colour the area behind the clock from the fixed element at the top of the page,
      and keep that colour for as long as the same element is there. A fresh copy makes it look again. */
  function refreshStatusBar() {
    const strip = document.getElementById('status-strip');
    strip?.replaceWith(strip.cloneNode());
  }

  system.addEventListener('change', () => apply(choice));
  // A dimmed page behind a sheet can be picked up too, so look again once the sheet closes.
  document.addEventListener('close', refreshStatusBar, true);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatusBar(); });
  window.applyTheme = apply;
  let saved;
  try { saved = JSON.parse(localStorage.getItem('settings')); } catch { /* first run */ }
  apply(saved?.theme);
})();
