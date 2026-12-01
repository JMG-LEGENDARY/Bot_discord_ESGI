import { myges } from './data/myges.js';
import { createMygesLogin } from './myges-login.js';
import { esc } from '../api.js';

// =========================================================================
// MYGES : bouton de connexion (le même au QG et au labo), et mise en page
// des notes, des supports de cours et des documents annuels (lab.js)
// =========================================================================

// ---- Mise en page des notes et des supports ----
const fr = (n) => n.toLocaleString('fr-FR', { maximumFractionDigits: 2 });
const two = (n) => (n === null ? '' : n.toFixed(2)); // coef et ECTS comme sur MyGES : 2.00
const cell = (n) => `<td class="n ${n === null ? '' : n >= 12 ? 'good' : n >= 10 ? 'mid' : 'low'}">${n === null ? '' : fr(n)}</td>`;
/** Numéro du semestre : « Semestre 1 », 1, ou « S1 - matière » ; null si inconnu */
export function semesterOf(x) {
  const m = /(?:semestre|sem|s)\W*(\d+)\b/i.exec(x.periode || '') || /^\s*(\d{1,2})\b/.exec(x.periode || '') || /^\s*S(\d+)\b/i.exec(x.module || x.nom || '');
  return m ? Number(m[1]) : null;
}
/** Semestres à proposer : toujours 1 et 2, plus ceux trouvés dans les données */
export function semestersIn(items) {
  const found = items.map(semesterOf).filter((n) => n !== null);
  const all = found.length && found.every((n) => n > 2) ? found : [1, 2, ...found];
  return [...new Set(all)].sort((a, b) => a - b);
}
/** Semestre en cours : impair de septembre à janvier, pair ensuite */
export function currentSemester(list, date = new Date()) {
  const odd = date.getMonth() >= 8 || date.getMonth() === 0;
  return list.find((n) => (n % 2 === 1) === odd) ?? list[0];
}
/** Tableau comme sur MyGES : matière, intervenant, coef, ECTS, CC1, CC2…, examen */
export function notesHTML(notes) {
  if (!notes.length) return '<p class="hq-empty">Aucune note pour ce semestre.</p>';
  const periods = [...new Set(notes.map((n) => n.periode))];
  return periods
    .map((p) => {
      const rows = notes.filter((n) => n.periode === p);
      // Au moins CC1 et CC2, plus si une matière a davantage de contrôles
      const cc = Math.max(2, ...rows.map((n) => n.controles.length));
      const cols = Array.from({ length: cc }, (_, i) => i);
      return `
        <h3>${esc(p || 'ANNÉE')}</h3>
        <div class="myges-scroll"><table class="myges-grades">
          <thead><tr><th>Matière</th><th>Intervenant</th><th>Coef.</th><th>ECTS</th>${cols.map((i) => `<th>CC${i + 1}</th>`).join('')}<th>Exam</th></tr></thead>
          <tbody>${rows
            .map((n) => `<tr><th scope="row">${esc(n.module)}</th><td>${esc(n.prof)}</td><td class="n">${two(n.coef)}</td><td class="n">${two(n.ects)}</td>${cols.map((i) => cell(n.controles[i] ?? null)).join('')}${cell(n.examen)}</tr>`)
            .join('')}</tbody>
        </table></div>`;
    })
    .join('');
}
export function coursesHTML(courses) {
  if (!courses.length) return '<li class="hq-empty">Aucun cours pour ce semestre.</li>';
  return courses
    .map((c) => {
      const info = [c.prof, c.periode, c.documents ? '' : 'pas de support'].filter(Boolean).join(' · ');
      return `<li><details class="myges-course ${c.documents ? '' : 'empty'}" data-id="${esc(c.id)}"><summary><b>${esc(c.nom)}</b><small>${esc(info)}</small></summary><ul></ul></details></li>`;
    })
    .join('');
}
function fileHTML(f, extra = '') {
  // Seulement nos propres adresses ou du https
  const safe = f.url && (f.url.startsWith('/api/myges/fichier/') || f.url.startsWith('https://'));
  const name = safe ? `<a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${esc(f.nom)}</a>` : `${esc(f.nom)} <small>(pas téléchargeable)</small>`;
  return `<li>📄 ${name}${extra}</li>`;
}
export function filesHTML(files) {
  return files.length ? files.map((f) => fileHTML(f)).join('') : '<li>Aucun support dans ce cours.</li>';
}
/** Documents annuels, rangés par catégorie */
export function annualHTML(docs) {
  if (!docs.length) return '<p class="hq-empty">Aucun document annuel pour le moment.</p>';
  const day = (d) => (d ? ` <small>${esc(d.split('-').reverse().join('/'))}</small>` : '');
  return [...new Set(docs.map((d) => d.categorie))]
    .map((c) => `<h3>${esc(c || 'DOCUMENTS')}</h3><ul class="myges-docs">${docs.filter((d) => d.categorie === c).map((d) => fileHTML(d, day(d.date))).join('')}</ul>`)
    .join('');
}
/** Les fichiers d'un cours se chargent quand on le déplie */
export function wireCourses(list, onExpired) {
  list.addEventListener('toggle', async (e) => {
    const d = e.target;
    if (!d.matches?.('.myges-course') || !d.open || d.dataset.state) return;
    const ul = d.querySelector('ul');
    d.dataset.state = 'load';
    ul.innerHTML = '<li>Recherche des supports…</li>';
    try {
      ul.innerHTML = filesHTML(await myges.files(d.dataset.id));
    } catch (err) {
      delete d.dataset.state; // replier puis déplier pour réessayer
      ul.innerHTML = `<li>${esc(err.message)}</li>`;
      if (err.status === 401) onExpired();
    }
  }, true);
}

