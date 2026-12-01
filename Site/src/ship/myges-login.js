import './myges-login.css';
import { myges } from './data/myges.js';
import { sfx } from './audio.js';

// =========================================================================
// SAS DE CONNEXION MYGES (QG et laboratoire)
// Une carte d'accès holographique à gauche, les identifiants à droite. À la
// validation la carte est scannée, puis l'accès est autorisé ou refusé.
// Fenêtre <dialog> : clavier, Échap et lecteurs d'écran gérés par le
// navigateur. Le mot de passe n'est ni gardé ni affiché (voir data/myges.js).
// =========================================================================

const STATES = {
  ready: ['EN ATTENTE', 'Identifie-toi avec ton compte MyGES'],
  scan: ['ANALYSE…', 'Vérification auprès de MyGES'],
  ok: ['ACCÈS AUTORISÉ', 'Connecté dans tout le vaisseau'],
  no: ['ACCÈS REFUSÉ', 'Vérifie ton identifiant et ton mot de passe'],
  off: ['LIAISON COUPÉE', 'Le serveur du site n’est pas lancé']
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** onConnected() : appelé une fois l'accès autorisé ; say(texte, humeur) : NOVA */
export function createMygesLogin({ root, onConnected, say }) {
  const el = document.createElement('dialog');
  el.className = 'mgl';
  el.setAttribute('aria-labelledby', 'mgl-title');
  el.innerHTML = `
    <div class="mgl-box">
      <span class="mgl-corner tl"></span><span class="mgl-corner tr"></span>
      <span class="mgl-corner bl"></span><span class="mgl-corner br"></span>
      <button type="button" class="mgl-close" aria-label="Fermer">✕</button>
      <div class="mgl-card" aria-hidden="true">
        <div class="mgl-card-in">
          <div class="mgl-card-top"><img src="${import.meta.env.BASE_URL}logo.png" alt="" width="34" height="34" /><span>ESGI · REIMS<b>CARTE D’ACCÈS</b></span></div>
          <div class="mgl-face">
            <svg viewBox="0 0 120 120">
              <circle class="ring r1" cx="60" cy="60" r="55" /><circle class="ring r2" cx="60" cy="60" r="48" />
              <g class="who"><circle cx="60" cy="48" r="16" /><path d="M28 98c3-21 16-31 32-31s29 10 32 31" /></g>
              <path class="tick" d="M36 62l17 17 33-37" /><path class="cross" d="M40 40l40 40M80 40l-40 40" />
            </svg>
          </div>
          <div class="mgl-name">IDENTIFIANT</div>
          <div class="mgl-bars"></div>
          <div class="mgl-scan"></div>
        </div>
      </div>
      <form class="mgl-form">
        <span class="mgl-kicker">SAS DE SÉCURITÉ // MYGES</span>
        <h2 id="mgl-title">CONNEXION MYGES</h2>
        <div class="mgl-state" role="status"><i></i><span><b></b><small></small></span></div>
        <label class="mgl-field"><span>IDENTIFIANT</span>
          <input name="identifiant" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="100" required /></label>
        <label class="mgl-field"><span>MOT DE PASSE</span>
          <input name="mot_de_passe" type="password" autocomplete="current-password" maxlength="200" required />
          <button type="button" class="mgl-eye" aria-label="Afficher le mot de passe" aria-pressed="false">👁</button></label>
        <button type="submit" class="mgl-go"><span>SE CONNECTER</span></button>
        <button type="button" class="mgl-later">Plus tard, voir la démonstration</button>
        <p class="mgl-note">🔒 Ton mot de passe sert une seule fois, pour demander l’accès à MyGES. Il n’est jamais enregistré.</p>
      </form>
    </div>`;
  root.appendChild(el);

  const form = el.querySelector('form');
  const { identifiant, mot_de_passe: pass } = form.elements;
  const go = el.querySelector('.mgl-go');
  const goText = go.querySelector('span');
  const eye = el.querySelector('.mgl-eye');
  const nameEl = el.querySelector('.mgl-name');
  const stateB = el.querySelector('.mgl-state b');
  const stateS = el.querySelector('.mgl-state small');
  // Code-barres de la carte
  el.querySelector('.mgl-bars').innerHTML = Array.from({ length: 34 }, (_, i) => `<i style="flex:${1 + ((i * 7) % 4)}"></i>`).join('');
  let busy = false;

  function setState(state, detail) {
    el.dataset.state = state;
    stateB.textContent = STATES[state][0];
    stateS.textContent = detail || STATES[state][1];
    const off = state === 'off';
    identifiant.disabled = pass.disabled = eye.disabled = off || busy;
    go.disabled = busy;
    goText.textContent = off ? 'RÉESSAYER LA LIAISON' : busy ? 'CONNEXION…' : 'SE CONNECTER';
  }
  function showPass(on) {
    pass.type = on ? 'text' : 'password';
    eye.setAttribute('aria-pressed', String(on));
    eye.setAttribute('aria-label', on ? 'Cacher le mot de passe' : 'Afficher le mot de passe');
  }
  function reset() {
    pass.value = '';
    showPass(false);
  }

  async function checkLink() {
    await myges.check();
    setState(myges.available ? 'ready' : 'off');
    return myges.available;
  }

  async function open() {
    if (el.open || myges.connected) return;
    reset();
    setState(myges.available ? 'ready' : 'off');
    el.showModal();
    sfx.portal();
    (myges.available ? identifiant.value ? pass : identifiant : go).focus();
    if (!myges.available) retryLink();
  }
  // Liaison coupée : on réessaie tout seul tant que le sas est ouvert
  let retry = null;
  async function retryLink() {
    clearTimeout(retry);
    await myges.check();
    if (!el.open || busy || el.dataset.state !== 'off') return;
    if (myges.connected) close();
    else if (myges.available) {
      setState('ready');
      (identifiant.value ? pass : identifiant).focus();
    } else retry = setTimeout(retryLink, 3000);
  }
  function close() {
    clearTimeout(retry);
    if (el.open) el.close();
  }

  // Connecté depuis un autre onglet : le sas n'a plus lieu d'être
  myges.onChange(() => {
    if (myges.connected && !busy && el.dataset.state !== 'ok') close();
  });

  eye.addEventListener('click', () => {
    showPass(pass.type === 'password');
    pass.focus();
  });
  identifiant.addEventListener('input', () => {
    nameEl.textContent = identifiant.value.trim() || 'IDENTIFIANT';
  });
  el.querySelector('.mgl-close').addEventListener('click', close);
  el.querySelector('.mgl-later').addEventListener('click', close);
  // Clic à côté de la fenêtre
  el.addEventListener('pointerdown', (e) => {
    if (e.target === el) close();
  });
  el.addEventListener('close', reset);
  // Les raccourcis du vaisseau (et « holo ») ne réagissent pas pendant la saisie
  el.addEventListener('keydown', (e) => e.stopPropagation());

  form.noValidate = true; // en « liaison coupée », le bouton sert à réessayer
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    if (el.dataset.state === 'off') {
      sfx.click();
      if (await checkLink()) identifiant.focus();
      else say('Toujours pas de liaison avec le serveur… 📡', 'sad');
      return;
    }
    if (!identifiant.value.trim() || !pass.value) {
      setState('no', 'Remplis l’identifiant et le mot de passe');
      (identifiant.value.trim() ? pass : identifiant).focus();
      return;
    }
    const secret = pass.value;
    reset(); // le mot de passe ne reste pas dans la page
    busy = true;
    setState('scan');
    sfx.whoosh(1);
    try {
      // Le scan reste visible au moins un instant, même si MyGES est rapide
      const [result] = await Promise.allSettled([myges.login(identifiant.value.trim(), secret), wait(1100)]);
      if (result.status === 'rejected') throw result.reason;
      busy = false;
      setState('ok');
      go.disabled = true;
      sfx.confirm();
      onConnected();
      await wait(1300);
      go.disabled = false;
      close();
    } catch (err) {
      busy = false;
      setState(err.status === 0 ? 'off' : 'no', err.message);
      if (err.status === 0) retryLink();
      sfx.hurt();
      say(err.status === 0 ? 'La liaison est coupée… 📡' : 'Hmm, l’accès est refusé… 😕', 'sad');
      if (err.status !== 0) pass.focus();
    }
  });

  return { open, close };
}
