import fs from "fs"
import path from "path"
import sharp from "sharp"
import * as uuid from "uuid"

/**
 * WebP-Varianten je Bild (480 px breit, 1440 px breit, volle Pixel), damit Boards mit großen Screenshots schnell öffnen.
 * Das Original bleibt unverändert liegen; die Varianten stehen in ASSETS_DIR/.varianten/<id>.<stufe>.webp
 * (Punkt-Ordner: passt nie auf ASSET_ID_RE, ist also nicht als Asset abrufbar). Asset-IDs sind Inhalts-Hashes,
 * deshalb ändern sich auch die Varianten nie.
 */
export const VARIANTEN = ["480", "1440", "voll"] as const
export type Variante = (typeof VARIANTEN)[number]

const BREITE: Record<Variante, number | null> = { "480": 480, "1440": 1440, voll: null }
const QUALITAET: Record<Variante, number> = { "480": 75, "1440": 82, voll: 82 }
/** WebP kann höchstens 16.383 px Kantenlänge. */
const WEBP_MAX = 16383
/** Größere Bilder bleiben ohne Variante (Speicherbedarf beim Umrechnen: etwa 8 Byte je Pixel). */
export const MAX_PIXEL = 50_000_000

sharp.cache(false)
sharp.concurrency(2)
// Nur PNG, JPEG und WebP aus Dateien laden; SVG, PDF, TIFF usw. sperrt libvips für diesen Prozess.
sharp.block({ operation: ["VipsForeignLoad"] })
sharp.unblock({ operation: ["VipsForeignLoadPngFile", "VipsForeignLoadJpegFile", "VipsForeignLoadWebpFile"] })

export function istVariante(w: unknown): w is Variante {
    return typeof w === "string" && (VARIANTEN as readonly string[]).includes(w)
}

