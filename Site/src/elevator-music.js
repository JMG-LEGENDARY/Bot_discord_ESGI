// =========================================================================
// MUSIQUE DU SITE (ascenseur et vaisseau)
// D'abord les morceaux des élèves de l'ESGI publiés sur ThomsonMusic, relayés
// par le serveur du site (/api/musique : la clé de l'API reste sur le
// serveur). Si ce relais n'existe pas ou ne répond pas : deux albums
// SoundCloud (BonjourJeSuis), joués avec le lecteur officiel de SoundCloud
// (intégration autorisée par l'artiste). Si rien ne répond, le site reste
// simplement silencieux.
// Morceaux tirés au hasard. Le « ding » d'arrivée à l'étage est un petit
// bruitage fait avec Web Audio.
// Un seul lecteur pour tout le site : l'ascenseur et le vaisseau (cockpit,
// QG, labo, mini-jeu) partagent la même musique (sharedMusic).
// =========================================================================

const PLAYLISTS = [
  'https://soundcloud.com/bonjourjesuis/sets/bonjourjesuis',
  'https://soundcloud.com/bonjourjesuis/sets/bonjourjesuistoujours'
];
const SC_VOLUME = 55; // volume normal (0 à 100)
const STORAGE_KEY = 'esgi-ascenseur-muet';
const LEVEL_KEY = 'esgi-musique-volume';

const midi = (n) => 440 * Math.pow(2, (n - 69) / 12);

// ---------------------------------------------------------------------------
// Source 1 : ThomsonMusic (via le serveur du site)
// ---------------------------------------------------------------------------
async function loadThomsonTracks() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch('/api/musique/morceaux', { signal: ctrl.signal });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return [];
    const data = await res.json();
    return (data.morceaux || []).filter((m) => Number.isInteger(m.id));
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function thomsonEngine(tracks, ev) {
  const audio = new Audio();
  audio.preload = 'auto';
  let queue = [];
  let current = null;
  let errors = 0;

  // Tous les morceaux une fois, dans le désordre, avant de recommencer
  function pick() {
    if (!queue.length) {
      queue = [...tracks].sort(() => Math.random() - 0.5);
      if (current && queue.length > 1 && queue[0].id === current.id) queue.push(queue.shift());
    }
    return queue.shift();
  }
  function load(track) {
    current = track;
    audio.src = `/api/musique/morceaux/${track.id}/audio`;
  }
  function next() {
    load(pick());
    audio.play().catch(() => {});
  }

  audio.addEventListener('playing', () => {
    errors = 0;
    ev.onPlay({ title: current.titre, artist: current.artiste, url: current.page, source: 'thomson' });
  });
  audio.addEventListener('pause', () => ev.onPause());
  audio.addEventListener('ended', () => ev.onFinish());
  // Morceau illisible : on passe au suivant (et on abandonne après plusieurs échecs)
  audio.addEventListener('error', () => {
    if (!audio.src) return;
    errors += 1;
    if (errors >= 4) ev.onFail();
    else next();
  });
  setTimeout(() => ev.onReady(), 0);

  return {
    name: 'thomson',
    play() {
      if (!current) load(pick());
      audio.play().catch(() => {});
    },
    pause: () => audio.pause(),
    setVolume(v) {
      audio.volume = Math.min(1, Math.max(0, v / 100));
    },
    position: (cb) => cb(audio.currentTime * 1000),
    next,
    advance: next
  };
}

// ---------------------------------------------------------------------------
// Source 2 (secours) : SoundCloud
// ---------------------------------------------------------------------------
function loadSoundCloudApi() {
  if (window.SC && window.SC.Widget) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://w.soundcloud.com/player/api.js';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('SoundCloud indisponible'));
    document.head.appendChild(script);
  });
}

const SC_OPTIONS = {
  auto_play: 'false',
  visual: 'false',
  show_artwork: 'false',
  show_comments: 'false',
  sharing: 'false',
  buying: 'false',
  download: 'false',
  show_playcount: 'false',
  show_user: 'true'
};

