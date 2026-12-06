#!/usr/bin/env python3
"""Aggiorna i dati dei distributori di metano (CNG) in Italia.

Fonti:
  1. MIMIT Osservaprezzi Carburanti, open data (anagrafica + prezzi alle 8, ogni giorno)
  2. MIMIT API ospzApi /registry/servicearea/{id}: orari dichiarati dal gestore,
     prezzo del metano piu recente, telefono (cache per impianto, rinfrescata ogni N giorni)
  3. OpenStreetMap (Overpass): opening_hours, in particolare chiavi specifiche per il metano
     (es. opening_hours:fuel:cng) e fuel:cng=no come segnale di dismissione

Output: data/stations.json, letto dal server e dalla pagina web.
Uso: update.py [--registry-max-age-days 7] [--registry-limit N] [--skip-osm]
"""
import argparse
import csv
import io
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

BASE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("METANO_DATA") or os.path.join(BASE, "data")
UA = "metano-map/1.0 (uso personale)"

URL_ANAG = "https://www.mimit.gov.it/images/exportCSV/anagrafica_impianti_attivi.csv"
URL_PREZZI = "https://www.mimit.gov.it/images/exportCSV/prezzo_alle_8.csv"
URL_REG = "https://carburanti.mise.gov.it/ospzApi/registry/servicearea/{}"
OVERPASS = ["https://overpass-api.de/api/interpreter",
            "https://overpass.kumi.systems/api/interpreter",
            "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]


def log(*a):
    print(datetime.now().strftime("%H:%M:%S"), *a, flush=True)


def http_get(url, data=None, timeout=60):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


# ---------------------------------------------------------------- MIMIT CSV
def parse_dt_it(s):
    # "02/12/2026 19:30:08" ora italiana -> ISO senza fuso (Europe/Rome)
    try:
        return datetime.strptime(s.strip(), "%d/%m/%Y %H:%M:%S").strftime("%Y-%m-%dT%H:%M:%S")
    except ValueError:
        return None


def fetch_mimit_csv():
    anag_raw = http_get(URL_ANAG, timeout=120).decode("utf-8", "replace")
    prezzi_raw = http_get(URL_PREZZI, timeout=120).decode("utf-8", "replace")
    extraction = anag_raw.splitlines()[0].replace("Estrazione del", "").strip()

    metano = {}  # id -> {"prices": [...]}
    for row in csv.reader(io.StringIO(prezzi_raw), delimiter="|"):
        if len(row) != 5 or row[1].strip().lower() != "metano":
            continue
        try:
            price = float(row[2])
        except ValueError:
            continue
        metano.setdefault(row[0].strip(), []).append(
            {"price": price, "self": row[3].strip() == "1", "at": parse_dt_it(row[4])})

    stations = {}
    for line in anag_raw.splitlines()[2:]:
        f = line.split("|")
        if len(f) < 10:
            continue
        sid = f[0].strip()
        if sid not in metano:
            continue
        try:
            lat, lon = float(f[-2]), float(f[-1])
        except ValueError:
            continue
        if not (35 < lat < 48 and 6 < lon < 19):
            continue
        # campi centrali: alcuni nomi contengono "|", si ricostruiscono dalle estremita
        stations[sid] = {
            "id": int(sid),
            "operator": f[1].strip(),
            "brand": f[2].strip(),
            "type": f[3].strip(),
            "name": "|".join(f[4:-5]).strip(),
            "address": f[-5].strip(),
            "city": f[-4].strip(),
            "prov": f[-3].strip(),
            "lat": lat, "lon": lon,
            "prices_csv": metano[sid],
        }
    log(f"MIMIT CSV: {len(stations)} impianti con metano (estrazione {extraction})")
    return stations, extraction


# ---------------------------------------------------------------- MIMIT registry (orari)
def hhmm(s):
    if not s:
        return None
    m = re.match(r"^(\d{1,2}):(\d{2})", s)
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


def mimit_week(orari):
    """Normalizza orariapertura MIMIT -> {"days": {"1".."8": [[from,to],...] | "closed" | None}, "h24": bool}.
    None = giorno non comunicato. 1=lunedi ... 7=domenica, 8=festivi."""
    if not orari:
        return None
    days, any_info = {}, False
    for o in orari:
        d = str(o.get("giornoSettimanaId"))
        if o.get("flagNonComunicato"):
            days[d] = None
            continue
        if o.get("flagChiusura"):
            days[d] = "closed"; any_info = True
            continue
        if o.get("flagH24"):
            days[d] = [[0, 1440]]; any_info = True
            continue
        iv = []
        if o.get("flagOrarioContinuato"):
            a, b = hhmm(o.get("oraAperturaOrarioContinuato")), hhmm(o.get("oraChiusuraOrarioContinuato"))
            if a is not None and b is not None:
                iv.append([a, b])
        else:
            for ka, kb in (("oraAperturaMattina", "oraChiusuraMattina"),
                           ("oraAperturaPomeriggio", "oraChiusuraPomeriggio")):
                a, b = hhmm(o.get(ka)), hhmm(o.get(kb))
                if a is not None and b is not None:
                    iv.append([a, b])
        if iv:
            days[d] = iv; any_info = True
        else:
            days[d] = None
    if not any_info:
        return None
    return {"days": days}


def refresh_registry(stations, max_age_days, limit):
    path = os.path.join(DATA, "registry_cache.json")
    cache = load_json(path, {})
    now = time.time()
    todo = [sid for sid in stations
            if now - cache.get(sid, {}).get("fetched", 0) > max_age_days * 86400]
    todo.sort(key=lambda s: cache.get(s, {}).get("fetched", 0))
    # il limite serve a spalmare i rinnovi su più esecuzioni; con la cache quasi vuota si scarica tutto
    if limit and len(cache) >= 0.8 * len(stations):
        todo = todo[:limit]
    log(f"Registry MIMIT: {len(todo)} impianti da aggiornare ({len(cache)} in cache)")
    errors = 0
    for i, sid in enumerate(todo, 1):
        try:
            d = json.loads(http_get(URL_REG.format(sid), timeout=30))
            fuels = [{"price": f.get("price"), "self": bool(f.get("isSelf")),
                      "at": f.get("insertDate"), "valid": f.get("validityDate")}
                     for f in d.get("fuels", []) if (f.get("name") or "").lower() == "metano"]
            cache[sid] = {
                "fetched": now,
                "week": mimit_week(d.get("orariapertura")),
                "phone": (d.get("phoneNumber") or "").strip(),
                "fuels": fuels,
                "fuel_names": sorted({f.get("name") for f in d.get("fuels", []) if f.get("name")}),
            }
        except Exception as e:  # noqa: BLE001 - rete instabile, si riprova al prossimo giro
            errors += 1
            if errors > 50 and errors > i / 2:
                log("Troppi errori dal registry MIMIT, interrompo:", e)
                break
        if i % 100 == 0:
            log(f"  registry {i}/{len(todo)} (errori {errors})")
            save_json(path, cache)
        time.sleep(0.35)
    save_json(path, cache)
    return cache


# ---------------------------------------------------------------- OpenStreetMap
OSM_QUERY = """[out:json][timeout:180];
area["ISO3166-1"="IT"][admin_level=2]->.it;
nwr["amenity"="fuel"]["fuel:cng"](area.it);
out center tags;"""


def refresh_osm(max_age_days):
    path = os.path.join(DATA, "osm_cache.json")
    cache = load_json(path, {})
    if time.time() - cache.get("fetched", 0) < max_age_days * 86400:
        return cache
    body = urllib.parse.urlencode({"data": OSM_QUERY}).encode()
    for attempt in range(6):
        url = OVERPASS[attempt % len(OVERPASS)]
        try:
            raw = http_get(url, data=body, timeout=240)
            els = json.loads(raw)["elements"]
            out = []
            for e in els:
                lat = e.get("lat") or e.get("center", {}).get("lat")
                lon = e.get("lon") or e.get("center", {}).get("lon")
                if lat is None:
                    continue
                t = e.get("tags", {})
                keep = {k: v for k, v in t.items()
                        if k.startswith("opening_hours") or k in ("fuel:cng", "name", "brand",
                                                                   "disused:amenity", "check_date",
                                                                   "check_date:opening_hours",
                                                                   "self_service")}
                out.append({"osm": f"{e['type']}/{e['id']}", "lat": lat, "lon": lon, "tags": keep})
            cache = {"fetched": time.time(), "elements": out}
            save_json(path, cache)
            log(f"OSM: {len(out)} distributori con tag fuel:cng ({url})")
            return cache
        except Exception as e:  # noqa: BLE001
            log(f"OSM tentativo {attempt + 1} fallito su {url}: {e}")
            time.sleep(min(300, 20 * 2 ** attempt))
    log("OSM non disponibile, uso la cache precedente")
    return cache


DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]


