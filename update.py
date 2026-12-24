#!/usr/bin/env python3
"""Aggiorna i dati dei distributori di metano (CNG) in Italia.

Fonti:
  1. MIMIT Osservaprezzi Carburanti, open data (anagrafica + prezzi alle 8, ogni giorno)
  2. MIMIT API ospzApi /registry/servicearea/{id}: orari dichiarati dal gestore,
     prezzo del metano piu recente, telefono (cache per impianto, rinfrescata ogni N giorni)
  3. OpenStreetMap (Overpass): opening_hours, in particolare chiavi specifiche per il metano
     (es. opening_hours:fuel:cng) e fuel:cng=no come segnale di dismissione
  4. Federmetano, mappa dei distributori self-service di metano: orari del self presidiato e non
     presidiato (spesso h24); aggiunge anche gli impianti self che non compaiono nell'elenco MIMIT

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
URL_PUBLISHED = os.environ.get("METANO_PUBLISHED_STATIONS") or "https://davidechiattelli.github.io/metano/stations.json"
URL_REG = "https://carburanti.mise.gov.it/ospzApi/registry/servicearea/{}"
# Download CSV MIMIT: pochi tentativi, timeout per tentativo, tetto complessivo.
MIMIT_CSV_TIMEOUT = 60
MIMIT_CSV_ATTEMPTS = 3
MIMIT_CSV_WAITS = (5, 20)
MIMIT_CSV_BUDGET_S = 240
MIMIT_MIN_STATIONS = 1000
URL_FM_SELF = "https://www.federmetano.it/maps/export/geojson/48/"   # mappa "Distributori metano Self Service"
FM_PAGE = "https://www.federmetano.it/distributori-metano/distributori-metano-self-service/"
OVERPASS = ["https://overpass-api.de/api/interpreter",
            "https://overpass.kumi.systems/api/interpreter",
            "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]


def log(*a):
    print(datetime.now().strftime("%H:%M:%S"), *a, flush=True)


def notice(msg, warning=False):
    """Log locale e, su GitHub Actions, avviso nel riepilogo del job."""
    log(msg)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        try:
            with open(summary, "a") as f:
                if warning:
                    f.write("### Avviso aggiornamento MIMIT\n\n")
                f.write(msg.rstrip() + "\n\n")
        except OSError:
            pass
    if warning and os.environ.get("GITHUB_ACTIONS"):
        print("::warning::" + " ".join(msg.split()), flush=True)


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
class MimitCsvError(Exception):
    """CSV MIMIT assente, incompleto o non plausibile."""


def parse_dt_it(s):
    # "02/12/2026 19:30:08" ora italiana -> ISO senza fuso (Europe/Rome)
    try:
        return datetime.strptime(s.strip(), "%d/%m/%Y %H:%M:%S").strftime("%Y-%m-%dT%H:%M:%S")
    except ValueError:
        return None


def mimit_paths():
    return (os.path.join(DATA, "mimit_anagrafica.csv"),
            os.path.join(DATA, "mimit_prezzi.csv"),
            os.path.join(DATA, "mimit_last_good.json"))


def _decode_csv(raw, label):
    if not raw:
        raise MimitCsvError(f"{label}: file vuoto")
    text = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else raw
    if not text.strip():
        raise MimitCsvError(f"{label}: file vuoto")
    head = text.lstrip()[:400].lower()
    if head.startswith("<!doctype") or head.startswith("<html") or "<html" in head or "<body" in head:
        raise MimitCsvError(f"{label}: sembra una pagina HTML, non un CSV")
    return text


def validate_anag_csv(raw):
    text = _decode_csv(raw, "anagrafica")
    lines = text.splitlines()
    if len(lines) < 1000:
        raise MimitCsvError(f"anagrafica: solo {len(lines)} righe, file incompleto")
    if not lines[0].lower().startswith("estrazione del"):
        raise MimitCsvError("anagrafica: manca la riga 'Estrazione del'")
    extraction = lines[0].replace("Estrazione del", "").strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", extraction):
        raise MimitCsvError(f"anagrafica: data di estrazione non valida ({extraction!r})")
    if not lines[1].lower().startswith("idimpianto|"):
        raise MimitCsvError("anagrafica: intestazione non riconosciuta")
    if lines[-1].count("|") < 9:
        raise MimitCsvError("anagrafica: ultima riga incompleta, file probabilmente troncato")
    return text, extraction


def validate_prezzi_csv(raw):
    text = _decode_csv(raw, "prezzi")
    lines = text.splitlines()
    if len(lines) < 1000:
        raise MimitCsvError(f"prezzi: solo {len(lines)} righe, file incompleto")
    if not lines[0].lower().startswith("estrazione del"):
        raise MimitCsvError("prezzi: manca la riga 'Estrazione del'")
    if "desccarburante" not in lines[1].lower() or "prezzo" not in lines[1].lower():
        raise MimitCsvError("prezzi: intestazione non riconosciuta")
    if lines[-1].count("|") < 4:
        raise MimitCsvError("prezzi: ultima riga incompleta, file probabilmente troncato")
    if not re.search(r"\|metano\|", text, re.I):
        raise MimitCsvError("prezzi: nessuna riga metano")
    return text


def parse_mimit_csv(anag_raw, prezzi_raw):
    anag_raw, extraction = validate_anag_csv(anag_raw)
    prezzi_raw = validate_prezzi_csv(prezzi_raw)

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
    if len(stations) < MIMIT_MIN_STATIONS:
        raise MimitCsvError(f"solo {len(stations)} impianti con metano, CSV non plausibile")
    log(f"MIMIT CSV: {len(stations)} impianti con metano (estrazione {extraction})")
    return stations, extraction


def save_bytes(path, raw):
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw if isinstance(raw, (bytes, bytearray)) else raw.encode("utf-8"))
    os.replace(tmp, path)


def save_mimit_last_good(anag_raw, prezzi_raw, extraction):
    anag_path, prezzi_path, meta_path = mimit_paths()
    save_bytes(anag_path, anag_raw)
    save_bytes(prezzi_path, prezzi_raw)
    save_json(meta_path, {
        "extraction": extraction,
        "saved": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "anag_bytes": len(anag_raw),
        "prezzi_bytes": len(prezzi_raw),
    })


def load_mimit_last_good():
    anag_path, prezzi_path, meta_path = mimit_paths()
    try:
        with open(anag_path, "rb") as f:
            anag_raw = f.read()
        with open(prezzi_path, "rb") as f:
            prezzi_raw = f.read()
    except OSError:
        return None
    try:
        stations, extraction = parse_mimit_csv(anag_raw, prezzi_raw)
    except MimitCsvError as e:
        log("Ultimo CSV MIMIT locale non utilizzabile:", e)
        return None
    meta = load_json(meta_path, {})
    return stations, extraction or meta.get("extraction"), meta


def stations_payload_ok(d):
    return (isinstance(d, dict) and isinstance(d.get("stations"), list)
            and d.get("count", 0) > MIMIT_MIN_STATIONS
            and len(d["stations"]) > MIMIT_MIN_STATIONS
            and d.get("generated") and d.get("mimit_extraction"))


def load_published_stations():
    """Ultimo stations.json buono: prima la cache locale, poi quello gia pubblicato."""
    local = load_json(os.path.join(DATA, "stations.json"), None)
    if stations_payload_ok(local):
        return local, "cache locale"
    try:
        raw = http_get(URL_PUBLISHED, timeout=30)
        published = json.loads(raw.decode("utf-8"))
    except Exception as e:  # noqa: BLE001 - rete o JSON non valido
        log("stations.json pubblicato non disponibile:", e)
        return None, None
    if stations_payload_ok(published):
        return published, "sito pubblicato"
    log("stations.json pubblicato non plausibile")
    return None, None


def download_mimit_csv(url, validator, deadline):
    last_err = None
    for attempt in range(1, MIMIT_CSV_ATTEMPTS + 1):
        remaining = deadline - time.time()
        if remaining <= 1:
            last_err = MimitCsvError("tempo massimo per il download MIMIT esaurito")
            break
        try:
            raw = http_get(url, timeout=min(MIMIT_CSV_TIMEOUT, max(5, remaining)))
            validator(raw)
            return raw
        except Exception as e:  # noqa: BLE001 - timeout, HTTP, CSV non valido: si ritenta
            last_err = e
            log(f"MIMIT tentativo {attempt}/{MIMIT_CSV_ATTEMPTS} fallito su {url}: {e}")
            if attempt < MIMIT_CSV_ATTEMPTS:
                wait = MIMIT_CSV_WAITS[min(attempt - 1, len(MIMIT_CSV_WAITS) - 1)]
                if time.time() + wait >= deadline:
                    break
                time.sleep(wait)
    raise MimitCsvError(f"{url}: {last_err}")


def fetch_mimit_csv():
    deadline = time.time() + MIMIT_CSV_BUDGET_S
    anag_raw = download_mimit_csv(URL_ANAG, validate_anag_csv, deadline)
    prezzi_raw = download_mimit_csv(URL_PREZZI, validate_prezzi_csv, deadline)
    stations, extraction = parse_mimit_csv(anag_raw, prezzi_raw)
    save_mimit_last_good(anag_raw, prezzi_raw, extraction)
    return stations, extraction


def load_mimit_or_fallback():
    """Scarica i CSV MIMIT; se fallisce usa l'ultimo dato buono. Non inventa un elenco vuoto."""
    try:
        stations, extraction = fetch_mimit_csv()
        return {"stations": stations, "extraction": extraction, "fallback": False, "published": None}
    except Exception as e:  # noqa: BLE001
        err = e
        notice(f"Download CSV MIMIT non riuscito: {err}", warning=True)

    last = load_mimit_last_good()
    if last:
        stations, extraction, meta = last
        notice(
            f"Uso l'ultimo CSV MIMIT buono (estrazione {extraction}"
            + (f", salvato {meta.get('saved')}" if meta.get("saved") else "")
            + f"). Motivo: {err}",
            warning=True)
        return {"stations": stations, "extraction": extraction, "fallback": True, "published": None}

    published, source = load_published_stations()
    if published:
        published = dict(published)
        published["mimit_fallback"] = True
        save_json(os.path.join(DATA, "stations.json"), published)
        notice(
            f"Nessun CSV MIMIT in cache: ripubblico l'ultimo stations.json buono "
            f"({source}, estrazione {published.get('mimit_extraction')}, "
            f"generato {published.get('generated')}, {published.get('count')} impianti). "
            f"Motivo: {err}",
            warning=True)
        return {"stations": None, "extraction": published.get("mimit_extraction"),
                "fallback": True, "published": published}

    raise SystemExit(
        "MIMIT irraggiungibile e nessun dato buono precedente: "
        "interruzione senza pubblicare un elenco vuoto. "
        f"Motivo: {err}")


