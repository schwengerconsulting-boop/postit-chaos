/**
 * Browser-Test (echtes Chrome) für Schloss und Startansicht:
 * - Beim Öffnen ist das Board gesperrt: Ziehen und Pfeiltasten verschieben kein Element. Nach Klick aufs Schloss schon.
 * - Das Board öffnet mit dem ganzen Inhalt eingepasst und mittig, auch wenn der Inhalt am Board-Rand liegt
 *   (vorher klemmte die Ansicht an den Rand, Inhalt stand oben links).
 *
 * Braucht Postgres (DATABASE_URL), das gebaute Frontend (npm run build:frontend) und ein installiertes Chrome.
 * Aufruf (im Repository-Ordner):
 *   DATABASE_URL=postgres://... TEST_TARGET=integration npx vitest --run --no-file-parallelism browser-schloss
 */
import fs from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { awaitSavingChanges } from "../../backend/src/board-state"
import { closeConnectionPool, initDB } from "../../backend/src/db"
import { startExpressServer } from "../../backend/src/express-server"

const TOKEN = "test-token-" + Math.random().toString(36).slice(2)
const PORT = 1396
const BASE = `http://127.0.0.1:${PORT}`
const ROOT = path.resolve(__dirname, "../..")
const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-assets-"))

let stop: (() => void) | undefined
let browser: any
let skipReason: string | null = null
const cwd = process.cwd()

