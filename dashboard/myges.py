"""Liaison avec MyGES (API Kordis) : connexion, emploi du temps, notes, supports.

Règles de sécurité de ce module :
- le mot de passe sert UNE fois, à demander un jeton à MyGES ; il n'est ni
  enregistré, ni affiché, ni écrit dans les journaux ;
- le jeton MyGES reste en mémoire sur le serveur (jamais envoyé au navigateur,
  jamais dans la base) : il disparaît à l'expiration, à la déconnexion ou au
  redémarrage ;
- le mot de passe n'est accepté qu'en HTTPS (ou en local, pour développer) ;
- les essais ratés sont limités, pour ne pas servir à deviner des mots de passe.
"""
import asyncio
import base64
import html
import math
import mimetypes
import os
import re
import secrets
import time
from datetime import date, datetime, timedelta
from urllib.parse import parse_qs, quote, unquote, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import aiohttp
from aiohttp import web

COOKIE = "esgi_myges"
CHEMIN = "/api/myges"
DUREE_MAX = 8 * 3600
TAILLE_MAX = 100 * 1024 * 1024
FENETRE_ESSAIS = 10 * 60
ESSAIS_PAR_COMPTE = 5
ESSAIS_TOTAL = 40
LOCAUX = ("localhost", "127.0.0.1", "::1")
JOURS = ("Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche")

try:
    PARIS = ZoneInfo("Europe/Paris")
except ZoneInfoNotFoundError:  # Windows sans le paquet tzdata : heure du PC
    PARIS = None


class ErreurMyges(Exception):
    def __init__(self, message, statut=502):
        super().__init__(message)
        self.statut = statut


def _adresse(variable, defaut):
    """Adresse réglable pour les tests, mais jamais en clair hors du PC."""
    url = os.environ.get(variable, defaut).rstrip("/")
    u = urlsplit(url)
    if u.scheme != "https" and u.hostname not in LOCAUX:
        raise SystemExit(f"{variable} doit commencer par https://")
    return url


# ---------------------------------------------------------------------------
# Mise en forme (fonctions pures, faciles à tester)
# ---------------------------------------------------------------------------
def jeton_depuis_redirection(adresse):
    """(jeton, durée en secondes) depuis l'adresse de redirection, sinon None."""
    # Un « + » dans le jeton ne doit pas devenir une espace
    champs = parse_qs(urlsplit(adresse or "").fragment.replace("+", "%2B"))
    jeton = champs.get("access_token", [""])[0]
    if not jeton:
        return None
    try:
        duree = int(champs.get("expires_in", [DUREE_MAX])[0])
    except ValueError:
        duree = DUREE_MAX
    return jeton, max(60, min(duree, DUREE_MAX))


def genre(*textes):
    """cours | td | tp | projet | exam, d'après le type et le nom du créneau."""
    t = " ".join(x for x in textes if isinstance(x, str)).casefold()
    if re.search(r"\b(exam\w*|partiels?|[ée]valuations?|soutenances?|contr[ôo]les?)\b", t):
        return "exam"
    for mot in ("projet", "tp", "td"):
        if re.search(rf"\b{mot}s?\b", t):
            return mot
    return "cours"


def _heure_locale(millisecondes):
    return datetime.fromtimestamp(millisecondes / 1000, tz=PARIS)


def lieu(creneau):
    salles = []
    for s in creneau.get("rooms") or []:
        if isinstance(s, dict) and s.get("name"):
            campus = s.get("campus")
            salles.append(f"{s['name']} ({campus})" if campus else str(s["name"]))
    return ", ".join(salles) or str(creneau.get("modality") or "")


def obligatoire(*noms):
    """Vrai cours : son nom commence par S1, S2… ou c'est le cours ATRE.
    Le reste de l'agenda MyGES (événements, ateliers…) est optionnel."""
    return any(isinstance(n, str) and re.match(r"\s*(s\d{1,2}|atre)\b", n, re.I) for n in noms)


