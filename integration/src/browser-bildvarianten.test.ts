/**
 * Bildvarianten: Boards mit großen Bildern öffnen schnell.
 * - HTTP: nach dem Upload gibt es /assets/<id>?w=480|1440|voll als WebP mit dauerhaftem Cache; das Original bleibt
 *   unverändert abrufbar. Ungültige Stufe 400, fremdes Board 403 (gleiche Zugriffsprüfung wie das Original),
 *   GIF bekommt keine Variante (Original, nicht dauerhaft gecacht).
 * - Browser (echtes Chrome): beim Öffnen lädt das Board nur die 480er; nach dem Reinzoomen zeigt das sichtbare Bild
 *   eine größere Stufe.
 *
 * Braucht Postgres (DATABASE_URL), das gebaute Frontend (npm run build:frontend) und für den Browser-Teil Chrome.
 * Aufruf (im Repository-Ordner):
 *   DATABASE_URL=postgres://... TEST_TARGET=integration npx vitest --run --no-file-parallelism browser-bildvarianten
 */
import fs from "fs"
import os from "os"
import path from "path"
import sharp from "sharp"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { awaitSavingChanges } from "../../backend/src/board-state"
import { closeConnectionPool, initDB } from "../../backend/src/db"
import { startExpressServer } from "../../backend/src/express-server"
import { signSession } from "../../backend/src/zugang/cookie-session"

const TOKEN = "test-token-" + Math.random().toString(36).slice(2)
const PORT = 1397
const BASE = `http://127.0.0.1:${PORT}`
const ROOT = path.resolve(__dirname, "../..")
const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-assets-"))
const DAUERHAFT = "private, max-age=31536000, immutable"

let stop: (() => void) | undefined
let browser: any
let noBrowser: string | null = null
const cwd = process.cwd()
const adminCookie = () => "wb_session=" + signSession({ r: "admin", e: Math.floor(Date.now() / 1000) + 600 })

async function api(method: string, p: string, body?: any) {
    const r = await fetch(BASE + "/v2" + p, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    return r.json() as Promise<any>
}

/** Bild mit Rauschen (lässt sich nicht beliebig klein packen), Farbe je Nummer, damit jedes Bild eine eigene Asset-ID hat. */
async function bild(w: number, h: number, nr: number, format: "png" | "gif" = "png"): Promise<Buffer> {
    const rausch = Buffer.alloc(w * h * 3)
    for (let i = 0; i < rausch.length; i++) rausch[i] = (i * 7919 + nr * 104729 + ((i / 3) | 0) * 31) & 0xff
    const s = sharp(rausch, { raw: { width: w, height: h, channels: 3 } })
    return format === "png" ? s.png({ compressionLevel: 1 }).toBuffer() : s.gif().toBuffer()
}

/** Maße lesen. Der Server-Teil (gleicher Prozess) sperrt in sharp alle Lader außer PNG/JPEG/WebP aus Dateien, darum über eine Datei. */
async function bildInfo(buf: Buffer) {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-info-")), "x")
    fs.writeFileSync(f, buf)
    return sharp(f).metadata()
}

async function hochladen(boardId: string, buf: Buffer, typ: string, x: number, y: number, breite: number) {
    const form = new FormData()
    form.append("resource", new Blob([new Uint8Array(buf)], { type: typ }), "bild")
    form.append(
        "data",
        new Blob([JSON.stringify({ position: { x, y }, geometry: { width: breite } })], { type: "application/json" }),
    )
    const r = await fetch(`${BASE}/v2/boards/${boardId}/images`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: form,
    })
    expect(r.status).toBe(201)
    const json: any = await r.json()
    return {
        itemId: json.id as string,
        url: json.data.imageUrl as string,
        assetId: new URL(json.data.imageUrl).pathname.split("/").pop()!,
    }
}

async function holen(url: string, cookie = adminCookie()) {
    return fetch(url, { headers: { cookie }, redirect: "manual" })
}

/** Wartet, bis alle drei Varianten als WebP geliefert werden (Umrechnung läuft nach dem Upload im Hintergrund). */
async function variantenFertig(url: string, ms = 30000) {
    const ende = Date.now() + ms
    while (Date.now() < ende) {
        let alle = true
        for (const w of ["480", "1440", "voll"]) {
            const r = await holen(`${url}?w=${w}`)
            await r.arrayBuffer()
            if (r.headers.get("content-type") !== "image/webp") alle = false
        }
        if (alle) return true
        await new Promise((r) => setTimeout(r, 200))
    }
    return false
}