// Un seul sas pour tout le vaisseau, ouvert tout seul une fois par visite
let login = null;
let current = null; // pièce affichée (QG ou labo)
let welcomed = false;

/**
 * ui : page du lieu (contient un bouton .mgl-open) ; root : où poser le sas ;
 * say(texte, humeur) : NOVA ; onSession() : connexion, déconnexion ou
 * changement de compte (appelé quand la pièce est affichée).
 */
export function createMygesPanel({ ui, root, say, onSession }) {
  const btn = ui.querySelector('.mgl-open');
  const me = { say };
  let seen; // dernière session vue par cette pièce
  let timer = null;
  login ??= createMygesLogin({
    root,
    say: (...args) => current?.say(...args),
    onConnected: () => current?.say('Accès autorisé ! MyGES est ouvert dans tout le vaisseau 🔓', 'wow')
  });

  function sync() {
    btn.classList.toggle('on', myges.connected);
    btn.textContent = myges.connected ? '✓ MYGES · SE DÉCONNECTER' : '🔐 CONNEXION MYGES';
    if (current !== me || seen === myges.session) return;
    seen = myges.session;
    onSession();
  }
  myges.onChange(sync);

  btn.addEventListener('click', async () => {
    if (!myges.connected) {
      login.open();
      return;
    }
    btn.disabled = true;
    try {
      await myges.logout();
      say('MyGES déconnecté. À bientôt 👋', 'happy');
    } catch (e) {
      say(e.message, 'sad');
    }
    btn.disabled = false;
  });

  return {
    /** Ouvre le sas (bouton « Connexion MyGES » des notes) */
    open: () => login.open(),
    /** À appeler quand MyGES répond que la session est finie */
    refresh: () => say('Ta session MyGES est finie, reconnecte-toi 🔐', 'sad'),
    /** Arrivée dans la pièce */
    async enter() {
      current = me;
      sync();
      await myges.check();
      if (current !== me || welcomed || myges.connected) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (current !== me || welcomed || myges.connected) return;
        welcomed = true;
        login.open();
        say('Connecte-toi à MyGES pour voir tes cours et tes notes 🔐', 'happy');
      }, 2600);
    },
    leave() {
      if (current === me) current = null;
      clearTimeout(timer);
      login.close();
    }
  };
}
