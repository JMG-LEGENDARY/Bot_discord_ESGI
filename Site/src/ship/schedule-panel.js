import { getSchedule, weekStart } from './data/hq-api.js';
import { myges } from './data/myges.js';
import { esc } from '../api.js';

// =========================================================================
// EMPLOI DU TEMPS (QG)
// Élève connecté à MyGES : ses vrais cours. Sinon : un exemple
// signalé comme démonstration. En cas de panne : un message, jamais de faux
// cours à la place des vrais.
// =========================================================================

const KIND_LABEL = { cours: 'COURS', td: 'TD', tp: 'TP', projet: 'PROJET', exam: 'ÉVALUATION' };

export const SCHEDULE_HTML = `
  <article class="holo-panel hq-schedule">
    <h2><span>01</span> EMPLOI DU TEMPS</h2>
    <div class="hq-week" role="tablist" aria-label="Jours de la semaine"></div>
    <ol class="hq-slots" aria-live="polite"></ol>
    <p class="hq-myges-msg" role="status"></p>
  </article>`;

/** say(texte, humeur) : NOVA ; onChange() : après chaque chargement */
export function createSchedulePanel({ ui, say, onChange }) {
  const weekEl = ui.querySelector('.hq-week');
  const slotsEl = ui.querySelector('.hq-slots');
  const msg = ui.querySelector('.hq-myges-msg');
  let days = [];
  let dayIndex = Math.min(4, (new Date().getDay() + 6) % 7);
  let call = 0;
  let demo = true;

  function renderDay() {
    weekEl.innerHTML = days
      .map((d, i) => `<button type="button" role="tab" aria-selected="${i === dayIndex}" data-i="${i}">${esc(d.day.slice(0, 3).toUpperCase())}</button>`)
      .join('');
    const slots = days[dayIndex]?.slots || [];
    slotsEl.innerHTML = slots.length
      ? slots
          .map(
            (s) => `
        <li class="hq-slot kind-${esc(s.kind)}">
          <span class="hq-time">${esc(s.start)}<i>${esc(s.end)}</i></span>
          <span class="hq-slot-body"><b>${esc(s.title)}</b><small>${esc(s.place || '')}</small></span>
          <span class="hq-kind">${esc(KIND_LABEL[s.kind] || s.kind || '')}</span>
        </li>`
          )
          .join('')
      : '<li class="hq-empty">Aucun créneau ce jour-là.</li>';
  }

  weekEl.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    dayIndex = Number(b.dataset.i);
    renderDay();
    const n = days[dayIndex]?.slots?.length || 0;
    const day = days[dayIndex]?.day || 'Ce jour';
    if (n === 0) say(`${day} : rien de prévu ! Repos ? 😴`, 'happy');
    else if (n >= 4) say(`${day} chargé : ${n} créneaux. Courage 💪`, 'surprised');
    else say(`${day} : ${n} créneau${n > 1 ? 'x' : ''}, tranquille 😌`, 'happy');
  });

  return {
    get demo() {
      return demo;
    },
    async load() {
      const id = ++call;
      days = [];
      weekEl.innerHTML = '';
      msg.textContent = '';
      slotsEl.innerHTML = '<li class="hq-empty">Réception des données…</li>';
      await myges.check();
      if (id !== call) return;
      try {
        const s = await getSchedule(weekStart());
        if (id !== call) return;
        days = s.items;
        demo = s.demo;
        if (demo) msg.textContent = '🔐 Pour tes vrais cours, clique sur CONNEXION MYGES.';
        dayIndex = Math.min(dayIndex, Math.max(0, days.length - 1));
        renderDay();
      } catch (e) {
        if (id !== call) return;
        demo = false;
        if (e.status === 401) msg.textContent = '🔐 Session finie : clique sur CONNEXION MYGES.';
        slotsEl.innerHTML = `<li class="hq-empty">${esc(e.message || 'Emploi du temps indisponible.')}</li>`;
      }
      onChange();
    }
  };
}