def semaine_depuis_agenda(creneaux, lundi):
    """Format attendu par le QG : [{day, slots: [{start, end, title, place, kind, optional}]}]."""
    par_jour = {lundi + timedelta(days=i): [] for i in range(7)}
    for c in creneaux:
        if not isinstance(c, dict):
            continue
        debut, fin = c.get("start_date"), c.get("end_date")
        if not isinstance(debut, (int, float)) or not isinstance(fin, (int, float)):
            continue
        d, f = _heure_locale(debut), _heure_locale(fin)
        if d.date() not in par_jour:
            continue
        discipline = c.get("discipline") if isinstance(c.get("discipline"), dict) else {}
        par_jour[d.date()].append({
            "start": d.strftime("%H:%M"),
            "end": f.strftime("%H:%M"),
            "title": str(c.get("name") or discipline.get("name") or "Créneau"),
            "place": lieu(c),
            "kind": genre(c.get("type"), c.get("name")),
            "optional": not obligatoire(c.get("name"), discipline.get("name")),
        })
    semaine = []
    for i, (jour, slots) in enumerate(sorted(par_jour.items())):
        if i < 5 or slots:  # le week-end n'apparaît que s'il y a cours
            semaine.append({"day": JOURS[i], "slots": sorted(slots, key=lambda s: s["start"])})
    return semaine


def nombre(valeur):
    """Nombre depuis 12.5, "12.5" ou "12,5" ; None si ce n'en est pas un."""
    if isinstance(valeur, bool) or valeur is None:
        return None
    try:
        n = float(str(valeur).replace(",", "."))
    except ValueError:
        return None
    return n if math.isfinite(n) else None


def notes_lisibles(liste):
    """Même tableau que MyGES, dernière période d'abord :
    [{module, prof, periode, coef, ects, controles: [note ou None], examen}].
    Une case vide reste à sa place : un CC2 ne doit jamais passer en CC1."""
    notes = []
    for n in liste:
        if not isinstance(n, dict):
            continue
        controles = [nombre(v) for v in n.get("grades")] if isinstance(n.get("grades"), list) else []
        while controles and controles[-1] is None:
            controles.pop()
        prof = " ".join(str(n.get(c) or "").strip() for c in ("teacher_civility", "teacher_last_name"))
        notes.append({
            "module": str(n.get("course") or n.get("name") or "Module"),
            "prof": prof.strip(),
            "periode": str(n.get("trimester_name") or n.get("trimester") or ""),
            "coef": nombre(n.get("coef")),
            "ects": nombre(n.get("ects")),
            "controles": controles,
            "examen": nombre(n.get("exam")),
        })
    notes.sort(key=lambda n: n["module"].casefold())
    return sorted(notes, key=lambda n: n["periode"], reverse=True)


def liens_de(objet):
    """Adresses trouvées dans un objet MyGES : [(nom du lien, adresse)]."""
    liens = []
    for l in objet.get("links") or []:
        if isinstance(l, dict) and isinstance(l.get("href"), str):
            liens.append((str(l.get("rel") or "").casefold(), l["href"]))
    for cle in ("href", "url", "link", "file", "file_url", "download_url"):
        if isinstance(objet.get(cle), str) and objet[cle].startswith(("http://", "https://")):
            liens.append((cle, objet[cle]))
    return liens


def nom_fichier(f):
    """Nom affiché d'un support, avec son extension."""
    fichier = f.get("file")
    infos = fichier if isinstance(fichier, dict) else {}
    candidats = [f.get(c) for c in ("label", "name", "title", "file_name")]
    candidats += [infos.get(c) for c in ("label", "name", "filename", "file_name")]
    if isinstance(fichier, str):  # chemin ou adresse : on garde le nom du fichier
        candidats.append(unquote(urlsplit(fichier).path).replace("\\", "/").rsplit("/", 1)[-1])
    candidats.append(f.get("type"))
    nom = next((c.strip() for c in candidats if isinstance(c, str) and c.strip()), "Document")
    nom = html.unescape(nom)  # MyGES écrit parfois « &eacute; » au lieu de « é »
    ext = str(f.get("extension") or "").strip().lstrip(".")
    if ext and not nom.casefold().endswith("." + ext.casefold()):
        nom += "." + ext
    return nom


def documents_annuels(resultat):
    """Documents annuels bruts : MyGES renvoie une liste, parfois
    {annualDocuments: [], documents: []}."""
    if resultat is None:
        return []
    if isinstance(resultat, dict):
        listes = [resultat[c] for c in ("annualDocuments", "documents") if isinstance(resultat.get(c), list)]
        if not listes:
            raise ErreurMyges("MyGES a répondu de façon inattendue.")
        resultat = [d for l in listes for d in l]
    if not isinstance(resultat, list):
        raise ErreurMyges("MyGES a répondu de façon inattendue.")
    return [d for d in resultat if isinstance(d, dict)]


