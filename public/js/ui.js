export const $ = id => document.getElementById(id);

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => {
    const box = dialog.getBoundingClientRect();
    const outside = event.target === dialog && (event.clientY < box.top || event.clientX < box.left || event.clientX > box.right);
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

/** Asks a question. Resolves to the chosen value, or null if dismissed. */
export function ask(title, body, choices) {
  const dialog = $('ask');
  $('ask-h').textContent = title;
  $('ask-body').textContent = body;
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
