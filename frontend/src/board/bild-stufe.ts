import { overlaps, Rect } from "../../../common/src/geometry"

/** Bildvarianten des Servers (/assets/<id>?w=…): 0 = 480 px breit, 1 = 1440 px breit, 2 = volle Pixel. */
export type Stufe = 0 | 1 | 2
const NAMEN = ["480", "1440", "voll"] as const

/** Stufe für die tatsächlich gebrauchte Breite in Gerätepixeln (angezeigte Breite × devicePixelRatio). */
export function stufeFuer(geraetePixel: number): Stufe {
    if (geraetePixel <= 480) return 0
    if (geraetePixel <= 1440) return 1
    return 2
}

const LOKALES_ASSET = /^\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/

/** URL der Variante. Nur für Bilder aus dem eigenen Speicher; Daten-URLs (Upload läuft) und Fremdes bleiben unverändert. */
export function variantenUrl(src: string, stufe: Stufe): string {
    return LOKALES_ASSET.test(src) ? `${src}?w=${NAMEN[stufe]}` : src
}

/** Sichtbar = überlappt die Sicht, erweitert um eine halbe Sichtbreite/-höhe je Seite (Vorladen kurz vor dem Rand). */
export function imSichtbereich(bild: Rect, sicht: Rect): boolean {
    if (!(sicht.width > 0) || !(sicht.height > 0)) return false
    const rand = { x: sicht.width / 2, y: sicht.height / 2 }
    return overlaps(bild, {
        x: sicht.x - rand.x,
        y: sicht.y - rand.y,
        width: sicht.width + 2 * rand.x,
        height: sicht.height + 2 * rand.y,
    })
}
