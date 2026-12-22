// Loaded before the stylesheet, as a plain script, so the right theme shows from the first frame.
(() => {
  const system = matchMedia('(prefers-color-scheme: dark)');
  let choice = 'auto';
  function apply(theme) {
    choice = theme || 'auto';
    const resolved = choice === 'auto' ? (system.matches ? 'dark' : 'light') : choice;
    document.documentElement.dataset.theme = resolved;
    const colour = { light: '#f4f6f5', sepia: '#efe6d2', dark: '#171c1b', black: '#000000' }[resolved];
    document.querySelector('meta[name=theme-color]').content = colour;
  }
  system.addEventListener('change', () => apply(choice));
  window.applyTheme = apply;
  let saved;
  try { saved = JSON.parse(localStorage.getItem('settings')); } catch { /* first run */ }
  apply(saved?.theme);
})();