def date_document(d):
    """Date de mise à jour en AAAA-MM-JJ, sinon None."""
    for cle in ("last_update", "update_date", "date"):
        ms = d.get(cle)
        if isinstance(ms, (int, float)) and not isinstance(ms, bool) and ms > 0:
            try:
                return _heure_locale(ms).strftime("%Y-%m-%d")
            except (OverflowError, OSError, ValueError):
                pass
    return None


def cours_lisibles(liste):
    cours = []
    for c in liste:
        if not isinstance(c, dict) or c.get("rc_id") is None:
            continue
        cours.append({
            "id": str(c["rc_id"]),
            "nom": str(c.get("name") or c.get("course") or "Cours"),
            "prof": str(c.get("teacher") or ""),
            "periode": str(c.get("trimester") or ""),
            "documents": c.get("has_documents") is not False,
        })
    # Les cours qui ont des supports d'abord
    return sorted(cours, key=lambda c: (not c["documents"], c["nom"].casefold()))


# ---------------------------------------------------------------------------
# Appels à MyGES
# ---------------------------------------------------------------------------
class ClientMyges:
    def __init__(self):
        self.url_connexion = _adresse("MYGES_AUTH_URL", "https://authentication.kordis.fr")
        self.url_api = _adresse("MYGES_API_URL", "https://api.kordis.fr")
        self._session = None

    def _http(self):
        if self._session is None or self._session.closed:
            # Aucun cookie gardé : un élève ne peut pas hériter de la session d'un autre
            self._session = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=15), cookie_jar=aiohttp.DummyCookieJar())
        return self._session

    async def fermer(self):
        if self._session and not self._session.closed:
            await self._session.close()

    async def connecter(self, identifiant, mot_de_passe):
        if ":" in identifiant:  # interdit par le format Basic
            raise ErreurMyges("Identifiant ou mot de passe incorrect.", 401)
        entete = "Basic " + base64.b64encode(f"{identifiant}:{mot_de_passe}".encode()).decode()
        try:
            async with self._http().get(
                f"{self.url_connexion}/oauth/authorize",
                params={"response_type": "token", "client_id": "skolae-app"},
                headers={"Authorization": entete}, allow_redirects=False,
            ) as rep:
                statut, adresse = rep.status, rep.headers.get("Location")
        except (aiohttp.ClientError, asyncio.TimeoutError):
            raise ErreurMyges("MyGES ne répond pas. Réessaie dans un instant.") from None
        if statut in (401, 403):
            raise ErreurMyges("Identifiant ou mot de passe incorrect.", 401)
        resultat = jeton_depuis_redirection(adresse)
        if not resultat:
            print(f"[myges] Connexion : réponse inattendue (statut {statut})")
            raise ErreurMyges("MyGES a répondu de façon inattendue.")
        return resultat

    async def lire(self, jeton, chemin, **params):
        try:
            async with self._http().get(
                f"{self.url_api}{chemin}", params=params,
                headers={"Authorization": f"Bearer {jeton}", "Accept": "application/json"},
                allow_redirects=False,
            ) as rep:
                if rep.status == 401:
                    raise ErreurMyges("Session MyGES expirée, reconnecte-toi.", 401)
                if rep.status == 403:
                    raise ErreurMyges("MyGES refuse l'accès à ces données.", 403)
                if rep.status != 200:
                    print(f"[myges] {chemin} : statut {rep.status}")
                    raise ErreurMyges("MyGES n'a pas pu répondre.")
                donnees = await rep.json(content_type=None)
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
            raise ErreurMyges("MyGES ne répond pas. Réessaie dans un instant.") from None
        return donnees.get("result") if isinstance(donnees, dict) else None

    async def liste(self, jeton, chemin, **params):
        """Comme lire, mais garantit une liste. En cas de surprise, seuls les
        NOMS des champs vont dans le journal, jamais les données de l'élève."""
        resultat = await self.lire(jeton, chemin, **params)
        if resultat is None:
            return []
        if not isinstance(resultat, list):
            champs = sorted(resultat) if isinstance(resultat, dict) else type(resultat).__name__
            print(f"[myges] {re.sub(r'[0-9]+', 'N', chemin)} : liste attendue, reçu {champs}")
            raise ErreurMyges("MyGES a répondu de façon inattendue.")
        if resultat and isinstance(resultat[0], dict):
            print(f"[myges] {re.sub(r'[0-9]+', 'N', chemin)} : champs {sorted(resultat[0])}")
        return resultat

    async def annee(self, jeton):
        annees = [a for a in await self.liste(jeton, "/me/years") if isinstance(a, int)]
        if annees:
            return max(annees)
        auj = date.today()
        return auj.year if auj.month >= 8 else auj.year - 1

    def est_api(self, adresse):
        """Vrai si l'adresse est bien l'API MyGES (seule à recevoir le jeton)."""
        a, b = urlsplit(adresse), urlsplit(self.url_api)
        return (a.scheme, a.netloc) == (b.scheme, b.netloc)

    async def ouvrir(self, jeton, adresse):
        """Réponse brute d'un fichier ; l'appelant doit la fermer."""
        if not self.est_api(adresse):
            raise ErreurMyges("Adresse de fichier refusée.", 403)
        try:
            rep = await self._http().get(adresse, headers={"Authorization": f"Bearer {jeton}"},
                                         allow_redirects=False, timeout=aiohttp.ClientTimeout(total=120, sock_connect=15))
        except (aiohttp.ClientError, asyncio.TimeoutError):
            raise ErreurMyges("MyGES ne répond pas. Réessaie dans un instant.") from None
        if rep.status != 200:
            statut = rep.status
            rep.release()
            print(f"[myges] fichier : statut {statut}")
            if statut in (401, 403):
                raise ErreurMyges("MyGES refuse l'accès à ce fichier.", 403)
            raise ErreurMyges("Fichier indisponible sur MyGES.", 404)
        return rep

    async def semaine(self, jeton, lundi):
        # Un jour de marge de chaque côté, puis tri exact à l'heure de Paris
        debut = datetime(lundi.year, lundi.month, lundi.day, tzinfo=PARIS) - timedelta(days=1)
        ms = [int(d.timestamp() * 1000) for d in (debut, debut + timedelta(days=9))]
        creneaux = await self.lire(jeton, "/me/agenda", start=str(ms[0]), end=str(ms[1]))
        if creneaux is None:
            creneaux = []
        if not isinstance(creneaux, list):
            raise ErreurMyges("MyGES a répondu de façon inattendue.")
        return semaine_depuis_agenda(creneaux, lundi)


