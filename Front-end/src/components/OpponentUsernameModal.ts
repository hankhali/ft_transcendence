// OpponentUsernameModal.ts
// Premium glassmorphism modal for 1v1 opponent username entry

import { languageManager } from '../translations';

export function showOpponentUsernameModal(onSubmit: (username: string) => void, onClose?: () => void) {
  const t = languageManager.getTranslations();
  // Remove any existing modal
  let oldModal = document.getElementById('username-modal');
  if (oldModal) oldModal.remove();

  // Modal overlay
  const overlay = document.createElement('div');
  overlay.id = 'username-modal';
  overlay.className = 'modal-overlay opponent-modal-overlay';

  // Modal content (styled in styles/polish.css)
  const modal = document.createElement('div');
  modal.className = 'modal-content opponent-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'opponent-modal-title');

  modal.innerHTML = `
    <button type="button" class="opponent-modal-close" id="close-username-modal" aria-label="Close">&times;</button>
    <h3 class="opponent-modal-title" id="opponent-modal-title">${t.games.oneVsOne.usernameModal.title}</h3>
    <input type="text" id="opponent-username-input" class="opponent-modal-input" placeholder="${t.games.oneVsOne.usernameModal.placeholder}" autocomplete="off">
    <button type="button" id="submit-username-btn" class="opponent-modal-submit">${t.games.oneVsOne.usernameModal.startMatch}</button>
    <div id="username-error" class="opponent-modal-error" role="alert" style="display:none;"></div>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // Event listeners
  const input = modal.querySelector('#opponent-username-input') as HTMLInputElement;
  const submitBtn = modal.querySelector('#submit-username-btn') as HTMLButtonElement;
  const errorDiv = modal.querySelector('#username-error') as HTMLElement;
  const closeBtn = modal.querySelector('#close-username-modal') as HTMLElement;

  submitBtn.onclick = () => {
    const username = input.value.trim();
    if (!username) {
      errorDiv.textContent = 'You must enter a valid username for your opponent!';
      errorDiv.style.display = 'block';
      return;
    }
    errorDiv.style.display = 'none';
    document.body.removeChild(overlay);
    onSubmit(username);
  };

  closeBtn.onclick = () => {
    document.body.removeChild(overlay);
    if (onClose) onClose();
  };

  input.onkeydown = (e) => {
    if (e.key === 'Enter') submitBtn.click();
  };

  input.focus();
}
