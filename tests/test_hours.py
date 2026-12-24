#!/usr/bin/env python3
"""Test dei parser degli orari (MIMIT, OpenStreetMap, Federmetano). Solo libreria standard."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from update import fm_ranges, mimit_week, parse_osm_hours


def mimit_day(gid, **kw):
    base = {
        "giornoSettimanaId": gid,
        "flagNonComunicato": False,
        "flagChiusura": False,
        "flagH24": False,
        "flagOrarioContinuato": True,
        "oraAperturaOrarioContinuato": None,
        "oraChiusuraOrarioContinuato": None,
        "oraAperturaMattina": None,
        "oraChiusuraMattina": None,
        "oraAperturaPomeriggio": None,
        "oraChiusuraPomeriggio": None,
    }
    base.update(kw)
    return base


class TestMimitWeek(unittest.TestCase):
    def test_orario_normale(self):
        w = mimit_week([mimit_day(1, oraAperturaOrarioContinuato="07:00", oraChiusuraOrarioContinuato="20:00")])
        self.assertEqual(w["days"]["1"], [[420, 1200]])

    def test_pausa_pranzo(self):
        w = mimit_week([mimit_day(
            1, flagOrarioContinuato=False,
            oraAperturaMattina="07:30", oraChiusuraMattina="12:30",
            oraAperturaPomeriggio="15:00", oraChiusuraPomeriggio="19:00")])
        self.assertEqual(w["days"]["1"], [[450, 750], [900, 1140]])

    def test_24_ore(self):
        w = mimit_week([mimit_day(1, flagH24=True, flagOrarioContinuato=False)])
        self.assertEqual(w["days"]["1"], [[0, 1440]])

    def test_chiusura_alle_24(self):
        w = mimit_week([mimit_day(1, oraAperturaOrarioContinuato="06:00", oraChiusuraOrarioContinuato="24:00")])
        self.assertEqual(w["days"]["1"], [[360, 1440]])

    def test_chiusura_a_mezzanotte_00(self):
        # Nei dati MIMIT la chiusura 00:00, quando compare, indica la mezzanotte di fine giornata.
        w = mimit_week([mimit_day(1, oraAperturaOrarioContinuato="06:00", oraChiusuraOrarioContinuato="00:00")])
        self.assertEqual(w["days"]["1"], [[360, 1440]])

    def test_oltre_mezzanotte(self):
        w = mimit_week([mimit_day(1, oraAperturaOrarioContinuato="18:00", oraChiusuraOrarioContinuato="02:00")])
        self.assertEqual(w["days"]["1"], [[1080, 1560]])

    def test_giorno_chiuso(self):
        w = mimit_week([mimit_day(7, flagChiusura=True, flagOrarioContinuato=False)])
        self.assertEqual(w["days"]["7"], "closed")

    def test_festivi(self):
        w = mimit_week([
            mimit_day(1, oraAperturaOrarioContinuato="07:00", oraChiusuraOrarioContinuato="20:00"),
            mimit_day(8, flagChiusura=True, flagOrarioContinuato=False),
        ])
        self.assertEqual(w["days"]["8"], "closed")

    def test_festivi_con_orario(self):
        w = mimit_week([
            mimit_day(1, oraAperturaOrarioContinuato="07:00", oraChiusuraOrarioContinuato="20:00"),
            mimit_day(8, oraAperturaOrarioContinuato="08:00", oraChiusuraOrarioContinuato="13:00"),
        ])
        self.assertEqual(w["days"]["8"], [[480, 780]])

    def test_festivi_riga_vuota(self):
        # L'API MIMIT invia il giorno 8 anche quando non ci sono orari: flag falsi e ore nulle.
        # Non e' un orario comunicato e non va copiato dal giorno della settimana.
        w = mimit_week([
            mimit_day(1, oraAperturaOrarioContinuato="07:00", oraChiusuraOrarioContinuato="20:00"),
            mimit_day(8, flagOrarioContinuato=False),
        ])
        self.assertIsNone(w["days"]["8"])
        self.assertEqual(w["days"]["1"], [[420, 1200]])

    def test_non_comunicato(self):
        self.assertIsNone(mimit_week([mimit_day(1, flagNonComunicato=True, flagOrarioContinuato=False)]))
        self.assertIsNone(mimit_week([]))
        self.assertIsNone(mimit_week(None))

    def test_valori_mancanti(self):
        w = mimit_week([mimit_day(1, oraAperturaOrarioContinuato="07:00", oraChiusuraOrarioContinuato=None)])
        self.assertIsNone(w)

    def test_apertura_uguale_chiusura(self):
        self.assertIsNone(mimit_week([mimit_day(1, oraAperturaOrarioContinuato="08:00", oraChiusuraOrarioContinuato="08:00")]))
        self.assertIsNone(mimit_week([mimit_day(1, oraAperturaOrarioContinuato="00:00", oraChiusuraOrarioContinuato="00:00")]))

    def test_non_interpretabile(self):
        self.assertIsNone(mimit_week([mimit_day(1, oraAperturaOrarioContinuato="xx", oraChiusuraOrarioContinuato="20:00")]))


class TestOsmHours(unittest.TestCase):
    def test_orario_normale(self):
        w = parse_osm_hours("Mo-Su 07:00-20:00")
        self.assertEqual(w["days"]["1"], [[420, 1200]])
        self.assertEqual(w["days"]["7"], [[420, 1200]])

    def test_pausa_pranzo(self):
        w = parse_osm_hours("Mo-Fr 07:00-12:30,15:00-19:30")
        self.assertEqual(w["days"]["1"], [[420, 750], [900, 1170]])
        self.assertNotIn("6", w["days"])

    def test_24_ore(self):
        w = parse_osm_hours("24/7")
        self.assertEqual(w["days"]["1"], [[0, 1440]])
        self.assertEqual(w["days"]["8"], [[0, 1440]])
        w = parse_osm_hours("Mo-Su 00:00-24:00")
        self.assertEqual(w["days"]["3"], [[0, 1440]])

    def test_chiusura_alle_24(self):
        w = parse_osm_hours("Mo-Sa 07:00-24:00")
        self.assertEqual(w["days"]["1"], [[420, 1440]])

    def test_oltre_mezzanotte(self):
        w = parse_osm_hours("Mo-Su 18:00-02:00")
        self.assertEqual(w["days"]["1"], [[1080, 1560]])
        w = parse_osm_hours("Mo-Su 06:10-00:45")
        self.assertEqual(w["days"]["4"], [[370, 1485]])

    def test_chiusura_a_mezzanotte_00(self):
        w = parse_osm_hours("Mo-Su 06:00-00:00")
        self.assertEqual(w["days"]["1"], [[360, 1440]])

    def test_domenica_lunedi(self):
        w = parse_osm_hours("Su 18:00-02:00; Mo 07:00-20:00")
        self.assertEqual(w["days"]["7"], [[1080, 1560]])
        self.assertEqual(w["days"]["1"], [[420, 1200]])

    def test_giorno_chiuso_dopo_notte_aperta(self):
        w = parse_osm_hours("Sa 18:00-02:00; Su off")
        self.assertEqual(w["days"]["6"], [[1080, 1560]])
        self.assertEqual(w["days"]["7"], "closed")

    def test_festivi(self):
        w = parse_osm_hours("Mo-Fr 07:00-19:00; Sa 08:00-12:00; Su off; PH off")
        self.assertEqual(w["days"]["8"], "closed")
        w = parse_osm_hours("Mo-Su,PH 08:00-12:00")
        self.assertEqual(w["days"]["8"], [[480, 720]])

    def test_mancante_o_non_interpretabile(self):
        self.assertIsNone(parse_osm_hours(""))
        self.assertIsNone(parse_osm_hours(None))
        self.assertIsNone(parse_osm_hours("sunrise-sunset"))
        self.assertIsNone(parse_osm_hours("unknown"))

    def test_apertura_uguale_chiusura(self):
        # 00:00-00:00 e 08:00-08:00 non dicono in modo univoco se l'impianto e' aperto.
        w = parse_osm_hours("Mo-Su,PH 00:00-00:00")
        self.assertIsNone(w["days"]["1"])
        self.assertIsNone(w["days"]["8"])
        w = parse_osm_hours("Mo-Su 08:00-08:00")
        self.assertIsNone(w["days"]["2"])
        w = parse_osm_hours("Mo-Su,PH 00:00-00:00,00:00-00:00")
        self.assertIsNone(w["days"]["1"])


class TestFedermetanoRanges(unittest.TestCase):
    def test_orario_normale(self):
        self.assertEqual(fm_ranges("06:00 - 22:00"), [[360, 1320]])

    def test_pausa_e_24(self):
        self.assertEqual(fm_ranges("00:00-06:30/19:30-24:00"), [[0, 390], [1170, 1440]])
        self.assertEqual(fm_ranges("H24"), [[0, 1440]])

    def test_oltre_mezzanotte(self):
        self.assertEqual(fm_ranges("18:00-02:00"), [[1080, 1440], [0, 120]])
        self.assertEqual(fm_ranges("19:00 - 08:00"), [[1140, 1440], [0, 480]])

    def test_chiuso_e_vuoto(self):
        self.assertEqual(fm_ranges("Chiuso"), "closed")
        self.assertIsNone(fm_ranges(""))

    def test_apertura_uguale_chiusura(self):
        # 00:00-00:00 nel parser Federmetano diventa 24 ore perche' la chiusura 00:00 e' trattata come 24:00.
        # 08:00-08:00 resta non interpretabile.
        self.assertEqual(fm_ranges("00:00-00:00"), [[0, 1440]])
        self.assertIsNone(fm_ranges("08:00-08:00"))


if __name__ == "__main__":
    unittest.main()
