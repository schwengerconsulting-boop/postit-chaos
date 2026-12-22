/**
 * Browser-Test (echtes Chrome, Handyformat, echte Touch-Gesten) für das Bewegen am Handy:
 * - Wischen schwenkt genau um den Fingerweg, egal ob auf leerer Fläche, neben dem Board oder auf einem Element.
 *   Vorher scrollte auf Elementen zusätzlich der Browser mit, die Ansicht landete viel zu weit.
 * - Schnelles Wischen legt keine Notiz an, Wischen über eine Notiz wählt nichts aus und öffnet keinen Editor.
 * - Tippen wählt aus, zweites Tippen bearbeitet, doppeltes Tippen auf die Fläche legt eine Notiz an.
 *
 * Braucht Postgres (DATABASE_URL), das gebaute Frontend (npm run build:frontend) und ein installiertes Chrome.
 * Aufruf (im Repository-Ordner):
 *   DATABASE_URL=postgres://... TEST_TARGET=integration npx vitest --run --no-file-parallelism browser-handy
 */
import fs from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { awaitSavingChanges, getBoard, updateBoards } from "../../backend/src/board-state"
import { newContainer, newNote } from "../../common/src/domain"
import { closeConnectionPool, initDB } from "../../backend/src/db"
import { startExpressServer } from "../../backend/src/express-server"

const TOKEN = "test-token-" + Math.random().toString(36).slice(2)
const PORT = 1391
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

type Pt = [number, number]

async function handy() {
    const b = await api("POST", "/boards", { name: "Browsertest Handy" })
    const ids: string[] = []
    for (const [x, y] of [
        [0, 0],
        [1200, 0],
        [0, 1800],
        [1200, 1800],
    ]) {
        const n = await api("POST", `/boards/${b.id}/sticky_notes`, {
            data: { content: "<p>Notiz</p>" },
            geometry: { width: 700 },
            position: { x, y },
        })
        ids.push(n.id)
    }
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const page = await ctx.newPage()
    await page.goto(b.shareLink)
    await page.waitForSelector(".online .board")
    await page.waitForSelector("[data-itemid]")
    await page.waitForTimeout(800)
    const cdp = await ctx.newCDPSession(page)
    const touch = (type: string, pts: Pt[]) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) })
    const note = page.locator(`[data-itemid="${ids[0]}"]`)
    const pos = async () => {
        const r = await note.boundingBox()
        return { x: r.x, y: r.y, mitte: [r.x + r.width / 2, r.y + r.height / 2] as Pt }
    }
    return {
        boardId: b.id as string,
        page,
        pos,
        touch,
        apiPos: async () => (await api("GET", `/boards/${b.id}/items/${ids[0]}`)).position,
        anzahl: () => page.locator("[data-itemid]").count(),
        ausgewaehlt: () => page.locator("[data-itemid].selected").count(),
        editorOffen: () => page.evaluate(() => !!document.activeElement?.closest(".ql-editor")),
        async wische([x, y]: Pt, dx: number, dy: number, { schritte = 10, halten = 120 } = {}) {
            await touch("touchStart", [[x, y]])
            for (let i = 1; i <= schritte; i++) {
                await touch("touchMove", [[x + (dx * i) / schritte, y + (dy * i) / schritte]])
                await page.waitForTimeout(12)
            }
            if (halten) await page.waitForTimeout(halten)
            await touch("touchEnd", [])
        },
        async tippe(p: Pt) {
            await touch("touchStart", [p])
            await page.waitForTimeout(40)
            await touch("touchEnd", [])
        },
    }
}

const nahe = (ist: number, soll: number) => expect(Math.abs(ist - soll)).toBeLessThanOrEqual(1.5)

