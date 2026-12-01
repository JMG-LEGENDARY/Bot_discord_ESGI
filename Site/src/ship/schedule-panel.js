import { getSchedule } from './data/hq-api.js';
import { myges } from './data/myges.js';
import { esc } from '../api.js';

// =========================================================================
// EMPLOI DU TEMPS (QG)
// Élève connecté à MyGES : ses vrais cours. Sinon : un exemple
// signalé comme démonstration. En cas de panne : un message, jamais de faux
// cours à la place des vrais.
// L'agenda MyGES mélange cours et événements : seuls les cours (champ
// « optional » à faux) sont montrés, le reste s'affiche à la demande.
// =========================================================================

const KIND_LABEL = { cours: 'COURS', td: 'TD', tp: 'TP', projet: 'PROJET', exam: 'ÉVALUATION' };
const DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const MAX_WEEKS = 52; // avant ou après la semaine en cours

// ---- Dates locales (pas de toISOString : décalage de jour près de minuit) ----
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const weekday = (d) => (d.getDay() + 6) % 7; // 0 = lundi
const mondayOf = (d) => addDays(d, -weekday(d));
const iso = (d) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
const short = (d) => d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });

export const SCHEDULE_HTML = `
  <article class="holo-panel hq-schedule">
    <h2><span>01</span> EMPLOI DU TEMPS</h2>
    <div class="hq-nav">
      <button type="button" data-step="-1" aria-label="Semaine précédente" title="Semaine précédente">‹</button>
      <button type="button" class="hq-nav-date" title="Choisir une date"></button>
      <button type="button" data-step="1" aria-label="Semaine suivante" title="Semaine suivante">›</button>
      <button type="button" class="hq-nav-today" hidden>REVENIR À AUJOURD’HUI</button>
      <input type="date" tabindex="-1" aria-label="Choisir une date" />
    </div>
    <div class="hq-week" role="tablist" aria-label="Jours de la semaine"></div>
    <ol class="hq-slots" aria-live="polite"></ol>
    <button type="button" class="hq-optional" hidden></button>
    <p class="hq-myges-msg" role="status"></p>
  </article>`;