# ---------------------------------------------------------------------------
# Limite des essais
# ---------------------------------------------------------------------------
class Essais:
    def __init__(self):
        self._rates = []  # (instant, identifiant)

    def _nettoyer(self):
        limite = time.monotonic() - FENETRE_ESSAIS
        self._rates = [e for e in self._rates if e[0] > limite]

    def bloque(self, identifiant):
        self._nettoyer()
        return len(self._rates) >= ESSAIS_TOTAL \
            or sum(e[1] == identifiant for e in self._rates) >= ESSAIS_PAR_COMPTE

    def rate(self, identifiant):
        """Compte l'essai AVANT l'appel : des essais simultanés comptent aussi."""
        essai = (time.monotonic(), identifiant)
        self._rates.append(essai)
        return essai

    def oublier(self, essai):
        if essai in self._rates:
            self._rates.remove(essai)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
def connexion_sure(request):
    """Vrai si le mot de passe arrive par HTTPS (ou depuis ce PC, en local)."""
    if request.secure or request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip() == "https":
        return True
    return urlsplit(f"//{request.host}").hostname in LOCAUX and request.remote in LOCAUX


def installer(app):
    client = ClientMyges()
    essais = Essais()
    sessions = {}  # identifiant de cookie -> {"jeton", "expire"}

    def reponse_erreur(e):
        return web.json_response({"erreur": str(e)}, status=e.statut)

    def session_de(request):
        maintenant = time.time()
        for cle in [k for k, s in sessions.items() if s["expire"] <= maintenant]:
            del sessions[cle]
        return sessions.get(request.cookies.get(COOKIE))

    def effacer_cookie(rep):
        rep.del_cookie(COOKIE, path=CHEMIN)
        return rep

    async def etat(request):
        s = session_de(request)
        # « session » : simple repère pour que le site voie un changement de compte
        return web.json_response({"connecte": s is not None, "session": s and s["repere"]},
                                 headers={"Cache-Control": "no-store"})

    async def connexion(request):
        if not connexion_sure(request):
            return reponse_erreur(ErreurMyges("Connexion refusée : le site doit être en HTTPS.", 403))
        try:
            corps = await request.json()
        except ValueError:
            corps = None
        identifiant = corps.get("identifiant") if isinstance(corps, dict) else None
        mot_de_passe = corps.get("mot_de_passe") if isinstance(corps, dict) else None
        if not isinstance(identifiant, str) or not isinstance(mot_de_passe, str) \
                or not 0 < len(identifiant.strip()) <= 100 or not 0 < len(mot_de_passe) <= 200:
            return reponse_erreur(ErreurMyges("Identifiant et mot de passe obligatoires.", 400))
        identifiant = identifiant.strip()
        cle = identifiant.casefold()
        if essais.bloque(cle):
            return reponse_erreur(ErreurMyges("Trop d'essais. Attends 10 minutes.", 429))
        essai = essais.rate(cle)
        try:
            jeton, duree = await client.connecter(identifiant, mot_de_passe)
        except ErreurMyges as e:
            if e.statut != 401:
                essais.oublier(essai)  # panne de MyGES : ce n'est pas un mauvais mot de passe
            return reponse_erreur(e)
        essais.oublier(essai)
        sessions.pop(request.cookies.get(COOKIE), None)
        cookie = secrets.token_urlsafe(32)
        sessions[cookie] = {"jeton": jeton, "expire": time.time() + duree, "repere": secrets.token_hex(6)}
        rep = web.json_response({"connecte": True, "session": sessions[cookie]["repere"]})
        local = urlsplit(f"//{request.host}").hostname in LOCAUX
        # Cookie de session : il reste d'une page à l'autre (et après un
        # rechargement), et disparaît quand le navigateur se ferme
        rep.set_cookie(COOKIE, cookie, httponly=True, samesite="Strict", secure=not local, path=CHEMIN)
        return rep

    async def deconnexion(request):
        sessions.pop(request.cookies.get(COOKIE), None)
        return effacer_cookie(web.json_response({"connecte": False}))

    def prive(route):
        """Route réservée à l'élève connecté ; gère session expirée et erreurs."""
        async def enveloppe(request):
            session = session_de(request)
            if not session:
                return effacer_cookie(reponse_erreur(ErreurMyges("Connecte-toi à MyGES.", 401)))
            try:
                donnees = await route(request, session)
            except ErreurMyges as e:
                if e.statut != 401:
                    return reponse_erreur(e)
                sessions.pop(request.cookies.get(COOKIE), None)
                return effacer_cookie(reponse_erreur(e))
            if isinstance(donnees, web.StreamResponse):
                return donnees
            return web.json_response(donnees, headers={"Cache-Control": "no-store"})
        return enveloppe

    @prive
    async def emploi_du_temps(request, s):
        try:
            jour = date.fromisoformat(request.query.get("semaine", ""))
        except ValueError:
            raise ErreurMyges("Semaine invalide.", 400) from None
        if abs((jour - date.today()).days) > 400:
            raise ErreurMyges("Semaine trop éloignée.", 400)
        return await client.semaine(s["jeton"], jour - timedelta(days=jour.weekday()))

    @prive
    async def notes(request, s):
        annee = await client.annee(s["jeton"])
        return notes_lisibles(await client.liste(s["jeton"], f"/me/{annee}/grades"))

    @prive
    async def supports(request, s):
        annee = await client.annee(s["jeton"])
        bruts = await client.liste(s["jeton"], f"/me/{annee}/courses")
        cours = cours_lisibles(bruts)
        # Adresse des fichiers de chaque cours : celle donnée par MyGES, sinon l'adresse habituelle
        s["cours"] = {}
        # Journal : seulement le nom et la forme des liens, sans numéro
        formes = {(rel, re.sub(r"[0-9]+", "N", urlsplit(h).path)) for c in bruts if isinstance(c, dict) for rel, h in liens_de(c)}
        print(f"[myges] liens des cours : {sorted(formes)[:12]}")
        for c in bruts:
            if isinstance(c, dict) and c.get("rc_id") is not None:
                lien = next((h for rel, h in liens_de(c) if ("file" in rel or "doc" in rel) and client.est_api(h)), None)
                s["cours"][str(c["rc_id"])] = urlsplit(lien).path if lien else f"/me/{quote(str(c['rc_id']), safe='')}/files"
        return cours

    def adresse_telechargement(s, adresse, nom):
        """L'adresse reste sur le serveur : le navigateur ne reçoit qu'un numéro."""
        cle = secrets.token_urlsafe(12)
        connus = s.setdefault("fichiers", {})
        if len(connus) > 2000:
            connus.clear()
        connus[cle] = (adresse, nom)
        return f"{CHEMIN}/fichier/{cle}"

    @prive
    async def annuels(request, s):
        annee = await client.annee(s["jeton"])
        bruts = documents_annuels(await client.lire(s["jeton"], f"/me/{annee}/annualDocuments"))
        # Journal : seulement le nom des champs
        print(f"[myges] documents annuels, champs : {sorted({c for d in bruts for c in d})}")
        resultat = []
        for d in bruts:
            nom = nom_fichier(d)
            liens = [h for _, h in liens_de(d)]
            adresse = next((h for h in liens if client.est_api(h)), None)
            ident = next((d[c] for c in ("document_id", "oc_id", "id") if d.get(c) is not None), None)
            if not adresse and ident is not None:
                adresse = f"{client.url_api}/me/annualDocuments/{quote(str(ident), safe='')}"
            resultat.append({
                "nom": nom,
                "categorie": html.unescape(str(d.get("category") or "")).strip(),
                "date": date_document(d),
                "url": adresse_telechargement(s, adresse, nom) if adresse
                else next((h for h in liens if h.startswith("https://")), None),
            })
        # Le plus récent d'abord dans chaque catégorie
        resultat.sort(key=lambda d: d["date"] or "", reverse=True)
        return sorted(resultat, key=lambda d: d["categorie"].casefold())

    @prive
    async def fichiers(request, s):
        chemin = s.get("cours", {}).get(request.match_info["cours"])
        if not chemin:
            raise ErreurMyges("Cours introuvable, recharge la liste.", 404)
        resultat = []
        bruts = [f for f in await client.liste(s["jeton"], chemin) if isinstance(f, dict)]
        types = sorted({f"{c}={type(v).__name__}{'' if v else ' vide'}" for f in bruts for c, v in f.items()})
        print(f"[myges] fichiers, types des champs : {types}")
        for f in bruts:
            nom = nom_fichier(f)
            liens = [h for _, h in liens_de(f)]
            adresse = next((h for h in liens if client.est_api(h)), None)
            url = None
            if adresse:
                url = adresse_telechargement(s, adresse, nom)
            else:
                url = next((h for h in liens if h.startswith("https://")), None)
            resultat.append({"nom": nom, "url": url})
        return resultat

    @prive
    async def fichier(request, s):
        connu = s.get("fichiers", {}).get(request.match_info["cle"])
        if not connu:
            raise ErreurMyges("Fichier introuvable, recharge la liste.", 404)
        adresse, nom = connu
        source = await client.ouvrir(s["jeton"], adresse)
        try:
            if (source.content_length or 0) > TAILLE_MAX:
                raise ErreurMyges("Fichier trop gros.", 413)
            type_mime = source.content_type or "application/octet-stream"
            extension = nom.rsplit(".", 1)[-1].casefold()
            if type_mime in ("text/html", "application/json") and extension not in ("html", "htm", "json"):
                # Une page ou une réponse de l'API à la place du fichier
                print(f"[myges] fichier : reçu {type_mime} à la place du document")
                raise ErreurMyges("MyGES n'a pas renvoyé le document.")
            if "." not in nom:  # le nom MyGES n'a pas toujours l'extension
                nom += mimetypes.guess_extension(type_mime) or ""
            # Toujours téléchargé, jamais affiché dans la page du site
            rep = web.StreamResponse(headers={
                "Content-Type": "application/octet-stream", "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Disposition": f"attachment; filename*=UTF-8''{quote(nom, safe='')}",
            })
            await rep.prepare(request)
            total = 0
            async for bloc in source.content.iter_chunked(64 * 1024):
                total += len(bloc)
                if total > TAILLE_MAX:
                    if request.transport:
                        request.transport.close()
                    break
                await rep.write(bloc)
            return rep
        finally:
            source.release()

    async def fermeture(_):
        sessions.clear()
        await client.fermer()

    app.router.add_get(f"{CHEMIN}/etat", etat)
    app.router.add_post(f"{CHEMIN}/connexion", connexion)
    app.router.add_post(f"{CHEMIN}/deconnexion", deconnexion)
    app.router.add_get(f"{CHEMIN}/emploi-du-temps", emploi_du_temps)
    app.router.add_get(f"{CHEMIN}/notes", notes)
    app.router.add_get(f"{CHEMIN}/supports", supports)
    app.router.add_get(f"{CHEMIN}/supports/{{cours}}", fichiers)
    app.router.add_get(f"{CHEMIN}/documents-annuels", annuels)
    app.router.add_get(f"{CHEMIN}/fichier/{{cle}}", fichier)
    app.on_cleanup.append(fermeture)
