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

// The page changes while the person is in another app.
document.querySelectorAll('[data-reload-on-return]').forEach((link) => {
  link.addEventListener('click', () => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') window.location.reload();
    });
  });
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

document.querySelectorAll('[data-party-status]').forEach((fieldset) => {
  const labels = fieldset.form.querySelectorAll('[data-voting-only]');
  const update = () => {
    const isVoting = fieldset.form.elements.status.value === 'voting';
    labels.forEach((label) => {
      const input = label.querySelector('input');
      label.hidden = !isVoting;
      input.disabled = !isVoting;
      input.required = isVoting;
    });
  };
  fieldset.addEventListener('change', update);
  window.addEventListener('pageshow', update);
  update();
});

// Voting: the games voted go first, in order, and buttons replace the lists of positions.
document.querySelectorAll('[data-ballot]').forEach((ballot) => {
  const items = [...ballot.children];
  const selectOf = (item) => item.querySelector('select');
  const button = (item, move) => item.querySelector(`[data-move="${move}"]`);
  let voted = [];

  const show = () => {
    ballot.append(...voted, ...items.filter((item) => !voted.includes(item)));
    items.forEach((item) => {
      const index = voted.indexOf(item);
      const isVoted = index >= 0;
      selectOf(item).value = isVoted ? index + 1 : '';
      item.classList.toggle('is-voted', isVoted);
      const position = item.querySelector('[data-position]');
      position.hidden = !isVoted;
      position.textContent = index + 1;
      button(item, 'add').hidden = isVoted;
      ['up', 'down', 'remove'].forEach((move) => { button(item, move).hidden = !isVoted; });
      button(item, 'up').disabled = index === 0;
      button(item, 'down').disabled = index === voted.length - 1;
    });
  };
  const read = () => {
    voted = items.filter((item) => selectOf(item).value).sort((a, b) => selectOf(a).value - selectOf(b).value);
    show();
  };

  ballot.addEventListener('click', (event) => {
    const { move } = event.target.closest('[data-move]')?.dataset ?? {};
    if (!move) return;
    const item = event.target.closest('li');
    const index = voted.indexOf(item);
    if (index >= 0) voted.splice(index, 1);
    if (move === 'add') voted.push(item);
    if (move === 'up') voted.splice(index - 1, 0, item);
    if (move === 'down') voted.splice(index + 1, 0, item);
    show();
    // Moving an element loses the focus, and its button may no longer be available.
    [move, 'up', 'down', 'add'].map((name) => button(item, name)).find((b) => !b.hidden && !b.disabled)?.focus({ preventScroll: true });
  });

  items.forEach((item) => {
    selectOf(item).hidden = true;
    item.querySelector('.ballot-actions').hidden = false;
  });
  window.addEventListener('pageshow', read);
  read();
});

// Lists where at least one option must be ticked. The disabled ones are ticked for good.
document.querySelectorAll('[data-need-one]').forEach((fieldset) => {
  const inputs = [...fieldset.querySelectorAll('input')];
  const target = inputs.find((input) => !input.disabled);
  const update = () => target?.setCustomValidity(inputs.some((input) => input.checked) ? '' : fieldset.dataset.needOne);
  fieldset.addEventListener('change', update);
  window.addEventListener('pageshow', update);
  update();
});

// Choosing the rivals of a match: no more than its game allows, and at least one in a new match.
document.querySelectorAll('[data-rivals]').forEach((fieldset) => {
  const { form } = fieldset;
  const max = Number(fieldset.dataset.max);
  const inputs = [...fieldset.querySelectorAll('input:not([type="hidden"])')];
  const counter = fieldset.querySelector('[data-count]');
  if (!inputs.length) return;

  const update = () => {
    // In the admin, the player of the result is chosen in the same form and is not their own rival.
    const playerId = form.elements.playerId?.value;
    inputs.forEach((input) => {
      const isPlayer = input.value === playerId;
      if (isPlayer) input.checked = false;
      input.closest('label').hidden = isPlayer;
    });

    const chosen = inputs.filter((input) => input.checked).length;
    const isFull = chosen >= max;
    if (counter) {
      inputs.forEach((input) => { input.disabled = isFull && !input.checked; });
      counter.hidden = false;
      counter.textContent = counter.dataset.count.replace('{chosen}', chosen) + (isFull ? ` ${counter.dataset.full}` : '');
    }

    // The message goes on a visible option, and never while the list itself is hidden.
    const isNeeded = form.querySelector('[data-picks-rivals]:checked')?.value === 'new' && !chosen;
    const target = inputs.find((input) => !input.closest('label').hidden);
    inputs.forEach((input) => input.setCustomValidity(isNeeded && input === target ? fieldset.dataset.missing : ''));
  };
  form.addEventListener('change', update);
  // Browsers restore the chosen options after this script has run.
  window.addEventListener('pageshow', update);
  update();
});