/** Gast-Sitzung über den Freigabelink des Boards. */
async function gastCookie(shareLink: string): Promise<string> {
    const r = await fetch(shareLink, { redirect: "manual" })
    const set = r.headers.get("set-cookie") ?? ""
    const m = /wb_session=[^;]+/.exec(set)
    if (!m) throw new Error(`kein Sitzungs-Cookie vom Freigabelink (${r.status})`)
    return m[0]
}

beforeAll(async () => {
    process.env.WHITEBOARD_API_TOKEN = TOKEN
    process.env.WHITEBOARD_LANGUAGE = "en"
    process.env.ASSETS_DIR = assetsDir
    process.env.PUBLIC_URL = BASE
    process.env.WHITEBOARD_SESSION_SECRET ??= "integrationstest-geheimnis-mindestens-32-zeichen"
    if (!fs.existsSync(path.join(ROOT, "frontend/dist"))) noBrowser = "frontend/dist fehlt (npm run build:frontend)"
    else {
        try {
            const { chromium } = await import("playwright-core")
            browser = await chromium.launch(
                process.env.WB_CHROME_PATH
                    ? { executablePath: process.env.WB_CHROME_PATH, headless: true }
                    : { channel: "chrome", headless: true },
            )
        } catch (e) {
            noBrowser = "kein Chrome verfügbar: " + String(e).split("\n")[0]
        }
    }
    await initDB("./backend")
    process.chdir(path.join(ROOT, "backend")) // express liefert ../frontend/dist relativ zum Arbeitsordner
    stop = startExpressServer(PORT)
    await new Promise((r) => setTimeout(r, 300))
})

afterAll(async () => {
    await browser?.close()
    stop?.()
    process.chdir(cwd)
    await awaitSavingChanges()
    closeConnectionPool()
    fs.rmSync(assetsDir, { recursive: true, force: true })
})

describe("Bildvarianten über HTTP", () => {
    it("Upload: drei WebP-Stufen mit dauerhaftem Cache, Original unverändert; ?w=foo 400; fremdes Board 403; GIF ohne Variante", async () => {
        const a = await api("POST", "/boards", { name: "Varianten A" })
        const b = await api("POST", "/boards", { name: "Varianten B" })
        const png = await bild(2000, 1000, 1)
        const up = await hochladen(a.id, png, "image/png", 0, 0, 600)
        expect(await variantenFertig(up.url)).toBe(true)

        for (const [w, breite] of [
            ["480", 480],
            ["1440", 1440],
            ["voll", 2000],
        ] as const) {
            const r = await holen(`${up.url}?w=${w}`)
            expect(r.status).toBe(200)
            expect(r.headers.get("content-type")).toBe("image/webp")
            expect(r.headers.get("cache-control")).toBe(DAUERHAFT)
            expect(r.headers.get("content-security-policy")).toContain("sandbox")
            const meta = await bildInfo(Buffer.from(await r.arrayBuffer()))
            expect(meta.format).toBe("webp")
            expect(meta.width).toBe(breite)
        }
        // Original bleibt Byte für Byte erhalten und ist ebenfalls dauerhaft cachebar (Asset-ID = Inhalts-Hash)
        const orig = await holen(up.url)
        expect(orig.status).toBe(200)
        expect(orig.headers.get("cache-control")).toBe(DAUERHAFT)
        expect(Buffer.from(await orig.arrayBuffer()).equals(png)).toBe(true)
        expect(fs.readFileSync(path.join(assetsDir, up.assetId)).equals(png)).toBe(true)

        // Negativfälle
        expect((await holen(`${up.url}?w=foo`)).status).toBe(400)
        expect((await holen(`${up.url}?w=480&w=1440`)).status).toBe(400)
        expect((await fetch(`${up.url}?w=480`)).status).toBe(401) // ohne Sitzung
        const fremd = await gastCookie(b.shareLink)
        expect((await holen(`${up.url}?w=480`, fremd)).status).toBe(403)
        const eigen = await gastCookie(a.shareLink)
        const gast = await holen(`${up.url}?w=480`, eigen)
        expect(gast.status).toBe(200)
        expect(gast.headers.get("content-type")).toBe("image/webp")
        // Varianten-Ordner ist kein Asset
        expect((await holen(`${BASE}/assets/.varianten`)).status).toBe(400)

        // GIF: keine Variante, Original mit no-cache (kein dauerhaftes Merken einer Ersatzantwort)
        const gif = await bild(600, 300, 2, "gif")
        const g = await hochladen(a.id, gif, "image/gif", 900, 0, 300)
        await new Promise((r) => setTimeout(r, 500))
        const gr = await holen(`${g.url}?w=480`)
        expect(gr.status).toBe(200)
        expect(gr.headers.get("content-type")).toBe("image/gif")
        expect(gr.headers.get("cache-control")).toBe("private, no-cache")
        expect(Buffer.from(await gr.arrayBuffer()).equals(gif)).toBe(true)
        expect(fs.existsSync(path.join(assetsDir, ".varianten", `${g.assetId}.480.webp`))).toBe(false)
    }, 60000)
})

