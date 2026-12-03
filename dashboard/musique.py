"""
Musique du site (ascenseur et vaisseau) : les morceaux des élèves de l'ESGI
publiés sur ThomsonMusic.

La clé de l'API reste sur le serveur (THOMSONMUSIC_API_KEY dans
dashboard/.env) : le navigateur ne parle qu'à ce serveur, qui relaie la liste
des morceaux et le son. Sans clé, /api/musique répond 503 et le site garde
son ancienne musique (SoundCloud).
"""
import asyncio
import os
import re
import time

import aiohttp
from aiohttp import web

API = "https://thomsonmusic.grgoire.fr/api/v1"
CHEMIN = "/api/musique"
DUREE_LISTE = 10 * 60  # la liste est relue toutes les 10 minutes
PAGES_MAX = 20
TAILLE_PAGE = 50


def morceaux_lisibles(bruts, exclus=()):
    """Ce que le site affiche : [{id, titre, artiste, album, duree, page}]."""
    morceaux = []
    for m in bruts:
        if not isinstance(m, dict) or not isinstance(m.get("id"), int) or m["id"] in exclus:
            continue
        page = m.get("web_url")
        morceaux.append({
            "id": m["id"],
            "titre": str(m.get("title") or "Sans titre"),
            "artiste": str(m.get("artist") or ""),
            "album": str(m.get("album") or ""),
            "duree": m.get("duration_sec") if isinstance(m.get("duration_sec"), int) else None,
            # Lien vers la page du morceau, seulement s'il reste sur ThomsonMusic
            "page": page if isinstance(page, str) and page.startswith("https://thomsonmusic.grgoire.fr/") else None,
        })
    return morceaux


def installer(app):
    cle = os.environ.get("THOMSONMUSIC_API_KEY", "").strip()
    exclus = {int(x) for x in re.findall(r"\d+", os.environ.get("THOMSONMUSIC_EXCLUS", ""))}
    etat = {"liste": None, "lue": 0, "http": None}
    verrou = asyncio.Lock()

    def http():
        if etat["http"] is None or etat["http"].closed:
            etat["http"] = aiohttp.ClientSession(
                headers={"X-API-Key": cle}, cookie_jar=aiohttp.DummyCookieJar(),
                timeout=aiohttp.ClientTimeout(total=None, sock_connect=10, sock_read=30))
        return etat["http"]

    async def liste():
        async with verrou:
            if etat["liste"] is not None and time.time() - etat["lue"] < DUREE_LISTE:
                return etat["liste"]
            bruts = []
            try:
                for page in range(1, PAGES_MAX + 1):
                    async with http().get(f"{API}/tracks", params={"limit": TAILLE_PAGE, "page": page},
                                          allow_redirects=False) as rep:
                        if rep.status != 200:
                            print(f"[musique] liste des morceaux : statut {rep.status}")
                            break
                        donnees = await rep.json(content_type=None)
                    bruts += donnees.get("data") or []
                    if page >= (donnees.get("meta") or {}).get("pages", 1):
                        break
            except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, AttributeError):
                print("[musique] ThomsonMusic ne répond pas")
            if bruts:
                etat["liste"], etat["lue"] = morceaux_lisibles(bruts, exclus), time.time()
            # En cas de panne : on garde l'ancienne liste si on en a une
            return etat["liste"] or []

    async def morceaux(request):
        if not cle:
            return web.json_response({"erreur": "Musique non configurée."}, status=503)
        resultat = await liste()
        if not resultat:
            return web.json_response({"erreur": "ThomsonMusic ne répond pas."}, status=503)
        return web.json_response({"morceaux": resultat}, headers={"Cache-Control": "private, max-age=300"})

    async def audio(request):
        """Relaie le son d'un morceau (avance rapide comprise : en-tête Range)."""
        if not cle:
            raise web.HTTPServiceUnavailable()
        ident = int(request.match_info["id"])
        if ident not in {m["id"] for m in await liste()}:
            raise web.HTTPNotFound()
        entetes = {}
        plage = request.headers.get("Range")
        if plage and re.fullmatch(r"bytes=\d*-\d*", plage):
            entetes["Range"] = plage
        try:
            source = await http().get(f"{API}/tracks/{ident}/stream", headers=entetes, allow_redirects=False)
        except (aiohttp.ClientError, asyncio.TimeoutError):
            raise web.HTTPBadGateway() from None
        try:
            type_mime = source.headers.get("Content-Type", "")
            if source.status not in (200, 206) or not type_mime.startswith("audio/"):
                print(f"[musique] morceau {ident} : statut {source.status}, type {type_mime or '?'}")
                raise web.HTTPBadGateway()
            rep = web.StreamResponse(status=source.status, headers={
                "Content-Type": type_mime,
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            })
            for nom in ("Content-Length", "Content-Range"):
                if nom in source.headers:
                    rep.headers[nom] = source.headers[nom]
            await rep.prepare(request)
            try:
                async for bloc in source.content.iter_chunked(64 * 1024):
                    await rep.write(bloc)
            except (ConnectionResetError, aiohttp.ClientError, asyncio.TimeoutError):
                pass  # l'auditeur a changé de morceau ou fermé la page
            return rep
        finally:
            source.release()

    async def fermeture(_):
        if etat["http"] is not None:
            await etat["http"].close()

    app.router.add_get(f"{CHEMIN}/morceaux", morceaux)
    app.router.add_get(f"{CHEMIN}/morceaux/{{id:\\d+}}/audio", audio)
    app.on_cleanup.append(fermeture)
    print(f"[musique] ThomsonMusic : {'clé trouvée' if cle else 'pas de clé (THOMSONMUSIC_API_KEY), musique SoundCloud'}")