def parse_osm_hours(s):
    """Parser minimale per opening_hours OSM. Ritorna {"days": {...}} come mimit_week, o None
    se il formato non e' riconosciuto (in quel caso si mostra solo il testo grezzo)."""
    if not s:
        return None
    s = re.sub(r'"[^"]*"', "", s).replace(" ;", ";").strip().rstrip(";")
    if s == "24/7":
        return {"days": {str(d): [[0, 1440]] for d in range(1, 9)}}
    days = {}
    # normalizza: "Su, PH" -> "Su,PH"; virgola seguita da un giorno = nuova regola; "24/7" in una regola = tutto il giorno
    s = re.sub(r"\b(Mo|Tu|We|Th|Fr|Sa|Su|PH)\s*,\s*(?=(Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)", r"\1,", s)
    s = re.sub(r"(?<=[0-9fd]),\s*(?=(Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)", ";", s)
    s = re.sub(r"(?<=[a-zH])\s+24/7", " 00:00-24:00", s)
    for rule in [r.strip() for r in s.split(";") if r.strip()]:
        m = re.match(r"^((?:PH|[A-Z][a-z](?:-[A-Z][a-z])?)(?:,(?:PH|[A-Z][a-z](?:-[A-Z][a-z])?))*)\s+(.+)$", rule)
        if not m:
            if re.match(r"^\d{2}:\d{2}-\d{2}:\d{2}", rule):  # "07:00-20:00" = tutti i giorni
                m = re.match(r"^()(.+)$", rule)
                targets = list(range(1, 8))
            else:
                return None
        else:
            targets = []
            for part in m.group(1).split(","):
                if part == "PH":
                    targets.append(8)
                elif "-" in part:
                    a, b = DAYS.index(part[:2]), DAYS.index(part[3:])
                    rng = range(a, b + 1) if a <= b else list(range(a, 7)) + list(range(0, b + 1))
                    targets += [x + 1 for x in rng]
                elif part in DAYS:
                    targets.append(DAYS.index(part) + 1)
                else:
                    return None
        spec = m.group(2).strip()
        if spec in ("off", "closed"):
            val = "closed"
        else:
            val = []
            for t in spec.split(","):
                tm = re.match(r"^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$", t.strip())
                if not tm:
                    return None
                a = int(tm.group(1)) * 60 + int(tm.group(2))
                b = int(tm.group(3)) * 60 + int(tm.group(4))
                if b <= a:
                    b += 1440 if b < a else 0
                val.append([a, min(b, 1440)] if b <= 1440 else [a, 1440])
        for d in targets:
            days[str(d)] = val
    return {"days": days} if days else None


