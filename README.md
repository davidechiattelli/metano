# Metanow

Mappa dei distributori di metano (CNG) in Italia aperti in questo momento, con orari e prezzo.

**App:** https://davidechiattelli.github.io/metano/ (si può installare: «Aggiungi a schermata Home»)

## Come funziona

- `update.py` scarica i dati e scrive `data/stations.json`:
  - **MIMIT Osservaprezzi Carburanti** (open data): elenco degli impianti che vendono metano, prezzo e data dell'ultima comunicazione. Il download dei CSV ritenta in caso di errore temporaneo e, se il Ministero resta irraggiungibile, riusa l'ultimo dato buono conservandone la data di estrazione;
  - **API MIMIT** (`ospzApi/registry/servicearea/{id}`): orari dichiarati dal gestore e telefono;
  - **OpenStreetMap** (Overpass): `opening_hours`, in particolare le chiavi specifiche del metano (`opening_hours:fuel:cng`), che hanno la precedenza.
- `static/` è l'app web (HTML/CSS/JS, mappa MapLibre con OpenFreeMap). Lo stato aperto/chiuso è calcolato nel browser in ora italiana, festivi compresi.
- Il workflow `.github/workflows/pubblica.yml` aggiorna i dati tre volte al giorno e pubblica su GitHub Pages.

## Limiti dei dati

Gli orari pubblicati sono quelli dell'impianto: l'erogazione del metano può avere orari più ridotti. Molti gestori non comunicano gli orari (sono mostrati come «orario non comunicato»). Un prezzo del metano fermo da oltre 30 giorni viene segnalato come dato da verificare.
