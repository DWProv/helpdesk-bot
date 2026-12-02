# Fall 2: „Desktop momentan nicht verfügbar“

## Was der Nutzer sieht
- In der Citrix Workspace App: „Der Desktop ist momentan nicht verfügbar“ oder „Das Starten ist fehlgeschlagen“.
- Der Start dauert sehr lange und bricht dann ab.

## Häufige Ursachen (für den Agenten)
- **Pool voll:** Alle Desktop-Server haben ihre maximale Zahl an Sitzungen erreicht. Typisch morgens zwischen 7 und 9 Uhr.
- **Server fahren noch hoch:** Bei automatischer Skalierung werden morgens weitere Server gestartet. Das dauert einige Minuten.
- **Server in Wartung:** Ein Teil der Server ist für Updates aus dem Betrieb genommen.
- **Server nicht registriert:** Ein Server läuft, meldet sich aber nicht beim Citrix-Broker an. Das ist ein Fall für den Service Desk.

## Was der Nutzer selbst tun kann
- Einige Minuten warten und erneut versuchen, wenn Server gerade hochfahren.
- Die Workspace App einmal schließen und neu öffnen.

## Wann übergeben
- Wenn freie Kapazität angezeigt wird, der Start aber trotzdem scheitert.
- Wenn der Pool voll ist und nichts hochfährt.
- Wenn kein einziger Server bereit ist (vermutlich Störung).
