/**
 * AUTH-04 — account UI only. Until AUTH-05 this does not gate public gameplay,
 * change browser-local profiles, migrate historical results or alter Storage.
 */
import { PlayerAuthService, PlayerAuthError, parsePlayerAuthHash, accountPlayability } from './player-auth.js?v=auth05final1';

const TITLES = Object.freeze({
  login: 'Logowanie', register: 'Rejestracja', account: 'Twoje konto'
});

export class PlayerAuthUI {
  constructor({doc = globalThis.document, win = globalThis.window, service = new PlayerAuthService()} = {}) {
    this.doc = doc; this.win = win; this.service = service;
    this.entry = doc.getElementById('account-entry');
    this.backdrop = doc.getElementById('account-dialog-backdrop');
    this.dialog = doc.getElementById('account-dialog');
    this.heading = doc.getElementById('account-title');
    this.message = doc.getElementById('account-message');
    this.connectivity = doc.getElementById('account-connectivity');
    this.connectivityButton = doc.getElementById('account-connectivity-check');
    this.connectivityResult = doc.getElementById('account-connectivity-result');
    this.closeButton = doc.getElementById('account-close');
    this.panels = [...this.dialog.querySelectorAll('[data-account-panel]')];
    this.view = 'login'; this.opened = false; this.busy = false; this.previousFocus = null;
    this.bind();
  }