# ---------------------------------------------------------------- MIMIT registry (orari)
def hhmm(s):
    if not s:
        return None
    m = re.match(r"^(\d{1,2}):(\d{2})", s)
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


def norm_interval(a, b):
    """Intervallo in minuti. Se la chiusura e' prima dell'apertura, prosegue dopo mezzanotte (b > 1440).
    None se apertura e chiusura coincidono: il dato e' ambiguo e non va trattato come aperto."""
    if a is None or b is None:
        return None
    if a == b:
        return None
    if b < a:
        b += 1440
    return [a, b]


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
        iv, ambiguous = [], False
        if o.get("flagOrarioContinuato"):
            a, b = hhmm(o.get("oraAperturaOrarioContinuato")), hhmm(o.get("oraChiusuraOrarioContinuato"))
            n = norm_interval(a, b)
            if n:
                iv.append(n)
            elif a is not None and b is not None:
                ambiguous = True
        else:
            for ka, kb in (("oraAperturaMattina", "oraChiusuraMattina"),
                           ("oraAperturaPomeriggio", "oraChiusuraPomeriggio")):
                a, b = hhmm(o.get(ka)), hhmm(o.get(kb))
                n = norm_interval(a, b)
                if n:
                    iv.append(n)
                elif a is not None and b is not None:
                    ambiguous = True
        if ambiguous:
            days[d] = None
        elif iv:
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
            ambiguous = False
            for t in spec.split(","):
                tm = re.match(r"^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$", t.strip())
                if not tm:
                    return None
                a = int(tm.group(1)) * 60 + int(tm.group(2))
                b = int(tm.group(3)) * 60 + int(tm.group(4))
                n = norm_interval(a, b)
                if n is None:
                    ambiguous = True
                    break
                val.append(n)
            if ambiguous:
                val = None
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