function soundCloudEngine(ev) {
  let widget = null;
  let playlist = Math.floor(Math.random() * PLAYLISTS.length);
  let lastTrack = null;
  let volume = 0;

  // Un morceau au hasard de l'album chargé (jamais deux fois le même de suite)
  function playRandomTrack() {
    widget.getSounds((sounds) => {
      const count = sounds.length || 1;
      let index = Math.floor(Math.random() * count);
      if (count > 1 && `${playlist}:${index}` === lastTrack) index = (index + 1) % count;
      lastTrack = `${playlist}:${index}`;
      widget.skip(index);
      widget.setVolume(Math.round(volume));
      // skip() ne relance pas toujours la lecture (après la fin d'un morceau)
      setTimeout(() => ev.wanted() && widget.play(), 300);
    });
  }
  // Morceau suivant : un album au hasard, puis un morceau au hasard
  function advance() {
    const next = Math.floor(Math.random() * PLAYLISTS.length);
    if (next === playlist) {
      playRandomTrack();
      return;
    }
    playlist = next;
    widget.load(PLAYLISTS[playlist], { ...SC_OPTIONS, callback: () => playRandomTrack() });
  }

  loadSoundCloudApi()
    .then(() => {
      const iframe = document.createElement('iframe');
      iframe.title = 'Musique du site (SoundCloud)';
      iframe.allow = 'autoplay; encrypted-media';
      iframe.src = `https://w.soundcloud.com/player/?${new URLSearchParams({ url: PLAYLISTS[playlist], ...SC_OPTIONS })}`;
      // Lecteur invisible : on le pilote avec les boutons du site
      Object.assign(iframe.style, {
        position: 'fixed', left: '0', bottom: '0', width: '1px', height: '1px',
        opacity: '0', pointerEvents: 'none', border: '0'
      });
      iframe.setAttribute('aria-hidden', 'true');
      iframe.tabIndex = -1;
      document.body.appendChild(iframe);
      widget = window.SC.Widget(iframe);
      const E = window.SC.Widget.Events;
      let ready = false;
      const timeout = setTimeout(() => !ready && ev.onFail(), 10000);
      widget.bind(E.READY, () => {
        clearTimeout(timeout);
        ready = true;
        ev.onReady();
      });
      widget.bind(E.PLAY, () => {
        widget.getCurrentSound((sound) => {
          if (!sound) return;
          ev.onPlay({ title: sound.title, artist: sound.user ? sound.user.username : '', url: sound.permalink_url, source: 'soundcloud' });
        });
      });
      widget.bind(E.PAUSE, () => ev.onPause());
      widget.bind(E.FINISH, () => ev.onFinish());
      // Morceau illisible : on passe au suivant
      widget.bind(E.ERROR, () => widget.next());
    })
    .catch(() => ev.onFail());

  let started = false;
  return {
    name: 'soundcloud',
    play() {
      if (!started) {
        started = true;
        playRandomTrack();
      } else widget.play();
    },
    pause: () => widget?.pause(),
    setVolume(v) {
      volume = v;
      widget?.setVolume(Math.round(v));
    },
    position: (cb) => widget.getPosition(cb),
    next() {
      started = true;
      advance();
    },
    advance
  };
}

// ---------------------------------------------------------------------------
let shared = null;
/** Le lecteur unique du site (créé au premier appel) */
export function sharedMusic() {
  if (!shared) shared = createElevatorMusic();
  return shared;
}