async function api(method: string, p: string, body?: any) {
    const r = await fetch(BASE + "/v2" + p, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    return r.json() as Promise<any>
}

beforeAll(async () => {
    process.env.WHITEBOARD_API_TOKEN = TOKEN
    process.env.WHITEBOARD_LANGUAGE = "en"
    process.env.ASSETS_DIR = assetsDir
    process.env.PUBLIC_URL = BASE
    process.env.WHITEBOARD_SESSION_SECRET ??= "integrationstest-geheimnis-mindestens-32-zeichen"
    if (!fs.existsSync(path.join(ROOT, "frontend/dist"))) {
        skipReason = "frontend/dist fehlt (npm run build:frontend)"
        return
    }
    try {
        const { chromium } = await import("playwright-core")
        browser = await chromium.launch(
            process.env.WB_CHROME_PATH
                ? { executablePath: process.env.WB_CHROME_PATH, headless: true }
                : { channel: "chrome", headless: true },
        )
    } catch (e) {
        skipReason = "kein Chrome verfügbar: " + String(e).split("\n")[0]
        return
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
    if (!skipReason) {
        await awaitSavingChanges()
        closeConnectionPool()
    }
})

async function openBoard(url: string) {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage()
    await page.goto(url)
    await page.waitForSelector(".online .board")
    await page.waitForSelector("[data-itemid]")
    await page.waitForTimeout(800) // Startansicht wird nach dem ersten Rendern gesetzt
    return page
}

/** Mitte des Elements relativ zur Mitte der sichtbaren Board-Fläche, in Anteilen der Fläche. */
async function centerOffset(page: any, itemId: string) {
    const view = await page.locator(".scroll-container").boundingBox()
    const it = await page.locator(`[data-itemid="${itemId}"]`).boundingBox()
    return {
        dx: (it.x + it.width / 2 - (view.x + view.width / 2)) / view.width,
        dy: (it.y + it.height / 2 - (view.y + view.height / 2)) / view.height,
        width: it.width / view.width,
        height: it.height / view.height,
    }
}

async function dragBy(page: any, loc: any, dx: number, dy: number) {
    const b = await loc.boundingBox()
    const cx = b.x + b.width / 2
    const cy = b.y + b.height / 2
    await page.mouse.move(cx, cy)
    await page.mouse.down()
    for (let i = 1; i <= 8; i++) await page.mouse.move(cx + (dx * i) / 8, cy + (dy * i) / 8)
    await page.mouse.up()
    await page.waitForTimeout(500)
}

describe("Schloss", () => {
    it("gesperrt verschiebt Ziehen und Pfeiltaste nichts, nach Klick aufs Schloss schon", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Schloss" })
        const n = await api("POST", `/boards/${b.id}/sticky_notes`, {
            data: { content: "<p>Schlosstest</p>" },
            style: { fillColor: "light_yellow" },
            geometry: { width: 200 },
            position: { x: 400, y: 300 },
        })
        const pos = async () => (await api("GET", `/boards/${b.id}/items/${n.id}`)).position
        const p0 = await pos()
        const page = await openBoard(b.shareLink)
        const note = page.locator(`[data-itemid="${n.id}"]`)
        expect(await page.getAttribute('[data-testid="tool-lock"]', "aria-pressed")).toBe("true")

        // Gesperrt: Ziehen bewegt das Element nicht (schwenkt nur), Pfeiltaste auch nicht, keine Vergrößern-Ecken.
        await dragBy(page, note, 200, 120)
        await note.click()
        await page.waitForTimeout(200)
        expect(await page.locator(".corner-resize-drag").count()).toBe(0)
        for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight")
        await page.waitForTimeout(800)
        expect(await pos()).toMatchObject({ x: p0.x, y: p0.y })

        // Entsperrt: Ziehen verschiebt das Element.
        await page.click('[data-testid="tool-lock"]')
        expect(await page.getAttribute('[data-testid="tool-lock"]', "aria-pressed")).toBe("false")
        await dragBy(page, note, 200, 120)
        await page.waitForTimeout(800)
        const p1 = await pos()
        expect(p1.x).toBeGreaterThan(p0.x + 50)
        expect(p1.y).toBeGreaterThan(p0.y + 30)

        // Neu öffnen: wieder gesperrt (kein Merken).
        const page2 = await openBoard(b.shareLink)
        expect(await page2.getAttribute('[data-testid="tool-lock"]', "aria-pressed")).toBe("true")
    }, 60000)
})

describe("Startansicht", () => {
    it("hohe Spalte am linken Board-Rand steht mittig und ganz im Bild", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Startansicht Rand" })
        // API-Ursprung liegt bei 50/25 em, 40 px je em: Spalte x 50–60 em, y 30–550 em (eine sehr hohe Spalte am linken Rand).
        const s = await api("POST", `/boards/${b.id}/shapes`, {
            data: { shape: "rectangle", content: "<p>Spalte</p>" },
            geometry: { width: 400, height: 20800 },
            position: { x: 200, y: 10600 },
        })
        const page = await openBoard(b.shareLink)
        const o = await centerOffset(page, s.id)
        expect(Math.abs(o.dx)).toBeLessThan(0.03)
        expect(Math.abs(o.dy)).toBeLessThan(0.03)
        expect(o.height).toBeLessThanOrEqual(1)
        expect(o.height).toBeGreaterThan(0.8) // eingepasst, nicht winzig
        // Das Polster lässt die Seite selbst nicht scrollen (nur die Board-Fläche)
        const doc = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight])
        expect(doc[0]).toBeLessThanOrEqual(doc[2])
        expect(doc[1]).toBeLessThanOrEqual(doc[3])
    }, 60000)

    it("Inhalt in der Ecke unten rechts steht mittig", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Startansicht Ecke" })
        const n = await api("POST", `/boards/${b.id}/sticky_notes`, {
            data: { content: "<p>Ecke</p>" },
            style: { fillColor: "light_yellow" },
            geometry: { width: 200 },
            position: { x: 29200, y: 22200 }, // Mitte bei 780/580 em, Board 800×600 em
        })
        const page = await openBoard(b.shareLink)
        const o = await centerOffset(page, n.id)
        expect(Math.abs(o.dx)).toBeLessThan(0.03)
        expect(Math.abs(o.dy)).toBeLessThan(0.03)
    }, 60000)

    it("Inhalt über das ganze Board (Zoom-Untergrenze greift) steht trotzdem mittig", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Startansicht Zoomgrenze" })
        // Zwei Notizen in gegenüberliegenden Ecken: Einpassen bräuchte Zoom < 0,1, die Grenze hält ihn bei 0,1.
        const mk = (x: number, y: number) =>
            api("POST", `/boards/${b.id}/sticky_notes`, {
                data: { content: "<p>Ecke</p>" },
                style: { fillColor: "light_yellow" },
                geometry: { width: 200 },
                position: { x, y },
            })
        const a = await mk(-1800, -800)
        const z = await mk(29200, 22200)
        const page = await openBoard(b.shareLink)
        const view = await page.locator(".scroll-container").boundingBox()
        const ba = await page.locator(`[data-itemid="${a.id}"]`).boundingBox()
        const bz = await page.locator(`[data-itemid="${z.id}"]`).boundingBox()
        const mx = (ba.x + ba.width / 2 + bz.x + bz.width / 2) / 2
        const my = (ba.y + ba.height / 2 + bz.y + bz.height / 2) / 2
        expect(Math.abs((mx - (view.x + view.width / 2)) / view.width)).toBeLessThan(0.03)
        expect(Math.abs((my - (view.y + view.height / 2)) / view.height)).toBeLessThan(0.03)
    }, 60000)

    it("Klick in die Mitte legt eine Notiz genau dort an (Koordinaten stimmen mit Polster)", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Koordinaten" })
        const n = await api("POST", `/boards/${b.id}/sticky_notes`, {
            data: { content: "<p>Bezug</p>" },
            style: { fillColor: "light_yellow" },
            geometry: { width: 200 },
            position: { x: 0, y: 0 },
        })
        const page = await openBoard(b.shareLink)
        const ref = await page.locator(`[data-itemid="${n.id}"]`).boundingBox()
        // Werkzeug Notiz, dann 300 px rechts neben die Bezugsnotiz klicken
        await page.click('[data-testid="tool-note"]').catch(() => page.keyboard.press("n"))
        await page.waitForTimeout(200)
        const clickX = ref.x + ref.width / 2 + 300
        const clickY = ref.y + ref.height / 2
        await page.mouse.click(clickX, clickY)
        await page.waitForTimeout(800)
        const ids: string[] = await page.locator("[data-itemid]").evaluateAll((els: Element[]) => els.map((e) => e.getAttribute("data-itemid")!))
        const newId = ids.find((i) => i !== n.id)
        expect(newId).toBeTruthy()
        const nb = await page.locator(`[data-itemid="${newId}"]`).boundingBox()
        // Die neue Notiz liegt dort, wo geklickt wurde (Mitte oder Ecke je nach Anlege-Logik, aber im Umkreis)
        expect(Math.abs(nb.x - clickX)).toBeLessThan(nb.width + 5)
        expect(Math.abs(nb.y - clickY)).toBeLessThan(nb.height + 5)
    }, 60000)
})