# ---------------------------------------------------------------- Federmetano self-service
FM_DAYS = {"lun": "1", "mar": "2", "mer": "3", "gio": "4", "ven": "5", "sab": "6", "dom": "7"}


def fm_ranges(s):
    """'06:00 - 22:00' | '00:00-06:30/19:30-24:00' | '00:00 - 06:00 | 22:00 - 24:00' | 'H24' | 'Chiuso'"""
    s = s.strip().lower()
    if not s:
        return None
    if re.search(r"h\s?24|24\s?ore|24h", s):
        return [[0, 1440]]
    if "chius" in s:
        return "closed"
    iv = []
    for m in re.finditer(r"(\d{1,2})[:.]?(\d{2})\s*[-–]\s*(\d{1,2})[:.]?(\d{2})", s):
        h1, m1, h2, m2 = map(int, m.groups())
        a, b = h1 * 60 + m1, h2 * 60 + m2
        if b == 0:
            b = 1440
        if b > a:
            iv.append([a, b])
        elif b < a:
            iv += [[a, 1440], [0, b]]
    return iv or None


def fm_days(label):
    """etichetta del giorno -> chiavi 1..8 (8 = festivi)"""
    l = label.lower()
    if l.startswith("nei giorni"):
        return []
    if l.startswith("prefestiv"):
        return ["6"]
    if l.startswith("festiv"):
        return ["7", "8"]
    if l.startswith("ferial"):
        inner = re.search(r"\((.*)\)", l)
        if inner:
            return [FM_DAYS[k] for k in FM_DAYS if k in inner.group(1)]
        return ["1", "2", "3", "4", "5"]
    names = re.findall(r"(lun|mar|mer|gio|ven|sab|dom)", l)
    if "-" in l and len(names) >= 2:
        a, b = int(FM_DAYS[names[0]]), int(FM_DAYS[names[1]])
        out = [str(d) for d in range(a, b + 1)] if a <= b else [FM_DAYS[names[0]]]   # "domenica-lun. pasqua"
    else:
        out = [FM_DAYS[n] for n in names]
    if "7" in out or "pasqua" in l:
        out.append("8")
    return out