/** say(texte, humeur) : NOVA ; onChange() : après chaque chargement */
export function createSchedulePanel({ ui, say, onChange }) {
  const nav = ui.querySelector('.hq-nav');
  const [prev, dateBtn, next, todayBtn] = nav.querySelectorAll('button');
  const picker = nav.querySelector('input');
  const weekEl = ui.querySelector('.hq-week');
  const slotsEl = ui.querySelector('.hq-slots');
  const optBtn = ui.querySelector('.hq-optional');
  const msg = ui.querySelector('.hq-myges-msg');
  let days = [];
  let monday = mondayOf(new Date()); // semaine affichée
  let dayIndex = weekday(new Date()); // 0 = lundi
  let showOptional = false;
  let call = 0;
  let demo = true;

  const visible = (d) => (d?.slots || []).filter((s) => showOptional || !s.optional);
  // Rang du jour dans la semaine, pas sa place dans la liste
  const rank = (d) => DAYS.indexOf(d.day);
  const dayAt = (i) => days.find((d) => rank(d) === i);

  function renderNav() {
    const now = mondayOf(new Date());
    const weeks = Math.round((monday - now) / 604800000);
    dateBtn.textContent = `📅 ${short(monday)} – ${short(addDays(monday, 6))}`;
    prev.disabled = weeks <= -MAX_WEEKS;
    next.disabled = weeks >= MAX_WEEKS;
    todayBtn.hidden = weeks === 0;
    picker.min = iso(addDays(now, -7 * MAX_WEEKS));
    picker.max = iso(addDays(now, 7 * MAX_WEEKS + 6));
    picker.value = iso(addDays(monday, dayIndex));
  }

  function renderDay() {
    // Le week-end n'apparaît que s'il y a quelque chose à montrer
    const shown = days.filter((d) => rank(d) < 5 || visible(d).length);
    if (!shown.some((d) => rank(d) === dayIndex)) dayIndex = 4;
    const today = iso(new Date());
    weekEl.innerHTML = shown
      .map((d) => {
        const i = rank(d);
        const date = addDays(monday, i);
        return `<button type="button" role="tab" aria-selected="${i === dayIndex}" data-i="${i}" class="${visible(d).length ? 'busy' : ''} ${iso(date) === today ? 'today' : ''}">${esc(d.day.slice(0, 3).toUpperCase())}<b>${date.getDate()}</b></button>`;
      })
      .join('');
    renderNav();
    const extra = days.reduce((n, d) => n + d.slots.filter((s) => s.optional).length, 0);
    optBtn.hidden = !extra;
    optBtn.setAttribute('aria-pressed', String(showOptional));
    optBtn.textContent = `${showOptional ? 'MASQUER' : 'VOIR'} LES OPTIONNELS DE LA SEMAINE (${extra})`;
    const slots = visible(dayAt(dayIndex));
    slotsEl.innerHTML = slots.length
      ? slots
          .map(
            (s) => `
        <li class="hq-slot kind-${esc(s.kind)} ${s.optional ? 'optional' : ''}">
          <span class="hq-time">${esc(s.start)}<i>${esc(s.end)}</i></span>
          <span class="hq-slot-body"><b>${esc(s.title)}</b><small>${esc(s.place || '')}</small></span>
          <span class="hq-kind">${s.optional ? 'OPTIONNEL' : esc(KIND_LABEL[s.kind] || s.kind || '')}</span>
        </li>`
          )
          .join('')
      : '<li class="hq-empty">Aucun cours ce jour-là.</li>';
  }

  weekEl.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    dayIndex = Number(b.dataset.i);
    renderDay();
    const n = visible(dayAt(dayIndex)).length;
    const day = DAYS[dayIndex];
    if (n === 0) say(`${day} : rien de prévu ! Repos ? 😴`, 'happy');
    else if (n >= 4) say(`${day} chargé : ${n} créneaux. Courage 💪`, 'surprised');
    else say(`${day} : ${n} créneau${n > 1 ? 'x' : ''}, tranquille 😌`, 'happy');
  });

  // ---- Changer de semaine ----
  function goTo(date) {
    const target = mondayOf(date);
    const same = iso(target) === iso(monday);
    monday = target;
    dayIndex = weekday(date);
    if (same && days.length) renderDay();
    else load();
  }
  nav.addEventListener('click', (e) => {
    const step = Number(e.target.closest('button[data-step]')?.dataset.step);
    if (!step) return;
    const target = addDays(monday, 7 * step);
    const now = new Date();
    goTo(iso(target) === iso(mondayOf(now)) ? now : target); // lundi, ou aujourd'hui
  });
  todayBtn.addEventListener('click', () => goTo(new Date()));
  dateBtn.addEventListener('click', () => picker.showPicker?.());
  picker.addEventListener('change', () => {
    if (!picker.value || !picker.validity.valid) {
      renderNav();
      return;
    }
    const [y, m, d] = picker.value.split('-').map(Number);
    goTo(new Date(y, m - 1, d));
  });
  optBtn.addEventListener('click', () => {
    showOptional = !showOptional;
    renderDay();
  });

  async function load() {
    const id = ++call;
    days = [];
    weekEl.innerHTML = '';
    msg.textContent = '';
    optBtn.hidden = true;
    renderNav();
    slotsEl.innerHTML = '<li class="hq-empty">Réception des données…</li>';
    await myges.check();
    if (id !== call) return;
    try {
      const s = await getSchedule(iso(monday));
      if (id !== call) return;
      days = s.items;
      demo = s.demo;
      if (demo) msg.textContent = '🔐 Pour tes vrais cours, clique sur CONNEXION MYGES.';
      renderDay();
    } catch (e) {
      if (id !== call) return;
      demo = false;
      if (e.status === 401) msg.textContent = '🔐 Session finie : clique sur CONNEXION MYGES.';
      slotsEl.innerHTML = `<li class="hq-empty">${esc(e.message || 'Emploi du temps indisponible.')}</li>`;
    }
    onChange();
  }

  return {
    load,
    get demo() {
      return demo;
    }
  };
}