describe("Handy: Wischen", () => {
    it("schwenkt genau um den Fingerweg: Fläche, Rand neben dem Board, Element, mit Schwung", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        const miss = async (start: Pt | "element", dx: number, dy: number, opt = {}) => {
            const p0 = await h.pos()
            await h.wische(start === "element" ? p0.mitte : start, dx, dy, opt)
            await h.page.waitForTimeout(700) // etwaigen Nachlauf abwarten
            const p1 = await h.pos()
            nahe(p1.x - p0.x, dx)
            nahe(p1.y - p0.y, dy)
        }
        await miss([195, 430], 0, -120)
        await miss("element", 0, 120)
        await miss("element", 80, 90)
        await miss("element", -80, 100, { schritte: 5, halten: 0 })
        await miss([195, 430], -24, -36, { schritte: 90 }) // ganz langsam: Schritte unter einem halben Pixel
        // Board weit nach rechts schieben, dann auf der leeren Fläche links daneben wischen
        await h.page.evaluate(() => (document.querySelector(".scroll-container")!.scrollLeft = 0))
        const rand: Pt = [20, 430]
        expect(await h.page.evaluate(([x, y]: Pt) => !!document.elementFromPoint(x, y)?.closest(".board"), rand)).toBe(
            false,
        )
        await miss(rand, -60, -100, { schritte: 5, halten: 0 })
    }, 60000)

    it("zwei Finger, dann mit einem weiter: kein Sprung", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        const p0 = await h.pos()
        // CDP kann einen einzelnen Finger nicht loslassen, darum hier die Ereignisse direkt auf der Fläche
        await h.page.evaluate(() => {
            const target = document.querySelector(".board")!
            const send = (type: string, touches: number[][], changed: number[][]) => {
                const mk = (list: number[][]) =>
                    list.map(([identifier, x, y]) => {
                        return new Touch({ identifier, target, pageX: x, pageY: y, clientX: x, clientY: y })
                    })
                const init = { bubbles: true, cancelable: true, touches: mk(touches), changedTouches: mk(changed) }
                target.dispatchEvent(new TouchEvent(type, init))
            }
            const eins = [0, 100, 300]
            const zwei = [1, 300, 600]
            send("touchstart", [eins], [eins])
            send("touchstart", [eins, zwei], [zwei])
            send(
                "touchmove",
                [
                    [0, 120, 330],
                    [1, 280, 570],
                ],
                [[0, 120, 330]],
            )
            send("touchend", [[1, 280, 570]], [[0, 120, 330]]) // der erste Finger geht weg
            send("touchmove", [[1, 280, 590]], [[1, 280, 590]])
            send("touchmove", [[1, 280, 610]], [[1, 280, 610]])
            send("touchend", [], [[1, 280, 610]])
        })
        await h.page.waitForTimeout(300)
        const p1 = await h.pos()
        nahe(p1.x - p0.x, 0)
        nahe(p1.y - p0.y, 40)
    }, 60000)

    it("schnelles Wischen legt nichts an, Wischen über eine Notiz wählt nicht aus und öffnet keinen Editor", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        for (let i = 0; i < 3; i++) await h.wische([195, 430], 0, i % 2 ? 60 : -60, { schritte: 4, halten: 0 })
        for (let i = 0; i < 3; i++) {
            await h.wische((await h.pos()).mitte, 0, i % 2 ? 40 : -40, { schritte: 4, halten: 0 })
            await h.page.waitForTimeout(350)
        }
        await h.page.waitForTimeout(400)
        expect(await h.anzahl()).toBe(4)
        expect(await h.ausgewaehlt()).toBe(0)
        expect(await h.editorOffen()).toBe(false)
    }, 60000)

    it("Wischen auf Text eines alten Elements (ohne gemeinsamen Text) schwenkt und öffnet nichts", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        const state = (await getBoard(h.boardId))!
        const alt = { ...newNote("Alter Text ".repeat(12), "#fff9b1", 60, 45, 12, 12), id: "alt-1", crdt: undefined }
        const bereich = {
            ...newContainer(undefined),
            id: "alt-2",
            text: "Alter Bereich",
            x: 60,
            y: 62,
            width: 14,
            height: 8,
        }
        updateBoards(state, {
            action: "item.add",
            boardId: h.boardId,
            items: [alt, bereich],
            connections: [],
            user: { userType: "system", nickname: "test" },
            timestamp: new Date().toISOString(),
        } as any)
        await h.page.reload()
        await h.page.waitForSelector('[data-itemid="alt-1"] .editable')
        await h.page.waitForTimeout(800)
        const r = await h.page.locator('[data-itemid="alt-1"] .editable').boundingBox()
        const p0 = await h.pos()
        for (const dy of [60, 60]) {
            await h.wische([r.x + r.width / 2, r.y + r.height / 2 + (await h.pos()).y - p0.y], 0, dy)
            await h.page.waitForTimeout(500)
        }
        nahe((await h.pos()).y - p0.y, 120)
        expect(await h.page.evaluate(() => (document.activeElement as HTMLElement)?.isContentEditable)).toBe(false)
        expect(await h.ausgewaehlt()).toBe(0)
        // Tippen wählt aus, nochmal Tippen bearbeitet; auch der Titel eines alten Bereichs
        for (const id of ["alt-1", "alt-2"]) {
            const editable = () => document.activeElement?.closest("[data-itemid]")?.getAttribute("data-itemid") ?? null
            const punkt = async (): Promise<Pt> => {
                const q = await h.page.locator(`[data-itemid="${id}"] .editable`).boundingBox()
                return [q.x + Math.min(q.width / 2, 20), q.y + q.height / 2]
            }
            await h.tippe(await punkt())
            await h.page.waitForTimeout(500)
            expect(await h.page.locator(`[data-itemid="${id}"].selected`).count()).toBe(1)
            expect(await h.page.evaluate(editable)).toBe(null)
            await h.tippe(await punkt())
            await h.page.waitForTimeout(400)
            expect(await h.page.evaluate(editable)).toBe(id)
        }
        expect(await h.anzahl()).toBe(6)
    }, 60000)
})