  bind() {
    this.entry.addEventListener('click', () => void this.open(this.service.session ? 'account' : 'login'));
    this.closeButton.addEventListener('click', () => this.close());
    this.connectivityButton?.addEventListener('click', () => void this.diagnoseRegistrationConnection());
    this.backdrop.addEventListener('click', event => {
      if (event.target === this.backdrop) this.close();
    });
    this.dialog.addEventListener('click', event => {
      const toggle = event.target.closest('[data-account-password-toggle]');
      if (toggle) {
        if (!this.busy) this.setPasswordVisibility(toggle,toggle.getAttribute('aria-pressed')!=='true');
        return;
      }
      const nav = event.target.closest('[data-account-view]');
      if (nav && !this.busy) this.show(nav.dataset.accountView);
    });
    this.dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); if (!this.busy) this.close(); return; }
      if (event.key !== 'Tab') return;
      const eligible = [...this.dialog.querySelectorAll('button:not([disabled]),input:not([disabled])')]
        .filter(element => element.getClientRects().length > 0);
      if (!eligible.length) { event.preventDefault(); return; }
      const first = eligible[0], last = eligible[eligible.length - 1];
      if (event.shiftKey && this.doc.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && this.doc.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    });
    const forms = [
      ['account-login-form', data => this.login(data)],
      ['account-register-form', data => this.register(data)]
    ];
    for (const [id, run] of forms) {
      const form = this.doc.getElementById(id);
      // Native constraint validation stops the submit event entirely. Without
      // this handler an old transport error can appear to be a dead button.
      form.addEventListener('invalid', event => {
        if (this.busy || form.querySelector('input:invalid') !== event.target) return;
        this.notice(this.invalidFieldMessage(event.target), 'error');
      }, true);
      form.addEventListener('input', () => {
        if (!this.busy && this.message.dataset.tone === 'error') this.notice('');
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (this.busy) return;
        const payload = Object.fromEntries(new FormData(event.currentTarget).entries());
        void this.act(() => run(payload), {
          pendingText: id === 'account-register-form' ? 'Tworzenie konta…' : 'Logowanie…'
        });
      });
    }
    this.doc.getElementById('account-signout').addEventListener('click', () => {
      if (this.busy) return;
      void this.act(async () => {
        await this.service.signOut();
        this.entry.classList.remove('is-signed-in');
        this.show('login');
        this.notice('Wylogowano.', 'success');
        this.win.dispatchEvent(new Event('aoh-account-changed'));
      });
    });
  }

  setPasswordVisibility(toggle,visible) {
    const input=this.doc.getElementById(toggle.dataset.accountPasswordToggle);
    if (!input || (input.name!=='password' && input.name!=='confirmPassword')) return;
    input.type=visible?'text':'password';
    toggle.setAttribute('aria-pressed',String(visible));
    const action=visible?'Ukryj hasło':'Pokaż hasło';
    toggle.setAttribute('aria-label',action);
    toggle.title=action;
  }

  maskPasswords() {
    for (const toggle of this.dialog.querySelectorAll('[data-account-password-toggle]')) {
      this.setPasswordVisibility(toggle,false);
    }
  }

  show(view, {preserveMessage = false} = {}) {
    if (!TITLES[view]) return;
    this.maskPasswords();
    this.view = view;
    this.heading.textContent = TITLES[view];
    for (const panel of this.panels) {
      const visible = panel.dataset.accountPanel === view;
      panel.hidden = !visible;
      panel.inert = !visible;
      panel.setAttribute('aria-hidden', String(!visible));
    }
    if (!preserveMessage) this.notice('');
    if (this.opened) this.win.requestAnimationFrame(() => {
      const first = this.dialog.querySelector('[data-account-panel]:not([hidden]) input');
      (first || this.dialog.querySelector('[data-account-panel]:not([hidden]) button') || this.closeButton).focus({preventScroll:true});
    });
  }

  notice(message, tone = 'neutral') {
    this.message.textContent = message;
    this.message.hidden = !message;
    this.message.dataset.tone = tone;
    this.resetConnectivityResult();
  }

  resetConnectivityResult() {
    if (this.connectivityResult) {
      this.connectivityResult.textContent = '';
      this.connectivityResult.hidden = true;
      delete this.connectivityResult.dataset.verdict;
    }
  }

  connectionDiagnosticMessage(result) {
    const describe = probe => probe.kind === 'OK' ? '405 OK'
      : probe.kind === 'TIMEOUT' ? 'timeout'
      : probe.kind === 'FETCH_FAILED' ? 'brak odpowiedzi'
      : `HTTP ${Number(probe.status) || 0}`;
    if (result.verdict === 'SIMPLE_FAILED') {
      return `Test podstawowy: ${describe(result.simple)}. Możliwa blokada sieci, VPN lub CORS przeglądarki.`;
    }
    if (result.verdict === 'PREFLIGHT_FAILED') {
      return `Test podstawowy: 405 OK. Test nagłówków: ${describe(result.preflight)}. Możliwa blokada preflight/CORS.`;
    }
    return 'Test podstawowy: 405 OK. Test nagłówków: 405 OK. Nie sprawdzano wysyłki rejestracji (POST).';
  }

  async diagnoseRegistrationConnection() {
    if (this.busy || this.view !== 'register' || !this.connectivity) return;
    this.busy = true;
    this.connectivityButton.disabled = true;
    this.connectivityButton.textContent = 'Sprawdzanie…';
    this.connectivityResult.hidden = false;
    this.connectivityResult.textContent = 'Sprawdzanie bez wysyłania danych formularza…';
    try {
      const result = await this.service.diagnoseRegistrationTransport();
      this.connectivityResult.textContent = this.connectionDiagnosticMessage(result);
      this.connectivityResult.dataset.verdict = result.verdict;
    } catch {
      // Never print raw fetch exceptions or request details in the public UI.
      this.connectivityResult.textContent = 'Nie udało się przeprowadzić testu połączenia.';
      this.connectivityResult.dataset.verdict = 'DIAGNOSTIC_ERROR';
    } finally {
      this.busy = false;
      this.connectivityButton.disabled = false;
      this.connectivityButton.textContent = 'Sprawdź połączenie';
    }
  }

  invalidFieldMessage(input) {
    const name = input?.name;
    if (name === 'password' || name === 'confirmPassword') {
      if (input.validity?.valueMissing) return name === 'confirmPassword' ? 'Powtórz hasło.' : 'Wpisz hasło.';
      return 'Hasło musi mieć co najmniej 12 znaków.';
    }
    if (name === 'email') return 'Podaj prawidłowy adres e-mail.';
    if (name === 'code') return 'Wpisz kod aktywacyjny.';
    if (name === 'playerName') return 'Wpisz nazwę gracza.';
    return 'Sprawdź zaznaczone pole.';
  }

  async open(view = 'login') {
    if (!this.opened) {
      this.previousFocus = this.doc.activeElement;
      this.backdrop.hidden = false; this.opened = true;
      this.doc.body.classList.add('is-account-dialog-open');
    }
    this.show(view);
    if (view === 'account') {
      await this.act(async () => this.loadAccount());
    }
  }

  close() {
    if (!this.opened || this.busy) return;
    this.backdrop.hidden = true; this.opened = false;
    this.doc.body.classList.remove('is-account-dialog-open');
    this.maskPasswords();
    // Never keep passwords or plaintext activation codes in a hidden form.
    for (const input of this.dialog.querySelectorAll('input')) {
      if (input.name === 'password' || input.name === 'confirmPassword' || input.name === 'code') input.value = '';
    }
    this.notice('');
    this.previousFocus?.focus?.({preventScroll:true});
  }

  async act(work, {pendingText = null} = {}) {
    if (this.busy) return;
    this.busy = true;
    this.notice('');
    const activeForm = this.panels.find(panel => panel.dataset.accountPanel === this.view);
    const submit = pendingText ? activeForm?.querySelector('button[type="submit"]') : null;
    const originalText = submit?.textContent;
    if (submit) {
      submit.textContent = pendingText;
      submit.setAttribute('aria-busy', 'true');
    }
    const controls = [...this.dialog.querySelectorAll('input, button')].filter(item => item !== this.closeButton);
    controls.forEach(control => { control.disabled = true; });
    try { await work(); }
    catch (error) {
      this.notice(error instanceof PlayerAuthError ? error.message : 'Nie udało się wykonać operacji.', 'error');
    } finally {
      this.busy = false;
      controls.forEach(control => { control.disabled = false; });
      if (submit) {
        submit.textContent = originalText;
        submit.removeAttribute('aria-busy');
      }
    }
  }

  async register(data) {
    if (this.service.session) throw new PlayerAuthError('ACCOUNT_EXISTS', 'Wyloguj się z bieżącego konta przed rejestracją kolejnego.');
    if (data.password !== data.confirmPassword) throw new PlayerAuthError('PASSWORD_MISMATCH', 'Hasła muszą być jednakowe.');
    await this.service.register({
      code:data.code, email:data.email, password:data.password, playerName:data.playerName
    });
    this.doc.getElementById('account-register-form').reset();
    // Registration is server-confirmed, no mailbox step and no SMTP required.
    // Keep the sign-in explicit, so the user controls when to create a session.
    this.doc.querySelector('#account-login-form [name="email"]').value = data.email.trim();
    this.show('login');
    this.notice('Konto zostało utworzone. Możesz się teraz zalogować.', 'success');
    this.win.dispatchEvent(new Event('aoh-account-changed'));
  }

  async login(data) {
    await this.service.signIn(data);
    this.entry.classList.add('is-signed-in');
    this.show('account');
    await this.loadAccount();
    this.win.dispatchEvent(new Event('aoh-account-changed'));
  }

  async loadAccount() {
    const info = await this.service.currentAccount();
    if (!info) { this.show('login'); return; }
    const label = this.doc.getElementById('account-profile-name');
    const address = this.doc.getElementById('account-profile-email');
    label.textContent = info.profile?.player_name || 'Konto bez profilu gracza';
    address.textContent = info.user.email;
    this.entry.classList.add('is-signed-in');
    const status = accountPlayability(info.profile);
    const license = this.doc.getElementById('account-license-status');
    if (license) {
      const until = info.profile?.license_expires_at;
      license.textContent = status === 'blocked' ? 'Konto zablokowane'
        : status === 'unregistered' ? 'Brak profilu gracza'
        : info.profile.license_kind === 'lifetime' ? 'Licencja Lifetime'
        : `Licencja do ${new Date(until).toLocaleString('pl-PL')}`;
    }
    if (status === 'blocked') this.notice('Konto jest zablokowane.', 'error');
    else if (status === 'expired') this.notice('Licencja wygasła.', 'error');
  }

  async handleRedirect() {
    const callback = parsePlayerAuthHash(this.win.location.hash);
    if (callback.kind === 'none') return;
    // Invitation code and OAuth/recovery tokens must not remain in URL/history.
    this.win.history.replaceState(this.win.history.state, '', this.win.location.pathname + this.win.location.search);
    if (callback.kind === 'register') {
      await this.open('register');
      this.doc.querySelector('#account-register-form [name="code"]').value = callback.code;
      if (this.service.session) this.notice('Jesteś zalogowany. Wyloguj się przed tworzeniem kolejnego konta.', 'error');
      return;
    }
    if (callback.kind === 'error' || callback.kind === 'unsupported') {
      await this.open('login'); this.notice('Link jest nieprawidłowy lub wygasł.', 'error');
    }
  }
}

export function bootstrapPlayerAuth() {
  if (typeof document === 'undefined' || !document.getElementById('account-dialog')) return null;
  const service = new PlayerAuthService();
  const ui = new PlayerAuthUI({service});
  void ui.handleRedirect();
  return ui;
}

export const playerAuthUI = bootstrapPlayerAuth();
