# Metanow

Mappa dei distributori di metano (CNG) in Italia aperti in questo momento, con orari e prezzo. C’è anche **Viaggio**, in beta: propone le soste per il pieno lungo un percorso.

**App:** https://davidechiattelli.github.io/metano/ (si può installare: «Aggiungi a schermata Home»)

## Come funziona

- `update.py` scarica i dati e scrive `data/stations.json`:
  - **MIMIT Osservaprezzi Carburanti** (open data): elenco degli impianti che vendono metano, prezzo e data dell'ultima comunicazione. Il download dei CSV ritenta in caso di errore temporaneo e, se il Ministero resta irraggiungibile, riusa l'ultimo dato buono conservandone la data di estrazione;
  - **API MIMIT** (`ospzApi/registry/servicearea/{id}`): orari dichiarati dal gestore e telefono;
  - **OpenStreetMap** (Overpass): orari dell’impianto e, quando ci sono, orari specifici del metano;
  - **Federmetano**, mappa dei distributori self-service ([pagina](https://www.federmetano.it/distributori-metano/distributori-metano-self-service/)): orari del metano self, spesso anche di notte. Se un impianto self non è nell’elenco del Ministero, viene aggiunto lo stesso.
- Per dire se un distributore è aperto, l’app usa il primo orario disponibile in quest’ordine: Federmetano (self), orari del metano su OpenStreetMap, orari del Ministero, orari generici su OpenStreetMap.
- `static/` è l’app web (HTML/CSS/JS, mappa MapLibre). Lo stato aperto/chiuso è calcolato nel browser in ora italiana, festivi compresi. Se in un festivo manca l’orario dei festivi, il distributore risulta con orario non comunicato: non si usa l’orario del normale giorno della settimana.
- Il workflow `.github/workflows/pubblica.yml` aggiorna i dati tre volte al giorno e pubblica su GitHub Pages.

## Viaggio (beta)

Indichi partenza (o la tua posizione), destinazione, quanti chilometri puoi fare adesso e con il pieno. Puoi anche scegliere l’orario di partenza. L’app calcola il percorso e propone i distributori aperti all’ora in cui ci arrivi, lasciando una riserva. Poi puoi aprire le tappe in Google Maps o Mappe di Apple. È una funzione in prova: conviene controllare le soste prima di partire.

## Servizi esterni usati dall’app

L’app gira nel browser. Per funzionare chiede alcune cose a servizi esterni:

- **[OpenFreeMap](https://openfreemap.org/)**: disegna la mappa. Il browser scarica lo stile e i riquadri della zona che stai guardando.
- **Photon** (Komoot): cerca un luogo. Riceve il testo scritto e, per ordinare i risultati, la posizione approssimativa della mappa oppure, in Viaggio, la tua posizione se l’hai attivata.
- **OSRM** (server pubblici su dati OpenStreetMap): in Viaggio calcola il percorso in auto. Riceve le coordinate di partenza, destinazione e soste.
- **Valhalla**: entra in gioco solo se OSRM non risponde. Riceve le stesse coordinate.

Come per qualsiasi sito, questi servizi vedono anche l’indirizzo IP del dispositivo. La posizione precisa resta sul telefono, salvo quando la usi come partenza di un viaggio o per centrare la ricerca. Indicazioni e avvio del viaggio aprono Google Maps o Mappe di Apple solo se tocchi il pulsante: in quel caso quelle app ricevono le tappe.

## Orario non comunicato

Chi non ha comunicato gli orari è mostrato in giallo. Con «Aperti ora» questi distributori restano visibili, ma non sono conteggiati come aperti. Il nome dell’impianto non viene usato per indovinare l’orario.

## Limiti dei dati

Gli orari del Ministero e di OpenStreetMap sono spesso quelli dell’impianto: l’erogazione del metano può avere orari più ridotti. Dove Federmetano pubblica gli orari del self, sono usati quelli. Molti gestori non comunicano gli orari (sono mostrati come «orario non comunicato»). Nei festivi, se manca l’orario dei festivi, vale la stessa indicazione. Un prezzo del metano fermo da oltre 30 giorni viene segnalato come dato da verificare.
