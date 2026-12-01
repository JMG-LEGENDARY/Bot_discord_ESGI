import { defineConfig } from 'vite';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const API_PORT = 8787;

const portOpen = () =>
  new Promise((resolve) => {
    const s = net.connect(API_PORT, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });

// « npm run dev » lance aussi dashboard/serveur.py (MyGES, tableau de bord)
// et le relance s'il s'arrête. S'il tourne déjà, on n'y touche pas.
function dashboardServer() {
  return {
    name: 'dashboard-server',
    apply: 'serve',
    configureServer(server) {
      const python = [
        path.join(ROOT, '.venv', 'Scripts', 'python.exe'),
        path.join(ROOT, '.venv', 'bin', 'python')
      ].find(existsSync);
      if (!python || !server.httpServer) return;
      let child = null;
      let stopped = false;
      async function ensure() {
        if (stopped || child || (await portOpen()) || stopped || child) return;
        child = spawn(python, [path.join('dashboard', 'serveur.py')], {
          cwd: ROOT,
          stdio: 'inherit',
          windowsHide: true,
          env: { ...process.env, PYTHONUNBUFFERED: '1', DASHBOARD_DEMO: process.env.DASHBOARD_DEMO ?? '1' }
        });
        server.config.logger.info(`  Serveur MyGES / tableau de bord : http://localhost:${API_PORT}`);
        child.once('exit', () => { child = null; });
        child.once('error', () => { child = null; });
      }
      const timer = setInterval(ensure, 5000);
      const stop = () => {
        stopped = true;
        clearInterval(timer);
        child?.kill();
      };
      ensure();
      server.httpServer.once('close', stop);
      process.once('exit', stop);
    }
  };
}

// En développement, les appels /api sont envoyés au serveur du tableau de bord
// (dashboard/serveur.py, port 8787). En production, c'est ce même serveur qui
// sert le site construit.
export default defineConfig({
  plugins: [dashboardServer()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8787'
    }
  },
  build: {
    rolldownOptions: {
      output: {
        // Bibliothèques (three.js, GSAP) dans des fichiers à part : elles ne
        // changent presque jamais, le navigateur les garde en cache. Après une
        // mise à jour du site, le visiteur ne retélécharge que notre code.
        codeSplitting: {
          groups: [
            { name: 'three', test: /node_modules[\\/]three[\\/]/, priority: 2 },
            { name: 'gsap', test: /node_modules[\\/]gsap[\\/]/, priority: 1 }
          ]
        }
      }
    }
  }
});
