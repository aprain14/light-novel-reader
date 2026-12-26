export const $ = id => document.getElementById(id);

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => {
    const box = dialog.getBoundingClientRect();
    const outside = event.target === dialog && (event.clientY < box.top || event.clientY > box.bottom || event.clientX < box.left || event.clientX > box.right);
    if (outside || event.target.closest('[data-close]')) dialog.close();
  });
}

let toastTimer;
/** Shows a short message. With an action, it stays until tapped, or for `action.seconds`. */
export function toast(message, action) {
  const [label, button] = $('toast').children;
  clearTimeout(toastTimer);
  label.textContent = message;
  button.hidden = !action;
  if (action) {
    button.textContent = action.label;
    button.onclick = () => { $('toast').hidden = true; action.run(); };
  }
  const seconds = action ? action.seconds : 3.5;
  if (seconds) toastTimer = setTimeout(() => { $('toast').hidden = true; }, seconds * 1000);
  $('toast').hidden = false;
}

/** Asks a question. Resolves to the chosen value, or null if dismissed. `facts` is an optional list of [name, value]. */
export function ask(title, body, choices, facts = []) {
  const dialog = $('ask');
  $('ask-h').textContent = title;
  $('ask-body').textContent = body;
  $('ask-facts').hidden = !facts.length;
  $('ask-facts').replaceChildren(...facts.map(([name, value]) => {
    const row = document.createElement('div');
    row.append(document.createElement('dt'), document.createElement('dd'));
    row.children[0].textContent = name;
    row.children[1].textContent = value;
    return row;
  }));
  return new Promise(resolve => {
    let answer = null;
    $('ask-actions').replaceChildren(...choices.map(({ label, value, primary }) => {
      const button = document.createElement('button');
      button.className = `btn wide${primary ? ' primary' : ''}`;
      button.textContent = label;
      button.onclick = () => { answer = value; dialog.close(); };
      return button;
    }));
    dialog.addEventListener('close', () => resolve(answer), { once: true });
    dialog.showModal();
  });
}

/** Hands a file to the iPhone share sheet, or downloads it where sharing isn't available. */
export async function giveFile(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (err.name === 'NotAllowedError') {
        // iOS only shares straight after a tap, and preparing the file took too long.
        const go = await ask('Your file is ready', file.name, [{ label: 'Save file', value: true, primary: true }]);
        if (go) await navigator.share({ files: [file] }).catch(() => {});
        return;
      }
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/* Drop-down menus. The iPhone's own picker ignores taps while it slides away, so these open and
   close at once, and tapping another menu while one is open goes straight to it. */
let openPicker = null;
let swallowClick = false;

function closePicker() {
  if (!openPicker) return;
  openPicker.querySelector('.options').hidden = true;
  openPicker.querySelector('.picked').setAttribute('aria-expanded', 'false');
  openPicker = null;
}

/** Sets up one menu. Returns a function that shows a value as chosen. */
export function setupPicker(id, onPick) {
  const picker = $(id);
  const now = picker.querySelector('.picked');
  const options = [...picker.querySelectorAll('.options button')];
  now.onclick = () => {
    const wasOpen = openPicker === picker;
    closePicker();
    if (wasOpen) return;
    openPicker = picker;
    picker.querySelector('.options').hidden = false;
    now.setAttribute('aria-expanded', 'true');
    options.find(o => o.ariaChecked === 'true')?.focus({ preventScroll: true });
  };
  for (const option of options) {
    option.onclick = () => {
      closePicker();
      now.focus({ preventScroll: true });
      onPick(option.value);
    };
  }
  picker.addEventListener('keydown', event => {
    if (openPicker !== picker) return;
    if (event.key === 'Escape') { closePicker(); now.focus(); }
    const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!by) return;
    event.preventDefault();
    options.at((options.indexOf(document.activeElement) + by) % options.length).focus();
  });
  return value => {
    for (const option of options) option.setAttribute('aria-checked', option.value === value);
    now.textContent = options.find(o => o.value === value)?.textContent || '';
  };
}

// Tapping elsewhere closes the menu, without also opening the book under your finger.
document.addEventListener('pointerdown', event => {
  swallowClick = Boolean(openPicker) && !event.target.closest('.picker');
  if (swallowClick) closePicker();
}, true);
document.addEventListener('click', event => {
  if (!swallowClick) return;
  swallowClick = false;
  event.preventDefault();
  event.stopPropagation();
}, true);
