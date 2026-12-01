// =========================================================================
// LIAISON MYGES (via dashboard/myges.py)
// Le navigateur ne parle jamais directement à MyGES et ne reçoit jamais le
// jeton : il envoie l'identifiant et le mot de passe une seule fois au
// serveur du site, qui garde la session.
// =========================================================================

export class MygesError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function call(method, path, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(`/api/myges${path}`, {
      method,
      credentials: 'same-origin',
      signal: ctrl.signal,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-ESGI-Dashboard': '1' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!(res.headers.get('content-type') || '').includes('application/json')) throw new Error('pas de serveur');
    const data = await res.json();
    if (!res.ok) throw new MygesError(data.erreur || 'Erreur inconnue.', res.status);
    return data;
  } catch (e) {
    if (e instanceof MygesError) throw e;
    throw new MygesError('Le serveur du site ne répond pas.', 0);
  } finally {
    clearTimeout(timer);
  }
}

// Une seule session pour tout le site : le QG et le labo écoutent les mêmes
// changements, et les autres onglets sont prévenus.
const listeners = [];
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('esgi-myges') : null;
let session = null; // repère donné par le serveur (change à chaque connexion)
let epoch = 0; // ignore une réponse partie avant une connexion ou déconnexion
let known = false; // a-t-on déjà demandé au serveur ?

function setSession(value, tell = false) {
  epoch++;
  known = true;
  if (value !== session) {
    session = value;
    listeners.forEach((cb) => cb());
  }
  if (tell) channel?.postMessage('change');
}

export const myges = {
  /** Le serveur du site répond (sinon le sas affiche « liaison coupée ») */
  available: false,
  get connected() {
    return session !== null;
  },
  /** Repère de la session en cours (null : déconnecté) */
  get session() {
    return session;
  },
  /** cb() à chaque connexion, déconnexion ou changement de compte */
  onChange(cb) {
    listeners.push(cb);
  },

  async check() {
    const started = epoch;
    try {
      const s = await call('GET', '/etat');
      this.available = true;
      if (started === epoch) setSession(s.connecte === true ? s.session : null);
    } catch {
      // Serveur injoignable : on ne déconnecte pas l'élève pour autant
      this.available = false;
    }
  },

  async login(identifiant, motDePasse) {
    // Vérifié AVANT l'envoi : jamais de mot de passe en clair sur le réseau
    if (!window.isSecureContext) throw new MygesError('Connexion impossible : ce site n’est pas en HTTPS.', 403);
    const s = await call('POST', '/connexion', { identifiant, mot_de_passe: motDePasse });
    this.available = true;
    setSession(s.session, true);
  },

  async logout() {
    await call('POST', '/deconnexion', {});
    setSession(null, true);
  },

  async get(path) {
    const started = epoch;
    try {
      return await call('GET', path);
    } catch (e) {
      if (e.status === 401 && started === epoch) setSession(null, true);
      throw e;
    }
  },

  /** Semaine (lundi AAAA-MM-JJ) : [{ day, slots: [{ start, end, title, place, kind }] }] */
  schedule(week) {
    return this.get(`/emploi-du-temps?semaine=${encodeURIComponent(week)}`);
  },
  /** Notes : [{ module, prof, periode, coef, ects, controles: [12.5, null], examen }] (null : pas de note) */
  grades() {
    return this.get('/notes');
  },
  /** Cours de l'année : [{ id, nom, prof, periode, documents }] */
  courses() {
    return this.get('/supports');
  },
  /** Supports d'un cours : [{ nom, url }] (url = null : pas téléchargeable) */
  files(courseId) {
    return this.get(`/supports/${encodeURIComponent(courseId)}`);
  },
  /** Documents annuels : [{ nom, categorie, date (AAAA-MM-JJ ou null), url }] */
  annualDocuments() {
    return this.get('/documents-annuels');
  }
};

// Connexion ou déconnexion dans un autre onglet, ou retour sur cet onglet
channel?.addEventListener('message', () => known && myges.check());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && known) myges.check();
});
