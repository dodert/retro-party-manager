// Small enhancements. Without JavaScript the site still works, except copying and confirmations.

document.addEventListener('submit', (event) => {
  const form = event.target;
  if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) {
    event.preventDefault();
    return;
  }
  // Avoids registering the same result twice with a double tap.
  // Deferred because a disabled button would not send its own value.
  setTimeout(() => form.querySelectorAll('button').forEach((button) => { button.disabled = true; }));
});

// The browser may restore a page with its buttons still disabled when going back.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    button.textContent = button.dataset.copied;
  } catch {
    // Browsers only allow the clipboard over HTTPS.
    button.textContent = button.dataset.copyFailed;
  }
  setTimeout(() => { button.textContent = label; }, 2000);
});

document.querySelectorAll('[data-select]').forEach((input) => {
  input.addEventListener('focus', () => input.select());
});

document.querySelectorAll('[data-preview]').forEach((input) => {
  const image = document.createElement('img');
  image.className = 'photo';
  image.alt = input.dataset.preview;
  input.addEventListener('change', () => {
    URL.revokeObjectURL(image.src);
    const [file] = input.files;
    if (!file) return image.remove();
    image.src = URL.createObjectURL(file);
    input.after(image);
  });
});

document.querySelectorAll('[data-game-type]').forEach((fieldset) => {
  const maxPlayers = fieldset.form.querySelector('[data-position-only]');
  const update = () => { maxPlayers.hidden = fieldset.form.elements.type.value !== 'position'; };
  fieldset.addEventListener('change', update);
  update();
});
