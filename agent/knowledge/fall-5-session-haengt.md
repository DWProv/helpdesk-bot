# Fall 5: „Meine Session hängt“

## Was der Nutzer sieht
- Der Desktop reagiert nicht mehr, Maus und Tastatur tun nichts.
- Nach einem Neustart der Workspace App landet er wieder im eingefrorenen Desktop.
- Manchmal: Einstellungen fehlen oder Outlook will neu eingerichtet werden (dann hängt oft noch eine alte Sitzung und sperrt das Profil, siehe Fall 4).

## Häufige Ursachen (für den Agenten)
- Die Sitzung ist nur **getrennt** (disconnected), nicht beendet. Bei der Neuanmeldung verbindet Citrix wieder mit genau dieser Sitzung.
- Ein Programm in der Sitzung hängt und blockiert alles.
- Der Desktop-Server selbst reagiert nicht mehr (dann hilft Abmelden nicht, Service Desk).

## Lösung
- Die hängende Sitzung abmelden. Danach startet bei der nächsten Anmeldung eine frische Sitzung.
- **Wichtig:** Alles, was in der alten Sitzung nicht gespeichert wurde, geht dabei verloren. Der Nutzer muss das vorher wissen und zustimmen.

## Wann übergeben
- Wenn die Abmeldung fehlschlägt, weil der Server nicht reagiert.
- Wenn das Problem nach der Abmeldung und Neuanmeldung bleibt.