describe("Bildvarianten im Browser", () => {
    it("beim Öffnen nur 480er; Reinzoomen auf ein Bild lädt eine größere Stufe und zeigt sie an", async (ctx) => {
        if (noBrowser) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Bildvarianten" })
        // 3 × 2 große Bilder: eingepasst ist jedes nur ein paar hundert Pixel breit
        const bilder: Array<{ itemId: string; url: string; assetId: string }> = []
        for (let i = 0; i < 6; i++) {
            const png = await bild(2400, 1600, 10 + i)
            bilder.push(
                await hochladen(b.id, png, "image/png", 300 + (i % 3) * 900, 300 + Math.floor(i / 3) * 650, 800),
            )
        }
        for (const x of bilder) expect(await variantenFertig(x.url)).toBe(true)

        const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage()
        const anfragen: string[] = []
        page.on("request", (r: any) => {
            const u = new URL(r.url())
            if (u.pathname.startsWith("/assets/")) anfragen.push(u.pathname + u.search)
        })
        await page.goto(b.shareLink)
        await page.waitForSelector(".online .board")
        await page.waitForSelector('[data-testid^="image-"] img')
        await page.waitForTimeout(1500) // Startansicht + entprellte Sicht (150 ms) + mögliches Hochschalten
        const breiteAmAnfang = (await page.locator(`[data-testid="image-${bilder[0].itemId}"]`).boundingBox()).width
        expect(breiteAmAnfang).toBeLessThan(480)
        const beimOeffnen = [...anfragen]
        expect(beimOeffnen.length).toBeGreaterThanOrEqual(6)
        for (const u of beimOeffnen) expect(u).toMatch(/\?w=480$/)
        for (const x of bilder) expect(beimOeffnen).toContain(`/assets/${x.assetId}?w=480`)

        // Auf das erste Bild zoomen (Strg + Mausrad), bis es deutlich breiter als 480 px ist
        const ziel = page.locator(`[data-testid="image-${bilder[0].itemId}"]`)
        for (let runde = 0; runde < 12; runde++) {
            const box = await ziel.boundingBox()
            if (box.width > 1000) break
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
            await page.keyboard.down("Control")
            for (let i = 0; i < 10; i++) await page.mouse.wheel(0, -8)
            await page.keyboard.up("Control")
            await page.waitForTimeout(150)
        }
        const breiteGezoomt = (await ziel.boundingBox()).width
        expect(breiteGezoomt).toBeGreaterThan(480)
        await page.waitForFunction(
            (id: string) =>
                /\?w=(1440|voll)$/.test(
                    document.querySelector(`[data-testid="image-${id}"] img`)?.getAttribute("src") ?? "",
                ),
            bilder[0].itemId,
            { timeout: 5000 },
        )
        const groesser = anfragen.slice(beimOeffnen.length)
        expect(groesser.some((u) => u.startsWith(`/assets/${bilder[0].assetId}?w=`) && !u.endsWith("?w=480"))).toBe(
            true,
        )
        // nie das Original ohne Stufe
        for (const u of anfragen) expect(u).toMatch(/\?w=(480|1440|voll)$/)
        // das sichtbare Bild ist geladen (nicht leer) und hat die Pixel der größeren Stufe
        const nat = await page.$eval(`[data-testid="image-${bilder[0].itemId}"] img`, (img: any) => ({
            w: img.naturalWidth,
            fertig: img.complete,
        }))
        expect(nat.fertig).toBe(true)
        expect(nat.w).toBeGreaterThanOrEqual(1440)
        await page.screenshot({ path: path.join(os.tmpdir(), "wb-bildvarianten-gezoomt.png") })
    }, 90000)
})