def fm_merge(iv):
    out = []
    for a, b in sorted(iv):
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


def fm_parse_popup(popup):
    """-> (week con "days" = self presidiato + non presidiato e "unattended" = solo non presidiato, telefono, gestore, testo)"""
    import html as _html
    t = _html.unescape(re.sub(r"<br\s*/?>|</p>|<hr\s*/?>", "\n", popup or ""))
    t = re.sub(r"<[^>]+>", "", t).replace("\xa0", " ")
    lines = [l.strip() for l in t.splitlines() if l.strip()]
    phone, operator, mode = "", "", "att"     # senza intestazione: orari del self
    res = {"att": {}, "un": {}}
    for i, l in enumerate(lines):
        ll = l.lower()
        if ll.startswith("telefono"):
            phone = l.split(":", 1)[-1].strip().strip("-").strip()
            continue
        if "non self" in ll or "servito" in ll:
            mode = None; continue                    # orari del servito: non sono del self
        if "non presidiato" in ll:
            mode = "un"; continue
        if "presidiato" in ll or ll.startswith("orari") or ll.startswith("orario"):
            mode = "att"; continue
        m = re.match(r"^([^0-9:]{3,60}?)[\s:]*((?:\d|h\s?24|aperto|chius).*)$", ll)
        if m and mode:
            days = fm_days(m.group(1))
            if days:
                rng = fm_ranges(m.group(2))
                for d in days:
                    res[mode][d] = rng
                continue
        if i == 0 and not operator:
            operator = l
    days, un = {}, {}
    for d in [str(i) for i in range(1, 9)]:
        a, u = res["att"].get(d), res["un"].get(d)
        ivs = [x for x in (a, u) if isinstance(x, list)]
        if ivs:
            days[d] = fm_merge([i for x in ivs for i in x])
        elif "closed" in (a, u):
            days[d] = "closed"
        else:
            days[d] = None
        if isinstance(u, list):
            un[d] = fm_merge(u)
    week = {"days": days, "unattended": un} if any(v for v in days.values()) else None
    return week, phone, operator, " · ".join(lines[1:])


