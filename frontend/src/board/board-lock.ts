import * as L from "lonna"

/**
 * Schloss in der Werkzeugleiste. Gesperrt: Ziehen verschiebt keine Elemente (auch kein Vergrößern, keine Pfeil-
 * tasten, keine Verbindungsenden); Schwenken, Zoomen, Ansehen, Anlegen und Kommentieren gehen weiter. Gilt nur in
 * diesem Browserfenster, wird nicht gespeichert: jedes Öffnen eines Boards startet gesperrt (BoardView setzt zurück).
 */
export const boardLocked = L.atom(true)