describe("Werkzeugleiste ein-/ausblenden", () => {
    async function openWith(url: string, viewport: { width: number; height: number }) {
        const page = await (await browser.newContext({ viewport, hasTouch: viewport.width < 700, isMobile: viewport.width < 700 })).newPage()
        await page.goto(url)
        await page.waitForSelector(".online .board")
        await page.waitForTimeout(500)
        return page
    }

    it("Desktop startet ausgeklappt, Klick blendet aus (Schloss bleibt), Klick blendet wieder ein", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Leiste Desktop" })
        const page = await openWith(b.shareLink, { width: 1400, height: 900 })
        expect(await page.isVisible('[data-testid="tool-note"]')).toBe(true)
        await page.click('[data-testid="tool-toggle"]')
        expect(await page.isVisible('[data-testid="tool-note"]')).toBe(false)
        expect(await page.isVisible('[data-testid="tool-lock"]')).toBe(true)
        const h = (await page.locator('[data-testid="toolbar"]').boundingBox()).height
        expect(h).toBeLessThan(120)
        await page.click('[data-testid="tool-toggle"]')
        expect(await page.isVisible('[data-testid="tool-note"]')).toBe(true)
    }, 60000)

    it("Handy startet eingeklappt, Tippen blendet ein", async (ctx) => {
        if (skipReason) return ctx.skip()
        const b = await api("POST", "/boards", { name: "Browsertest Leiste Handy" })
        const page = await openWith(b.shareLink, { width: 390, height: 844 })
        expect(await page.isVisible('[data-testid="tool-toggle"]')).toBe(true)
        expect(await page.isVisible('[data-testid="tool-note"]')).toBe(false)
        await page.tap('[data-testid="tool-toggle"]')
        expect(await page.isVisible('[data-testid="tool-note"]')).toBe(true)
    }, 60000)
})