def refresh_federmetano(max_age_days):
    path = os.path.join(DATA, "federmetano_self.json")
    cache = load_json(path, {})
    if cache.get("fetched", 0) > time.time() - max_age_days * 86400:
        return cache
    try:
        gj = json.loads(http_get(URL_FM_SELF, timeout=60))
        feats = [f for f in gj.get("features", []) if "CNG" in f["properties"].get("icon", "")]
        if len(feats) < 10:
            raise RuntimeError(f"solo {len(feats)} impianti")
        cache = {"fetched": time.time(), "features": feats}
        save_json(path, cache)
        log(f"Federmetano self-service: {len(feats)} impianti con metano")
    except Exception as e:
        log("Federmetano non raggiungibile, uso la cache:", e)
    return cache


STOP_WORDS = {"strada", "statale", "provinciale", "regionale", "localita", "fraz", "frazione", "corso", "viale",
              "piazza", "italia", "autostrada", "metano", "distributore", "self", "service", "stazione", "servizio"}


def _addr_tokens(s, city=""):
    s = (s or "").lower().replace("'", " ")
    stop = STOP_WORDS | set(re.findall(r"[a-zà-ÿ]{4,}", (city or "").lower()))
    words = set(re.findall(r"[a-zà-ÿ]{4,}", s)) - stop
    nums = {n for n in re.findall(r"\d+", s) if len(n) >= 2}
    return words, nums


def _fm_match_score(d, fw, fn, sw, sn):
    """stesso impianto? vicinissimo, oppure indirizzo compatibile (le coordinate Federmetano a volte sono spostate)"""
    w, n = len(fw & sw), len(fn & sn)
    if d < 300:
        return 100
    if d < 1500 and ((w >= 1 and n >= 1) or w >= 2):
        return 60
    if d < 6000 and ((w >= 2 and n >= 1) or (w >= 1 and n >= 2)):
        return 40
    return 0


def _fm_city(name, address):
    """citta e provincia di un impianto Federmetano: "... 26861 Fombio LO", "Beinasco (TO)", "Novara" """
    for t in (address, name):
        m = re.search(r"\d{5}\s*[-,]?\s*([A-Za-zÀ-ÿ' ]+?)\s*\(?\b([A-Z]{2})\b\)?\s*$", (t or "").strip())
        if m:
            return m.group(1).strip().upper(), m.group(2)
    m = re.match(r"^([A-Za-zÀ-ÿ' ]+?)\s*(?:\(([A-Z]{2})\)|-|,|$)", (name or "").strip())
    if m and not re.match(r"(?i)^(via|strada|corso|viale|piazza)\b", m.group(1)):
        pm = re.search(r"\(([A-Z]{2})\)", (name or "") + " " + (address or ""))
        return m.group(1).strip().upper(), m.group(2) or (pm.group(1) if pm else "")
    return "", ""


def apply_federmetano(stations, fm):
    """orari self agli impianti MIMIT (per distanza o indirizzo), gli altri diventano impianti aggiunti"""
    extra = []
    for f in fm.get("features", []):
        p = f["properties"]
        lon, lat = f["geometry"]["coordinates"]
        week, phone, operator, raw = fm_parse_popup(p.get("popup"))
        best, score = None, 0
        for s in stations.values():
            d = haversine_m(lat, lon, s["lat"], s["lon"])
            if d > 6000:
                continue
            fw, fn = _addr_tokens(p.get("address", "") + " " + p.get("name", ""), s["city"])
            sw, sn = _addr_tokens(s["address"] + " " + s["name"], s["city"])
            sc = _fm_match_score(d, fw, fn, sw, sn)
            if sc and (sc > score or (sc == score and d < best[1])):
                best, score = (s, d), sc
        info = {"week": week, "raw": raw, "phone": phone, "operator": operator, "fm_id": p.get("id"),
                "name": p.get("name", ""), "address": p.get("address", ""), "lat": lat, "lon": lon}
        if best:
            best[0]["fm_self"] = info
        else:
            extra.append(info)
    log(f"Federmetano: {sum(1 for s in stations.values() if s.get('fm_self'))} abbinati, {len(extra)} aggiunti")
    return extra