def haversine_m(a, b, c, d):
    p = math.pi / 180
    x = math.sin((c - a) * p / 2) ** 2 + math.cos(a * p) * math.cos(c * p) * math.sin((d - b) * p / 2) ** 2
    return 12742000 * math.asin(math.sqrt(x))


def match_osm(stations, osm):
    grid = {}
    for e in osm.get("elements", []):
        grid.setdefault((round(e["lat"], 2), round(e["lon"], 2)), []).append(e)
    for s in stations.values():
        best, bd = None, 200.0
        ka, kb = round(s["lat"], 2), round(s["lon"], 2)
        for da in (-0.01, 0, 0.01):
            for db in (-0.01, 0, 0.01):
                for e in grid.get((round(ka + da, 2), round(kb + db, 2)), []):
                    dist = haversine_m(s["lat"], s["lon"], e["lat"], e["lon"])
                    if dist < bd:
                        best, bd = e, dist
        if best:
            s["osm"] = dict(best, dist=round(bd))


# ---------------------------------------------------------------- build
def build(stations, extraction, registry):
    out = []
    for sid, s in stations.items():
        reg = registry.get(sid, {})
        prices = reg.get("fuels") or []
        # prezzo piu recente: registry (UTC, ISO "Z") se presente, altrimenti CSV
        latest = None
        for p in prices:
            if p.get("at") and (latest is None or p["at"] > latest["at"]):
                latest = {"price": p["price"], "self": p["self"], "at": p["at"]}
        if latest is None:
            for p in s["prices_csv"]:
                if p["at"] and (latest is None or p["at"] > latest["at"]):
                    latest = dict(p)
        self_cng = any(p["self"] for p in prices) or any(p["self"] for p in s["prices_csv"])

        sources = []
        osm = s.get("osm")
        if osm:
            t = osm["tags"]
            cng_keys = [k for k in t if k.startswith("opening_hours:") and
                        any(w in k for w in ("cng", "metano", "methane", "fuel"))]
            for k in cng_keys:
                sources.append({"src": "osm_cng", "label": f"OpenStreetMap ({k})", "raw": t[k],
                                "week": parse_osm_hours(t[k]),
                                "checked": t.get("check_date:" + k) or t.get("check_date")})
        if reg.get("week"):
            sources.append({"src": "mimit", "label": "MIMIT (orari impianto dichiarati dal gestore)",
                            "week": reg["week"]})
        if osm and osm["tags"].get("opening_hours"):
            sources.append({"src": "osm", "label": "OpenStreetMap (orari impianto)",
                            "raw": osm["tags"]["opening_hours"],
                            "week": parse_osm_hours(osm["tags"]["opening_hours"]),
                            "checked": osm["tags"].get("check_date:opening_hours") or osm["tags"].get("check_date")})

        warnings = []
        if osm and osm["tags"].get("fuel:cng") == "no":
            warnings.append("Su OpenStreetMap risulta senza metano (fuel:cng=no)")
        if osm and osm["tags"].get("disused:amenity"):
            warnings.append("Su OpenStreetMap risulta dismesso")

        out.append({
            "id": s["id"], "name": s["name"] or s["brand"], "brand": s["brand"],
            "operator": s["operator"], "type": s["type"],
            "address": s["address"], "city": s["city"], "prov": s["prov"],
            "lat": s["lat"], "lon": s["lon"],
            "price": latest, "selfCng": self_cng,
            "phone": reg.get("phone") or "",
            "only_cng": reg.get("fuel_names") in (["Metano"],),
            "hours": sources, "warnings": warnings,
            "osm": osm["osm"] if osm else None,
        })
    save_json(os.path.join(DATA, "stations.json"), {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "mimit_extraction": extraction,
        "count": len(out),
        "stations": out,
    })
    with_h = sum(1 for x in out if any(h.get("week") for h in x["hours"]))
    with_cng = sum(1 for x in out if any(h["src"] == "osm_cng" for h in x["hours"]))
    log(f"Scritti {len(out)} impianti; con orari: {with_h}; con orari specifici metano: {with_cng}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry-max-age-days", type=float, default=7)
    ap.add_argument("--registry-limit", type=int, default=0)
    ap.add_argument("--osm-max-age-days", type=float, default=7)
    ap.add_argument("--skip-osm", action="store_true")
    a = ap.parse_args()
    os.makedirs(DATA, exist_ok=True)
    stations, extraction = fetch_mimit_csv()
    registry = refresh_registry(stations, a.registry_max_age_days, a.registry_limit)
    if not a.skip_osm:
        match_osm(stations, refresh_osm(a.osm_max_age_days))
    else:
        match_osm(stations, load_json(os.path.join(DATA, "osm_cache.json"), {}))
    build(stations, extraction, registry)


if __name__ == "__main__":
    sys.exit(main())