export function variantenPfad(dir: string, id: string, v: Variante) {
    return path.join(dir, ".varianten", `${id}.${v}.webp`)
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Umrechenbar sind nur unbewegte PNG, JPEG und WebP (an den ersten Bytes erkannt). GIF, APNG, bewegtes WebP, Video, SVG: nein. */
export function istUmrechenbar(kopf: Buffer): boolean {
    if (kopf.length >= 8 && kopf.subarray(0, 8).equals(PNG_SIG)) {
        const actl = kopf.indexOf("acTL", 8, "latin1")
        const idat = kopf.indexOf("IDAT", 8, "latin1")
        return actl < 0 || (idat >= 0 && idat < actl)
    }
    if (kopf.length >= 3 && kopf[0] === 0xff && kopf[1] === 0xd8 && kopf[2] === 0xff) return true
    if (
        kopf.length >= 21 &&
        kopf.subarray(0, 4).toString("latin1") === "RIFF" &&
        kopf.subarray(8, 12).toString("latin1") === "WEBP"
    ) {
        const art = kopf.subarray(12, 16).toString("latin1")
        if (art === "VP8X") return (kopf[20] & 0x02) === 0 // Animations-Bit
        return art === "VP8 " || art === "VP8L"
    }
    return false
}

async function kopfLesen(datei: string): Promise<Buffer> {
    const fh = await fs.promises.open(datei, "r")
    try {
        const buf = Buffer.alloc(64 * 1024)
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
        return buf.subarray(0, bytesRead)
    } finally {
        await fh.close()
    }
}

/** Zielbreite: Stufe, nie größer als das Original, beide Kanten höchstens 16.383 px. */
export function zielBreite(v: Variante, breite: number, hoehe: number): number {
    const wunsch = Math.min(BREITE[v] ?? breite, breite)
    const k = Math.min(wunsch / breite, WEBP_MAX / breite, WEBP_MAX / hoehe)
    return Math.max(1, Math.floor(breite * k))
}

/** Assets, die sich nicht umrechnen lassen (Art oder Fehler); bleibt bis zum Neustart gemerkt. */
const nichtUmrechenbar = new Set<string>()

async function rechne(dir: string, id: string, v: Variante): Promise<boolean> {
    const ziel = variantenPfad(dir, id, v)
    if (fs.existsSync(ziel)) return true
    const quelle = path.join(dir, id)
    if (!istUmrechenbar(await kopfLesen(quelle))) {
        nichtUmrechenbar.add(id)
        return false
    }
    const meta = await sharp(quelle, { limitInputPixels: MAX_PIXEL }).metadata()
    const breite = meta.autoOrient?.width ?? meta.width
    const hoehe = meta.autoOrient?.height ?? meta.height
    if (!breite || !hoehe) throw new Error("no dimensions")
    await fs.promises.mkdir(path.dirname(ziel), { recursive: true, mode: 0o700 })
    const tmp = path.join(path.dirname(ziel), `.${id}.${v}.${uuid.v4()}.part`)
    try {
        await sharp(quelle, { limitInputPixels: MAX_PIXEL })
            .autoOrient()
            .resize({ width: zielBreite(v, breite, hoehe) })
            .webp({ quality: QUALITAET[v] })
            .toFile(tmp)
        await fs.promises.rename(tmp, ziel)
    } catch (e) {
        await fs.promises.unlink(tmp).catch(() => {})
        throw e
    }
    return true
}

// Eine Umrechnung zur Zeit (Speicher). Angefragte Bilder ("vorne") vor dem Nachrechnen im Hintergrund ("hinten").
const vorne: Array<() => void> = []
const hinten: Array<() => void> = []
let laeuft = false
const inArbeit = new Map<string, { promise: Promise<boolean>; vorziehen: () => void }>()

function weiter() {
    if (laeuft) return
    const naechster = vorne.shift() ?? hinten.shift()
    if (!naechster) return
    laeuft = true
    naechster()
}

function einreihen(dir: string, id: string, v: Variante, eilig: boolean): Promise<boolean> {
    const key = `${id}/${v}`
    const da = inArbeit.get(key)
    if (da) {
        if (eilig) da.vorziehen()
        return da.promise
    }
    let start!: () => void
    const promise = new Promise<boolean>((resolve) => {
        start = () => {
            rechne(dir, id, v)
                .catch((e) => {
                    console.error(`bild-varianten: ${id} ${v} not converted: ${e?.message ?? e}`)
                    nichtUmrechenbar.add(id)
                    return false
                })
                .then(resolve)
                .finally(() => {
                    inArbeit.delete(key)
                    laeuft = false
                    weiter()
                })
        }
    })
    const vorziehen = () => {
        const i = hinten.indexOf(start)
        if (i >= 0) {
            hinten.splice(i, 1)
            vorne.push(start)
        }
    }
    inArbeit.set(key, { promise, vorziehen })
    ;(eilig ? vorne : hinten).push(start)
    weiter()
    return promise
}

/**
 * Pfad der fertigen Variante, sonst null. Fehlt sie, wird sie vorgezogen umgerechnet, aber nicht abgewartet:
 * die Anfrage bekommt dann das Original (kein Warten beim ersten Öffnen).
 */
export function varianteOderNull(dir: string, id: string, v: Variante): string | null {
    const ziel = variantenPfad(dir, id, v)
    if (fs.existsSync(ziel)) return ziel
    if (!nichtUmrechenbar.has(id)) void einreihen(dir, id, v, true)
    return null
}

/** Alle drei Varianten eines Assets im Hintergrund erzeugen (nach dem Hochladen). Ergebnis: Anzahl vorhandener Varianten. */
export async function variantenErzeugen(dir: string, id: string, eilig = false): Promise<number> {
    const ok = await Promise.all(VARIANTEN.map((v) => einreihen(dir, id, v, eilig)))
    return ok.filter(Boolean).length
}

/** Beim Start: fehlende Varianten aller vorhandenen Assets nachrechnen, kleinste Stufe zuerst. Originale bleiben, nichts wird gelöscht. */
export async function nachrechnen(
    dir: string,
    istAsset: (name: string) => boolean,
): Promise<{ assets: number; erzeugt: number; ohne: number }> {
    const ids = (await fs.promises.readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isFile() && istAsset(e.name))
        .map((e) => e.name)
    const offen: Array<Promise<boolean>> = []
    for (const v of VARIANTEN) {
        for (const id of ids) {
            if (!fs.existsSync(variantenPfad(dir, id, v))) offen.push(einreihen(dir, id, v, false))
        }
    }
    const erg = await Promise.all(offen)
    return { assets: ids.length, erzeugt: erg.filter(Boolean).length, ohne: erg.filter((x) => !x).length }
}

/** Nur für Tests: Merkliste zurücksetzen. */
export function _zuruecksetzen() {
    nichtUmrechenbar.clear()
}