# ---------------------------------------------------------------- build
def build(stations, extraction, registry, fm_extra=(), mimit_fallback=False):
    out = []
    for sid, s in stations.items():
        reg = registry.get(sid, {})
        prices = reg.get("fuels") or []
        # prezzo piu recente per modalita (self / servito): registry (UTC, ISO "Z"), altrimenti CSV
        by_mode = {}
        for p in prices:
            k = "self" if p["self"] else "serv"
            if p.get("price") and p.get("at") and (k not in by_mode or p["at"] > by_mode[k]["at"]):
                by_mode[k] = {"price": p["price"], "self": p["self"], "at": p["at"]}
        if not by_mode:
            for p in s["prices_csv"]:
                k = "self" if p["self"] else "serv"
                if p["price"] and p["at"] and (k not in by_mode or p["at"] > by_mode[k]["at"]):
                    by_mode[k] = dict(p)
        # prezzo principale (ordinamento, etichetta in mappa): il piu basso disponibile
        latest = min(by_mode.values(), key=lambda p: p["price"]) if by_mode else None
        prices_both = {k: {"price": v["price"], "at": v["at"]} for k, v in by_mode.items()} if len(by_mode) == 2 else None
        self_cng = any(p["self"] for p in prices) or any(p["self"] for p in s["prices_csv"])

        sources = []
        fms = s.get("fm_self")
        if fms and fms["week"]:
            sources.append({"src": "self", "label": "Federmetano (orari del metano self-service)", "raw": fms["raw"],
                            "week": fms["week"]})
            self_cng = True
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
            "price": latest, "prices": prices_both, "selfCng": self_cng,
            "phone": reg.get("phone") or (fms or {}).get("phone", ""),
            "only_cng": reg.get("fuel_names") in (["Metano"],),
            "hours": sources, "warnings": warnings,
            "osm": osm["osm"] if osm else None,
        })
    for i, x in enumerate(fm_extra):
        if not x["week"]:
            continue
        city, prov = _fm_city(x["name"], x["address"])
        out.append({
            "id": 9000000 + int(x["fm_id"] or i), "name": x["name"], "brand": x["operator"] or "Pompe Bianche",
            "operator": x["operator"], "type": "Stradale", "address": x["address"] or x["name"],
            "city": city or x["name"].upper(), "prov": prov,
            "lat": x["lat"], "lon": x["lon"], "price": None, "selfCng": True, "phone": x["phone"],
            "only_cng": False, "fm": True,
            "hours": [{"src": "self", "label": "Federmetano (orari del metano self-service)", "raw": x["raw"], "week": x["week"]}],
            "warnings": ["Non compare nell'elenco del Ministero: posizione e orari vengono dalla mappa self-service di Federmetano."],
            "osm": None,
        })
    payload = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "mimit_extraction": extraction,
        "count": len(out),
        "stations": out,
    }
    if mimit_fallback:
        payload["mimit_fallback"] = True
    save_json(os.path.join(DATA, "stations.json"), payload)
    with_h = sum(1 for x in out if any(h.get("week") for h in x["hours"]))
    with_cng = sum(1 for x in out if any(h["src"] == "osm_cng" for h in x["hours"]))
    log(f"Scritti {len(out)} impianti; con orari: {with_h}; con orari specifici metano: {with_cng}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry-max-age-days", type=float, default=7)
    ap.add_argument("--registry-limit", type=int, default=0)
    ap.add_argument("--osm-max-age-days", type=float, default=7)
    ap.add_argument("--skip-osm", action="store_true")
    ap.add_argument("--fm-max-age-days", type=float, default=3)
    a = ap.parse_args()
    os.makedirs(DATA, exist_ok=True)
    mimit = load_mimit_or_fallback()
    if mimit["published"] is not None:
        # Ripiego sull'ultimo stations.json: non si riscrive generated, cosi l'app
        # non presenta prezzi vecchi come appena aggiornati.
        return
    stations, extraction = mimit["stations"], mimit["extraction"]
    registry = refresh_registry(stations, a.registry_max_age_days, a.registry_limit)
    if not a.skip_osm:
        match_osm(stations, refresh_osm(a.osm_max_age_days))
    else:
        match_osm(stations, load_json(os.path.join(DATA, "osm_cache.json"), {}))
    fm_extra = apply_federmetano(stations, refresh_federmetano(a.fm_max_age_days))
    build(stations, extraction, registry, fm_extra, mimit_fallback=mimit["fallback"])


if __name__ == "__main__":
    sys.exit(main())