export function createElevatorMusic() {
  let muted = false;
  try {
    muted = localStorage.getItem(STORAGE_KEY) === '1';
  } catch (e) {
    /* stockage indisponible : son activé par défaut */
  }

  // Niveau choisi par l'utilisateur (0 à 1), appliqué au volume normal
  let level = 1;
  try {
    const v = parseFloat(localStorage.getItem(LEVEL_KEY));
    if (!Number.isNaN(v)) level = Math.min(1, Math.max(0, v));
  } catch (e) {
    /* volume normal */
  }
  const target = () => SC_VOLUME * level;

  // ---------- « Ding » d'arrivée (Web Audio) ----------
  let ctx = null;
  function ensureAudio() {
    if (ctx) return true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ctx = new AC();
    return true;
  }

  // ---------- Lecteur (ThomsonMusic, sinon SoundCloud) ----------
  let engine = null;
  let ready = false;
  let failed = false;
  let creating = false;
  let wanted = false; // la musique doit-elle jouer en ce moment ?
  let playing = false; // le son sort réellement
  let volume = 0;
  let fadeTimer = null;
  let watchdog = null;
  let plays = 0; // nombre de morceaux démarrés (pour le chien de garde)
  // Plusieurs écouteurs possibles (ascenseur et vaisseau)
  const onTrack = [];
  const onFallback = [];
  const onPlayingChange = [];
  const onMuteChange = [];
  let currentTrack = null;

  function setPlaying(value) {
    if (playing === value) return;
    playing = value;
    onPlayingChange.forEach((cb) => cb(value));
  }

  function fadeVolume(to, ms, then) {
    clearInterval(fadeTimer);
    const start = volume;
    const t0 = performance.now();
    fadeTimer = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      volume = start + (to - start) * k;
      engine?.setVolume(volume);
      if (k >= 1) {
        clearInterval(fadeTimer);
        if (then) then();
      }
    }, 50);
  }

  function giveUp() {
    failed = true;
    setPlaying(false);
    engine?.pause();
    onFallback.forEach((cb) => cb());
  }

  function play() {
    if (!engine || !ready || failed || muted) return;
    engine.setVolume(volume);
    engine.play();
    fadeVolume(target(), 1200);
    // Si rien n'a démarré au bout de 8 s (navigateur qui bloque la lecture,
    // réseau…), on abandonne : le site reste silencieux.
    clearTimeout(watchdog);
    const playsBefore = plays;
    watchdog = setTimeout(() => {
      // Un morceau a démarré entre-temps (même s'il en charge un autre) : tout va bien
      if (!wanted || muted || failed || plays !== playsBefore) return;
      engine.position((position) => {
        if (position > 0 || !wanted || muted) return;
        giveUp();
      });
    }, 8000);
  }

  // Événements communs aux deux sources
  const events = {
    wanted: () => wanted && !muted,
    onReady() {
      ready = true;
      if (wanted) play();
    },
    onFail: () => giveUp(),
    onPlay(track) {
      plays += 1;
      setPlaying(true);
      currentTrack = track;
      onTrack.forEach((cb) => cb(track));
    },
    onPause: () => setPlaying(false),
    // Fin d'un morceau : un autre au hasard
    onFinish() {
      setPlaying(false);
      if (wanted && !muted) engine.advance();
    }
  };

  async function create() {
    if (engine || creating || failed) return;
    creating = true;
    const tracks = await loadThomsonTracks();
    engine = tracks.length ? thomsonEngine(tracks, events) : soundCloudEngine(events);
    creating = false;
  }

  // Page cachée ou fermée : on coupe tout de suite (rien ne continue en fond)
  function silenceNow() {
    wanted = false;
    clearInterval(fadeTimer);
    clearTimeout(watchdog);
    engine?.pause();
    setPlaying(false);
  }
  window.addEventListener('pagehide', silenceNow);

  return {
    get muted() {
      return muted;
    },
    /** Le son sort réellement en ce moment */
    get playing() {
      return playing;
    },
    get state() {
      return ctx ? ctx.state : 'none';
    },
    /** thomson, soundcloud, chargement ou indisponible */
    get source() {
      if (failed) return 'indisponible';
      return ready ? engine.name : 'chargement';
    },
    debug() {
      return { muted, playing, wanted, volume: Math.round(volume), source: this.source };
    },
    /** Niveau du volume choisi (0 à 1) */
    get level() {
      return level;
    },
    /** Règle le volume (0 à 1), retenu pour la prochaine visite */
    setLevel(v) {
      level = Math.min(1, Math.max(0, v));
      try {
        localStorage.setItem(LEVEL_KEY, String(level));
      } catch (e) {
        /* sans importance */
      }
      if (engine && ready && playing) {
        clearInterval(fadeTimer);
        volume = target();
        engine.setVolume(volume);
      }
    },
    /** Passe au morceau suivant (au hasard) */
    next() {
      if (!engine || !ready || failed || muted) return false;
      wanted = true;
      clearInterval(fadeTimer);
      volume = target();
      engine.setVolume(volume);
      engine.next();
      return true;
    },
    /** Morceau en cours : { title, artist, url, source } ou null */
    get track() {
      return currentTrack;
    },
    /** Appelé à chaque nouveau morceau : { title, artist, url, source } */
    set onTrack(cb) {
      onTrack.push(cb);
    },
    /** Appelé si aucune musique ne peut jouer */
    set onFallback(cb) {
      onFallback.push(cb);
    },
    /** Appelé quand la musique démarre ou s'arrête (pour faire danser NOVA) */
    set onPlayingChange(cb) {
      onPlayingChange.push(cb);
    },
    /** Appelé quand on coupe ou remet la musique (boutons synchronisés) */
    set onMuteChange(cb) {
      onMuteChange.push(cb);
    },
    /** À appeler pendant un clic (règle des navigateurs pour le son) */
    unlock() {
      if (ensureAudio() && ctx.state === 'suspended') ctx.resume();
      create();
    },
    setMuted(value) {
      muted = value;
      onMuteChange.forEach((cb) => cb(value));
      try {
        localStorage.setItem(STORAGE_KEY, value ? '1' : '0');
      } catch (e) {
        /* sans importance */
      }
      if (!engine || !ready || failed) return;
      if (value) {
        clearInterval(fadeTimer);
        engine.pause();
        setPlaying(false);
      } else if (wanted) {
        play();
      }
    },
    start() {
      wanted = true;
      create();
      if (ready && !failed) play();
    },
    stop(fadeSeconds = 0.8) {
      wanted = false;
      clearTimeout(watchdog);
      if (engine && ready) {
        fadeVolume(0, fadeSeconds * 1000, () => {
          if (!wanted) engine.pause();
        });
      }
    },
    /** « Ding » d'arrivée à l'étage (deux notes de carillon) */
    ding() {
      if (!ensureAudio() || muted) return;
      if (ctx.state === 'suspended') ctx.resume();
      const out = ctx.createGain();
      out.gain.value = 0.9;
      out.connect(ctx.destination);
      [[88, 0], [84, 0.32]].forEach(([n, delay]) => {
        const t = ctx.currentTime + delay;
        [[1, 0.25], [2.76, 0.06], [5.4, 0.025]].forEach(([mult, vol]) => {
          const o = ctx.createOscillator();
          const g = ctx.createGain();
          o.type = 'sine';
          o.frequency.value = midi(n) * mult;
          g.gain.setValueAtTime(0, t);
          g.gain.linearRampToValueAtTime(vol, t + 0.005);
          g.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
          o.connect(g);
          g.connect(out);
          o.start(t);
          o.stop(t + 1.7);
        });
      });
    }
  };
}