describe("Handy: Tippen und Ziehen", () => {
    it("Tippen wählt aus, nochmal Tippen bearbeitet, Tippen auf die Fläche hebt auf", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        await h.tippe((await h.pos()).mitte)
        await h.page.waitForTimeout(500)
        expect(await h.ausgewaehlt()).toBe(1)
        expect(await h.editorOffen()).toBe(false)
        await h.tippe((await h.pos()).mitte)
        await h.page.waitForTimeout(500)
        expect(await h.editorOffen()).toBe(true)
        await h.tippe([195, 700]) // frei: in der Mitte liegt jetzt das Kontextmenü
        await h.page.waitForTimeout(500)
        expect(await h.ausgewaehlt()).toBe(0)
        expect(await h.anzahl()).toBe(4)
    }, 60000)

    it("doppeltes Tippen auf die Fläche legt eine Notiz an, bereit zum Schreiben", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        await h.tippe([195, 430])
        await h.page.waitForTimeout(80)
        await h.tippe([195, 430])
        await h.page.waitForTimeout(600)
        expect(await h.anzahl()).toBe(5)
        expect(await h.editorOffen()).toBe(true)
    }, 60000)

    it("entsperrt: Ziehen verschiebt die Notiz und endet mit dem Loslassen, Tippen wählt aus", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        const a0 = await h.apiPos()
        await h.page.tap('[data-testid="tool-lock"]')
        await h.tippe((await h.pos()).mitte)
        await h.page.waitForTimeout(500)
        expect(await h.ausgewaehlt()).toBe(1)
        const p0 = await h.pos()
        await h.wische(p0.mitte, 60, 80)
        await h.page.waitForTimeout(800)
        const p1 = await h.pos()
        nahe(p1.x - p0.x, 60) // hinkt dem Finger nicht hinterher
        nahe(p1.y - p0.y, 80)
        const a1 = await h.apiPos()
        expect(a1.x).toBeGreaterThan(a0.x + 50)
        // Danach schwenkt Wischen auf der Fläche wieder, die Notiz bleibt auf dem Board liegen
        await h.wische([195, 480], 0, -60)
        await h.page.waitForTimeout(600)
        expect(await h.apiPos()).toMatchObject({ x: a1.x, y: a1.y })
        nahe((await h.pos()).y - p1.y, -60)
    }, 60000)

    it("zweimal schnell auf einen Knopf zählt zweimal, Wischen mit Notiz-Werkzeug legt nichts ab", async (ctx) => {
        if (skipReason) return ctx.skip()
        const h = await handy()
        const knopf = await h.page.locator('[data-testid="tool-lock"]').boundingBox()
        const mitte: Pt = [knopf.x + knopf.width / 2, knopf.y + knopf.height / 2]
        const schloss = () => h.page.getAttribute('[data-testid="tool-lock"]', "aria-pressed")
        await h.tippe(mitte)
        await h.page.waitForTimeout(80)
        await h.tippe(mitte)
        await h.page.waitForTimeout(300)
        expect(await schloss()).toBe("true") // auf und wieder zu
        await h.tippe(mitte)
        await h.page.waitForTimeout(300)
        expect(await schloss()).toBe("false") // Gegenprobe: einmal öffnet
        await h.page.tap('[data-testid="tool-toggle"]')
        await h.page.tap('[data-testid="tool-note"]')
        await h.wische([195, 430], 0, -80)
        await h.page.waitForTimeout(400)
        expect(await h.anzahl()).toBe(4)
        await h.tippe([195, 430])
        await h.page.waitForTimeout(500)
        expect(await h.anzahl()).toBe(5)
    }, 60000)
})
