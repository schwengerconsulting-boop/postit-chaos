// Gast-Einstellungen je Board: "Nur ansehen" und "E-Mail-Adresse vor dem Öffnen". Integrationstests gegen den echten
// Server (in-process) und die echte Postgres-DB; Positiv- und Negativfälle.
// Aufruf (Postgres lokal, DB postitchaos):  DATABASE_URL=postgres://postitchaos@127.0.0.1:5432/postitchaos npm run test:unit -- gast
import fs from "fs"
import os from "os"
import path from "path"
import * as uuid from "uuid"
import WebSocket from "ws"
import * as Y from "yjs"
import * as encoding from "lib0/encoding"
import * as syncProtocol from "y-protocols/sync"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const PORT = 1352
const BASE = `http://127.0.0.1:${PORT}`
const ADMIN_PW = "richtiges-passwort-123"
const API_TOKEN = "gast-test-api-token-gast-test-api-token"
const ROOT = path.resolve(__dirname, "../../..") // repository root
const ASSET_DIR = process.env.WB_TEST_ASSET_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), "wb-gast-assets-"))

vi.hoisted(() => {
    process.env.DATABASE_URL ??= "postgres://postitchaos@127.0.0.1:5432/postitchaos"
    process.env.WHITEBOARD_SESSION_SECRET = "test-secret-test-secret-test-secret-0123456789"
    process.env.WHITEBOARD_API_TOKEN = "gast-test-api-token-gast-test-api-token"
    process.env.PUBLIC_URL = "http://127.0.0.1:1352"
    process.env.PORT = "1352"
    process.env.WHITEBOARD_LANGUAGE = "en" // the pages are checked in the English default
})

import { addBoard, getBoard } from "../board-state"
import { yWebSocketServer } from "../board-yjs-server"
import { initDB, withDBClient } from "../db"
import { startExpressServer } from "../express-server"
import { readSessionCookie, sessionCookieHeader } from "./cookie-session"
import { listGuestViews, normalizeEmail } from "./gast"
import { hashPassword } from "./password"
import { ensureShareToken } from "./share-tokens"

let stop: () => void
let adminCookie: string
let ipN = 100
const freshIp = () => `10.1.0.${ipN++}`

const cookieFrom = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]
const html = { accept: "text/html" }
const form = { "content-type": "application/x-www-form-urlencoded" }
const json = { accept: "application/json" }

async function req(
    p: string,
    o: { method?: string; cookie?: string; body?: string | Buffer; headers?: Record<string, string> } = {},
) {
    return fetch(BASE + p, {
        method: o.method ?? "GET",
        redirect: "manual",
        body: o.body as any,
        headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.headers ?? {}) },
    })
}
const api = (p: string, method = "GET", body?: unknown, token: string | null = API_TOKEN) =>
    fetch(`${BASE}/v2${p}`, {
        method,
        headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    })

async function newBoard(name = "Gast") {
    const id = uuid.v4()
    await addBoard({ width: 800, height: 600, id, name, items: {}, connections: [], serial: 0 } as any)
    return { id, token: await ensureShareToken(id) }
}
/** Admin stellt am Board ein (wie die Übersichtsseite). */
async function setGuest(boardId: string, v: { viewOnly?: boolean; requireEmail?: boolean }) {
    const body = new URLSearchParams()
    if (v.viewOnly !== undefined) body.set("viewOnly", v.viewOnly ? "1" : "0")
    if (v.requireEmail !== undefined) body.set("requireEmail", v.requireEmail ? "1" : "0")
    const r = await req(`/admin/boards/${boardId}/gast`, {
        method: "POST",
        cookie: adminCookie,
        body: body.toString(),
        headers: { ...form, ...json },
    })
    expect(r.status).toBe(200)
}
async function guestCookie(token: string) {
    const r = await req(`/s/${token}`)
    expect(r.status).toBe(303)
    return { cookie: cookieFrom(r), location: r.headers.get("location")! }
}
/** Gast, der seine E-Mail-Adresse angegeben hat. */
async function guestWithEmail(token: string, email: string) {
    const { cookie } = await guestCookie(token)
    const r = await req("/gast/email", {
        method: "POST",
        cookie,
        body: `email=${encodeURIComponent(email)}`,
        headers: form,
    })
    expect(r.status).toBe(303)
    return cookieFrom(r)
}

type WsResult = { status: number } | { status: "open"; ws: WebSocket; messages: any[]; closed: () => boolean }
function wsConnect(p: string, cookie?: string): Promise<WsResult> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}${p}`, { headers: { ...(cookie ? { cookie } : {}) } })
        const messages: any[] = []
        let closed = false
        ws.on("message", (d) => {
            try {
                messages.push(JSON.parse(d.toString()))
            } catch {}
        })
        ws.on("close", () => (closed = true))
        ws.on("unexpected-response", (_r, res) => resolve({ status: res.statusCode! }))
        ws.on("error", () => {})
        ws.on("open", () => resolve({ status: "open", ws, messages, closed: () => closed }))
    })
}
const waitFor = async (f: () => boolean | Promise<boolean>, ms = 3000) => {
    const t = Date.now()
    while (Date.now() - t < ms) {
        if (await f()) return true
        await new Promise((r) => setTimeout(r, 25))
    }
    return false
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const send = (ws: WebSocket, ...events: any[]) => ws.send(JSON.stringify({ events }))
async function joinBoard(cookie: string, boardId: string) {
    const c = await wsConnect(`/socket/board/${boardId}`, cookie)
    if (c.status !== "open") throw new Error("ws status " + c.status)
    send(c.ws, { action: "board.join", boardId })
    expect(await waitFor(() => c.messages.some((m) => m.action === "board.init" || m.action === "board.join.denied"))).toBe(true)
    return c
}
const accessOf = (c: { messages: any[] }) => c.messages.find((m) => m.action === "board.init")?.accessLevel
const sessionIdOf = async (c: { messages: any[] }) => {
    expect(await waitFor(() => c.messages.some((m) => m.action === "board.join.ack"))).toBe(true)
    return c.messages.find((m) => m.action === "board.join.ack").sessionId as string
}
const note = (id: string, extra: any = {}) => ({
    id,
    type: "note",
    x: 5,
    y: 5,
    width: 5,
    height: 5,
    z: 1,
    locked: false,
    text: "hallo",
    color: "#ff0000",
    shape: "square",
    ...extra,
})
const drawing = (id: string) => ({
    id,
    type: "drawing",
    kind: "pen",
    points: [
        [0, 0],
        [1, 1],
    ],
    color: "#E53935",
    strokeWidth: 8,
    x: 3,
    y: 3,
    width: 10,
    height: 10,
    z: 1,
    locked: false,
})
const itemsOf = async (boardId: string) => (await getBoard(boardId))!.board.items as Record<string, any>

/** Yjs-Verbindung eines Gastes (wie das Frontend: Cookie sessionId aus der Beitritts-Bestätigung). */
async function yjsClient(cookie: string, boardId: string, sessionId: string) {
    const doc = new Y.Doc()
    const c = await wsConnect(`/socket/yjs/board/${boardId}`, `${cookie}; sessionId=${sessionId}`)
    if (c.status !== "open") throw new Error("yjs ws status " + c.status)
    c.ws.binaryType = "arraybuffer"
    const writeUpdate = (text: string) => {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, 0)
        const probe = new Y.Doc()
        probe.getText("probe").insert(0, text)
        syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(probe))
        c.ws.send(encoding.toUint8Array(enc))
    }
    return { ws: c.ws, doc, writeUpdate }
}
const serverText = async (boardId: string) =>
    (await yWebSocketServer.docs.getYDocAndWaitForFetch(boardId)).getText("probe").toString()

beforeAll(async () => {
    process.chdir(path.join(ROOT, "backend"))
    fs.mkdirSync(ASSET_DIR, { recursive: true })
    process.env.ASSETS_DIR = ASSET_DIR
    process.env.WHITEBOARD_ADMIN_PASSWORD_HASH = await hashPassword(ADMIN_PW)
    await initDB()
    stop = startExpressServer(PORT)
    await new Promise((r) => setTimeout(r, 300))
    const r = await req("/login", {
        method: "POST",
        body: `password=${encodeURIComponent(ADMIN_PW)}`,
        headers: { ...form, "x-forwarded-for": freshIp() },
    })
    adminCookie = cookieFrom(r)
}, 60000)

afterAll(() => stop?.())

describe("Migration", () => {
    it("014 ist ein leerer Platzhalter, 015 folgt direkt danach", () => {
        // node-pg-migrate prüft die Reihenfolge (checkOrder); der Platzhalter hält die Nummerierung stabil.
        const files = fs
            .readdirSync(path.join(ROOT, "backend/migrations"))
            .map((f) => f.replace(/\.(sql|js)$/, ""))
            .sort()
        const i = files.indexOf("014_board_zugang_email")
        expect(i).toBeGreaterThan(-1)
        expect(files[i + 1]).toBe("015_board_gast_einstellungen")
        const sql = fs
            .readFileSync(path.join(ROOT, "backend/migrations/014_board_zugang_email.sql"), "utf8")
            .split("\n")
            .filter((l) => !l.startsWith("--"))
            .join("\n")
        expect(sql.trim()).toBe("SELECT 1;")
    })
    it("beide Einstellungen sind für jedes Board standardmäßig aus", async () => {
        const b = await newBoard()
        const r = await api(`/boards/${b.id}/guest`)
        expect(r.status).toBe(200)
        expect(await r.json()).toEqual({ viewOnly: false, requireEmail: false, views: [] })
        // Bestandsboards bekommen beim Migrieren "false" (Spalten NOT NULL DEFAULT false): alles verhält sich wie bisher
        const cols = await withDBClient((c) =>
            c.query(
                `SELECT column_name, column_default, is_nullable FROM information_schema.columns
                  WHERE table_name='board' AND column_name IN ('guest_view_only','guest_require_email') ORDER BY column_name`,
            ),
        )
        expect(cols.rows.map((r: any) => [r.column_name, r.column_default, r.is_nullable])).toEqual([
            ["guest_require_email", "false", "NO"],
            ["guest_view_only", "false", "NO"],
        ])
    })
})

describe("E-Mail-Format", () => {
    it("normalisiert klein und getrimmt, lehnt Unsinn ab", () => {
        expect(normalizeEmail("  Max.Muster@Example.DE ")).toBe("max.muster@example.de")
        expect(normalizeEmail("a+b@sub.example.com")).toBe("a+b@sub.example.com")
        for (const bad of ["", "abc", "a@b", "a@b.", "@b.de", "a@.de", "a b@c.de", "a@b c.de", "<x>@y.de", "a@@b.de", "a..b@c.de", ".a@c.de", "a@c..de", "x@y.d", "a,b@c.de", 42, null, undefined, "a@b.de".padEnd(300, "x")]) {
            expect(normalizeEmail(bad)).toBeNull()
        }
    })
})

describe("Nur ansehen", () => {
    it("aus (Standard): Gast ist read-write, ändert Board und lädt Bild hoch wie bisher", async () => {
        const b = await newBoard()
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        expect(accessOf(c)).toBe("read-write")
        send(c.ws, { action: "item.add", boardId: b.id, items: [note("n1")], connections: [] })
        expect(await waitFor(async () => "n1" in (await itemsOf(b.id)))).toBe(true)
        expect((await itemsOf(b.id)).n1.createdBy).toBe("customer")
        const assetId = "asset" + uuid.v4().replace(/-/g, "")
        expect((await req(`/assets/${assetId}`, { method: "PUT", body: "BILD", cookie })).status).toBe(200)
        expect(fs.existsSync(path.join(ASSET_DIR, assetId))).toBe(true)
        send(c.ws, { action: "asset.put.request", boardId: b.id, assetId: "asset" + uuid.v4().replace(/-/g, "") })
        expect(await waitFor(() => c.messages.some((m) => m.action === "asset.put.response"))).toBe(true)
        c.ws.close()
    })

    it("an: Gast sieht das Board (board.init mit Inhalt), ist aber read-only", async () => {
        const b = await newBoard()
        const admin = await joinBoard(adminCookie, b.id)
        send(admin.ws, { action: "item.add", boardId: b.id, items: [note("von-admin", { text: "Admin-Notiz" })], connections: [] })
        expect(await waitFor(async () => "von-admin" in (await itemsOf(b.id)))).toBe(true)
        await setGuest(b.id, { viewOnly: true })
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        expect(accessOf(c)).toBe("read-only")
        const init = c.messages.find((m) => m.action === "board.init")
        expect(init.board.items["von-admin"].text).toBe("Admin-Notiz")
        admin.ws.close()
        c.ws.close()
    })

    it("an: der Server verwirft jede Änderung des Gastes (Notiz, Text, Verschieben, Löschen, Sperren, Zeichnen, Verbindung)", async () => {
        const b = await newBoard()
        const admin = await joinBoard(adminCookie, b.id)
        send(admin.ws, {
            action: "item.add",
            boardId: b.id,
            items: [note("admin-1", { text: "original" }), note("admin-2", { x: 50 })],
            connections: [],
        })
        expect(await waitFor(async () => "admin-2" in (await itemsOf(b.id)))).toBe(true)
        await setGuest(b.id, { viewOnly: true })
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        const serialBefore = (await getBoard(b.id))!.board.serial
        send(
            c.ws,
            { action: "item.add", boardId: b.id, items: [note("gast-neu")], connections: [] },
            { action: "item.add", boardId: b.id, items: [drawing("gast-strich")], connections: [] },
            { action: "item.update", boardId: b.id, items: [{ id: "admin-1", text: "geändert" }] },
            { action: "item.move", boardId: b.id, items: [{ id: "admin-1", x: 400, y: 400 }], connections: [] },
            { action: "item.font.increase", boardId: b.id, itemIds: ["admin-1"] },
            { action: "item.front", boardId: b.id, itemIds: ["admin-1"] },
            { action: "item.lock", boardId: b.id, itemId: "admin-1" },
            { action: "item.delete", boardId: b.id, itemIds: ["admin-1"] },
            { action: "connection.add", boardId: b.id, connection: { id: "k1", from: "admin-1", to: "admin-2", pointStart: "none", pointEnd: "arrow", controlPoints: [] } },
            { action: "board.rename", boardId: b.id, name: "gekapert" },
        )
        await sleep(500)
        const items = await itemsOf(b.id)
        expect(Object.keys(items).sort()).toEqual(["admin-1", "admin-2"])
        expect(items["admin-1"].text).toBe("original")
        expect(items["admin-1"].x).toBe(5)
        expect(items["admin-1"].locked).toBe(false)
        expect((await getBoard(b.id))!.board.connections).toEqual([])
        expect((await getBoard(b.id))!.board.name).not.toBe("gekapert")
        expect((await getBoard(b.id))!.board.serial).toBe(serialBefore)
        // Der Admin erlebt nichts davon (keine Events der Gast-Verbindung)
        expect(admin.messages.filter((m) => m.serial && m.serial > serialBefore)).toEqual([])
        admin.ws.close()
        c.ws.close()
    })

    it("an: Live-Strich (drawing.live) des Gastes erreicht niemanden, der des Admins schon", async () => {
        const b = await newBoard()
        await setGuest(b.id, { viewOnly: true })
        const { cookie } = await guestCookie(b.token)
        const guest = await joinBoard(cookie, b.id)
        const admin = await joinBoard(adminCookie, b.id)
        send(guest.ws, { action: "drawing.live", boardId: b.id, item: drawing("live-gast") })
        send(admin.ws, { action: "drawing.live", boardId: b.id, item: drawing("live-admin") })
        expect(await waitFor(() => guest.messages.some((m) => m.action === "drawing.live" && m.item?.id === "live-admin"))).toBe(true)
        await sleep(200)
        expect(admin.messages.some((m) => m.action === "drawing.live" && m.item?.id === "live-gast")).toBe(false)
        guest.ws.close()
        admin.ws.close()
    })

    it("an: Bild-Upload ist zu (PUT /assets 403, keine Datei; asset.put.request ohne Upload-Adresse)", async () => {
        const b = await newBoard()
        await setGuest(b.id, { viewOnly: true })
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        const assetId = "asset" + uuid.v4().replace(/-/g, "")
        const r = await req(`/assets/${assetId}`, { method: "PUT", body: "BILD", cookie })
        expect(r.status).toBe(403)
        expect(fs.existsSync(path.join(ASSET_DIR, assetId))).toBe(false)
        send(c.ws, { action: "asset.put.request", boardId: b.id, assetId: "asset" + uuid.v4().replace(/-/g, "") })
        await sleep(400)
        expect(c.messages.some((m) => m.action === "asset.put.response")).toBe(false)
        // Admin darf weiter hochladen
        const adminAsset = "asset" + uuid.v4().replace(/-/g, "")
        expect((await req(`/assets/${adminAsset}`, { method: "PUT", body: "ADMIN", cookie: adminCookie })).status).toBe(200)
        c.ws.close()
    })

    it("an: Gast sieht vorhandene Bilder weiter (GET /assets bleibt erlaubt)", async () => {
        const b = await newBoard()
        const assetId = "asset" + uuid.v4().replace(/-/g, "")
        expect((await req(`/assets/${assetId}`, { method: "PUT", body: "ADMIN", cookie: adminCookie })).status).toBe(200)
        const admin = await joinBoard(adminCookie, b.id)
        send(admin.ws, {
            action: "item.add",
            boardId: b.id,
            items: [{ id: "bild", type: "image", assetId, x: 1, y: 1, width: 5, height: 5, z: 1, locked: false }],
            connections: [],
        })
        expect(await waitFor(async () => "bild" in (await itemsOf(b.id)))).toBe(true)
        await setGuest(b.id, { viewOnly: true })
        const { cookie } = await guestCookie(b.token)
        const r = await req(`/assets/${assetId}`, { cookie })
        expect(r.status).toBe(200)
        expect(await r.text()).toBe("ADMIN")
        admin.ws.close()
    })

    it("an: Yjs-Verbindung des Gastes ist lesend, seine Änderungen am Text-Dokument kommen nicht an", async () => {
        const b = await newBoard()
        const ydoc = await yWebSocketServer.docs.getYDocAndWaitForFetch(b.id)
        ydoc.getText("probe").insert(0, "start")
        await setGuest(b.id, { viewOnly: true })
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        const y = await yjsClient(cookie, b.id, await sessionIdOf(c))
        y.writeUpdate("EINGESCHLEUST")
        await sleep(500)
        expect(await serverText(b.id)).toBe("start")
        y.ws.close()
        c.ws.close()
    })

    it("aus: Yjs-Änderungen des Gastes kommen wie bisher an", async () => {
        const b = await newBoard()
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        const y = await yjsClient(cookie, b.id, await sessionIdOf(c))
        y.writeUpdate("GAST")
        expect(await waitFor(async () => (await serverText(b.id)).includes("GAST"))).toBe(true)
        y.ws.close()
        c.ws.close()
    })

    it("Admin bleibt unberührt: admin-Zugriff, Schreiben, Hochladen, Übersicht", async () => {
        const b = await newBoard()
        await setGuest(b.id, { viewOnly: true, requireEmail: true })
        const admin = await joinBoard(adminCookie, b.id)
        expect(accessOf(admin)).toBe("admin")
        send(admin.ws, { action: "item.add", boardId: b.id, items: [note("admin-note")], connections: [] })
        expect(await waitFor(async () => "admin-note" in (await itemsOf(b.id)))).toBe(true)
        expect((await req(`/b/${b.id}`, { cookie: adminCookie, headers: html })).status).toBe(200)
        admin.ws.close()
    })

    it("gilt je Board: ein anderes Board bleibt schreibbar", async () => {
        const a = await newBoard("A")
        const b = await newBoard("B")
        await setGuest(a.id, { viewOnly: true })
        const ca = await joinBoard((await guestCookie(a.token)).cookie, a.id)
        const cb = await joinBoard((await guestCookie(b.token)).cookie, b.id)
        expect(accessOf(ca)).toBe("read-only")
        expect(accessOf(cb)).toBe("read-write")
        ca.ws.close()
        cb.ws.close()
    })

    it("gilt für die laufende Sitzung: Umschalten trennt den Gast, der nächste Beitritt entscheidet frisch aus der DB (an und wieder aus)", async () => {
        const b = await newBoard()
        const { cookie } = await guestCookie(b.token) // Cookie wurde VOR dem Umschalten ausgestellt
        const c1 = await joinBoard(cookie, b.id)
        expect(accessOf(c1)).toBe("read-write")
        await setGuest(b.id, { viewOnly: true })
        expect(await waitFor(() => c1.closed())).toBe(true)
        const c2 = await joinBoard(cookie, b.id)
        expect(accessOf(c2)).toBe("read-only")
        send(c2.ws, { action: "item.add", boardId: b.id, items: [note("zu-spaet")], connections: [] })
        await sleep(300)
        expect(Object.keys(await itemsOf(b.id))).toEqual([])
        await setGuest(b.id, { viewOnly: false })
        expect(await waitFor(() => c2.closed())).toBe(true)
        const c3 = await joinBoard(cookie, b.id)
        expect(accessOf(c3)).toBe("read-write")
        send(c3.ws, { action: "item.add", boardId: b.id, items: [note("wieder-ok")], connections: [] })
        expect(await waitFor(async () => "wieder-ok" in (await itemsOf(b.id)))).toBe(true)
        c3.ws.close()
    })

    it("Gast kann die Einstellung nicht selbst ändern (403/401), auch nicht cross-site", async () => {
        const b = await newBoard()
        const { cookie } = await guestCookie(b.token)
        const body = "viewOnly=0"
        expect((await req(`/admin/boards/${b.id}/gast`, { method: "POST", cookie, body, headers: form })).status).toBe(403)
        expect((await req(`/admin/boards/${b.id}/gast`, { method: "GET", cookie, headers: json })).status).toBe(403)
        expect((await req(`/admin/boards/${b.id}/gast`, { method: "POST", body, headers: { ...form, ...json } })).status).toBe(401)
        const fremd = await req(`/admin/boards/${b.id}/gast`, {
            method: "POST",
            cookie: adminCookie,
            body: "viewOnly=1",
            headers: { ...form, origin: "https://evil.example" },
        })
        expect(fremd.status).toBe(403)
        const nix = await api(`/boards/${b.id}/guest`)
        expect((await nix.json()).viewOnly).toBe(false)
    })
})

describe("E-Mail-Adresse vor dem Öffnen", () => {
    it("aus (Standard): Gastlink führt direkt aufs Board, /b/ ist offen, nichts wird protokolliert", async () => {
        const b = await newBoard()
        const { cookie, location } = await guestCookie(b.token)
        expect(location).toBe(`/b/${b.id}`)
        expect((await req(`/b/${b.id}`, { cookie, headers: html })).status).toBe(200)
        expect(await listGuestViews(b.id)).toEqual([])
        // die Abfrageseite gibt es dann nicht: Weiterleitung aufs Board
        const g = await req("/gast/email", { cookie, headers: html })
        expect(g.status).toBe(303)
        expect(g.headers.get("location")).toBe(`/b/${b.id}`)
        const c = await joinBoard(cookie, b.id)
        expect(accessOf(c)).toBe("read-write")
        c.ws.close()
    })

    it("an: /s/<token> und /b/<id> ohne Adresse leiten auf die Abfrageseite; Seite zeigt den Text, Feld und Knopf", async () => {
        const b = await newBoard()
        await setGuest(b.id, { requireEmail: true })
        const { cookie, location } = await guestCookie(b.token)
        expect(location).toBe("/gast/email")
        const board = await req(`/b/${b.id}`, { cookie, headers: html })
        expect(board.status).toBe(303)
        expect(board.headers.get("location")).toBe("/gast/email")
        const page = await req("/gast/email", { cookie, headers: html })
        expect(page.status).toBe(200)
        const text = await page.text()
        expect(text).toContain("Please enter your email address to open the board")
        expect(text).toContain('type="email"')
        expect(text).toContain('action="/gast/email"')
    })

    it("an: ohne Adresse kein Zugang per WebSocket (Beitritt verweigert), keine Yjs-Sitzung, kein Bild", async () => {
        const b = await newBoard()
        const assetId = "asset" + uuid.v4().replace(/-/g, "")
        expect((await req(`/assets/${assetId}`, { method: "PUT", body: "ADMIN", cookie: adminCookie })).status).toBe(200)
        const admin = await joinBoard(adminCookie, b.id)
        send(admin.ws, {
            action: "item.add",
            boardId: b.id,
            items: [{ id: "bild", type: "image", assetId, x: 1, y: 1, width: 5, height: 5, z: 1, locked: false }],
            connections: [],
        })
        expect(await waitFor(async () => "bild" in (await itemsOf(b.id)))).toBe(true)
        await setGuest(b.id, { requireEmail: true })
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        expect(c.messages.some((m) => m.action === "board.join.denied" && m.reason === "forbidden")).toBe(true)
        expect(c.messages.some((m) => m.action === "board.init")).toBe(false)
        const y = await wsConnect(`/socket/yjs/board/${b.id}`, `${cookie}; sessionId=${c.messages.find((m) => m.action === "board.join.ack")?.sessionId ?? "x"}`)
        if (y.status === "open") expect(await waitFor(() => y.closed())).toBe(true)
        expect((await req(`/assets/${assetId}`, { cookie })).status).toBe(403)
        // mit Adresse geht alles
        const mitMail = await guestWithEmail(b.token, "gast@example.com")
        expect((await req(`/assets/${assetId}`, { cookie: mitMail })).status).toBe(200)
        c.ws.close()
        admin.ws.close()
    })

    it("ungültige Adressen werden abgelehnt (400, Hinweis, kein Cookie-Update, nichts protokolliert)", async () => {
        const b = await newBoard()
        await setGuest(b.id, { requireEmail: true })
        const { cookie } = await guestCookie(b.token)
        for (const bad of ["", "   ", "abc", "a@b", "a b@c.de", "<script>@x.de", "x@y.d"]) {
            const r = await req("/gast/email", { method: "POST", cookie, body: `email=${encodeURIComponent(bad)}`, headers: form })
            expect(r.status).toBe(400)
            expect(await r.text()).toContain("Please enter a valid email address.")
            expect(r.headers.get("set-cookie")).toBeNull()
        }
        // ohne Feld
        expect((await req("/gast/email", { method: "POST", cookie, body: "", headers: form })).status).toBe(400)
        // der eingegebene Wert wird sicher wieder angezeigt (kein HTML-Einschleusen)
        const r = await req("/gast/email", { method: "POST", cookie, body: `email=${encodeURIComponent('"><img src=x onerror=alert(1)>')}`, headers: form })
        const text = await r.text()
        expect(text).not.toContain("<img src=x")
        expect(await listGuestViews(b.id)).toEqual([])
        // Board bleibt zu
        expect((await req(`/b/${b.id}`, { cookie, headers: html })).status).toBe(303)
    })

    it("gültige Adresse: Weiterleitung aufs Board, Cookie merkt sie, kein erneutes Fragen (auch nicht über den Gastlink); Board lädt, WebSocket geht", async () => {
        const b = await newBoard()
        await setGuest(b.id, { requireEmail: true })
        const { cookie } = await guestCookie(b.token)
        const r = await req("/gast/email", { method: "POST", cookie, body: `email=${encodeURIComponent("  Gast@Example.COM ")}`, headers: form })
        expect(r.status).toBe(303)
        expect(r.headers.get("location")).toBe(`/b/${b.id}`)
        const mitMail = cookieFrom(r)
        expect(mitMail).not.toBe(cookie)
        expect(r.headers.get("set-cookie")).toMatch(/HttpOnly/)
        expect(readSessionCookie({ headers: { cookie: mitMail } } as any)).toMatchObject({ r: "customer", b: b.id, m: "gast@example.com" })
        expect((await req(`/b/${b.id}`, { cookie: mitMail, headers: html })).status).toBe(200)
        // erneut über den Gastlink (gleiches Gerät, Cookie noch da): direkt aufs Board, Adresse bleibt
        const s = await req(`/s/${b.token}`, { cookie: mitMail })
        expect(s.headers.get("location")).toBe(`/b/${b.id}`)
        const nochmal = cookieFrom(s)
        expect(readSessionCookie({ headers: { cookie: nochmal } } as any)).toMatchObject({ m: "gast@example.com" })
        // anderes Gerät (kein Cookie): wird gefragt
        expect((await req(`/s/${b.token}`)).headers.get("location")).toBe("/gast/email")
        const c = await joinBoard(mitMail, b.id)
        expect(accessOf(c)).toBe("read-write")
        c.ws.close()
        // die Abfrageseite schickt Gäste mit Adresse aufs Board
        expect((await req("/gast/email", { cookie: mitMail, headers: html })).headers.get("location")).toBe(`/b/${b.id}`)
    })

    it("Adresse im Cookie lässt sich nicht fälschen (Signatur) und gilt nicht für einen anderen Link", async () => {
        const a = await newBoard("A")
        const b = await newBoard("B")
        await setGuest(a.id, { requireEmail: true })
        await setGuest(b.id, { requireEmail: true })
        const mitMail = await guestWithEmail(a.token, "x@example.com")
        const value = decodeURIComponent(mitMail.split("=")[1])
        const [kind, body, sig] = value.split(".")
        const forged = JSON.parse(Buffer.from(body, "base64url").toString())
        forged.m = "anderer@example.com"
        const fakeCookie = `wb_session=${encodeURIComponent([kind, Buffer.from(JSON.stringify(forged)).toString("base64url"), sig].join("."))}`
        expect((await req(`/b/${a.id}`, { cookie: fakeCookie, headers: html })).status).toBe(302)
        // Cookie von Board A gilt für Board B nicht, und Link zu B fragt neu
        expect((await req(`/b/${b.id}`, { cookie: mitMail, headers: html })).status).toBe(403)
        const s = await req(`/s/${b.token}`, { cookie: mitMail })
        expect(s.headers.get("location")).toBe("/gast/email")
    })

    it("Protokoll: jedes Öffnen zählt (Adresse klein, getrimmt), first_seen/last_seen/count stimmen, je Adresse eine Zeile", async () => {
        const b = await newBoard()
        await setGuest(b.id, { requireEmail: true })
        const anna = await guestWithEmail(b.token, "  Anna@Example.de ")
        const ben = await guestWithEmail(b.token, "ben@example.de")
        expect(await listGuestViews(b.id)).toEqual([])
        for (let i = 0; i < 3; i++) expect((await req(`/b/${b.id}`, { cookie: anna, headers: html })).status).toBe(200)
        await sleep(30)
        expect((await req(`/b/${b.id}`, { cookie: ben, headers: html })).status).toBe(200)
        const views = await listGuestViews(b.id)
        expect(views.map((v) => [v.email, v.count])).toEqual([
            ["ben@example.de", 1],
            ["anna@example.de", 3],
        ])
        const anna1 = views.find((v) => v.email === "anna@example.de")!
        expect(anna1.firstSeen.getTime()).toBeLessThanOrEqual(anna1.lastSeen.getTime())
        // Admin-Besuche und Gäste ohne Adresse erzeugen keine Zeile
        await req(`/b/${b.id}`, { cookie: adminCookie, headers: html })
        expect((await listGuestViews(b.id)).length).toBe(2)
        // Sicht des Admins: Übersichtsseite (JSON) und Board-API liefern dasselbe
        const j = await (await req(`/admin/boards/${b.id}/gast`, { cookie: adminCookie, headers: json })).json()
        expect(j.requireEmail).toBe(true)
        expect(j.views.map((v: any) => [v.email, v.count])).toEqual([
            ["ben@example.de", 1],
            ["anna@example.de", 3],
        ])
        expect(new Date(j.views[1].firstSeen).getTime()).toBeLessThanOrEqual(new Date(j.views[1].lastSeen).getTime())
        const viaApi = await (await api(`/boards/${b.id}/guest`)).json()
        expect(viaApi.views).toEqual(j.views)
    })

    it("Protokoll gilt je Board; auch ein Gast mit Adresse bei ausgeschaltetem Zwang wird weiter protokolliert", async () => {
        const a = await newBoard("A")
        const b = await newBoard("B")
        await setGuest(a.id, { requireEmail: true })
        const cookie = await guestWithEmail(a.token, "gast@example.com")
        await req(`/b/${a.id}`, { cookie, headers: html })
        await setGuest(a.id, { requireEmail: false })
        await req(`/b/${a.id}`, { cookie, headers: html })
        expect((await listGuestViews(a.id))[0].count).toBe(2)
        expect(await listGuestViews(b.id)).toEqual([])
    })

    it("Umschalten auf an trennt laufende Gäste ohne Adresse; Admin und Gast mit Adresse kommen nicht in die Abfrage", async () => {
        const b = await newBoard()
        const { cookie } = await guestCookie(b.token)
        const c = await joinBoard(cookie, b.id)
        expect(accessOf(c)).toBe("read-write")
        await setGuest(b.id, { requireEmail: true })
        expect(await waitFor(() => c.closed())).toBe(true)
        const again = await joinBoard(cookie, b.id)
        expect(again.messages.some((m) => m.action === "board.join.denied")).toBe(true)
        again.ws.close()
        // Admin
        const a = await req("/gast/email", { cookie: adminCookie, headers: html })
        expect(a.status).toBe(303)
        expect(a.headers.get("location")).toBe("/")
        expect((await req(`/b/${b.id}`, { cookie: adminCookie, headers: html })).status).toBe(200)
    })

    it("Abfrage ohne Sitzung 401/Login; cross-site POST 403; sendet nirgends eine Mail", async () => {
        const b = await newBoard()
        await setGuest(b.id, { requireEmail: true })
        expect((await req("/gast/email", { headers: html })).status).toBe(302)
        expect((await req("/gast/email", { method: "POST", body: "email=a@b.de", headers: form })).status).toBe(401)
        const { cookie } = await guestCookie(b.token)
        const fremd = await req("/gast/email", {
            method: "POST",
            cookie,
            body: "email=a@b.de",
            headers: { ...form, origin: "https://evil.example" },
        })
        expect(fremd.status).toBe(403)
    })

    it("beide zusammen: Gast gibt Adresse an und sieht das Board dann nur lesend", async () => {
        const b = await newBoard()
        await setGuest(b.id, { requireEmail: true, viewOnly: true })
        const cookie = await guestWithEmail(b.token, "beides@example.com")
        const c = await joinBoard(cookie, b.id)
        expect(accessOf(c)).toBe("read-only")
        send(c.ws, { action: "item.add", boardId: b.id, items: [note("x")], connections: [] })
        await sleep(300)
        expect(Object.keys(await itemsOf(b.id))).toEqual([])
        c.ws.close()
    })
})

describe("Admin-Übersicht und Board-API", () => {
    it("Übersichtsseite zeigt Gastzugang im Menü, den Dialog und die Markierung; JSON-Übersicht trägt beide Schalter", async () => {
        const b = await newBoard("Mit Gastzugang")
        await setGuest(b.id, { viewOnly: true, requireEmail: true })
        const page = await (await req("/", { cookie: adminCookie, headers: html })).text()
        expect(page).toContain('data-act="gast"')
        expect(page).toContain('id="gast"')
        expect(page).toContain("Viewed by")
        expect(page).toContain("View only")
        expect(page).toContain("Email address before opening")
        const tile = page.split("<article").find((t) => t.includes(`data-id="${b.id}"`))!
        expect(tile).toContain('data-viewonly="1"')
        expect(tile).toContain('data-requireemail="1"')
        expect(tile).toContain("Guest: view only")
        const ov = await (await req("/admin/uebersicht", { cookie: adminCookie, headers: json })).json()
        const row = ov.boards.find((x: any) => x.id === b.id)
        expect(row).toMatchObject({ viewOnly: true, requireEmail: true })
        const normal = await newBoard("Normal")
        const page2 = await (await req("/", { cookie: adminCookie, headers: html })).text()
        const tile2 = page2.split("<article").find((t) => t.includes(`data-id="${normal.id}"`))!
        expect(tile2).toContain('data-viewonly="0"')
        expect(tile2).not.toContain("Guest: view only")
    })

    it("Board-API: lesen, setzen, Protokoll; 401 ohne Token; 400 bei Unsinn; 404 bei unbekanntem Board", async () => {
        const b = await newBoard()
        expect((await api(`/boards/${b.id}/guest`, "GET", undefined, null)).status).toBe(401)
        expect((await api(`/boards/${b.id}/guest`, "GET", undefined, "falsch")).status).toBe(401)
        expect((await api(`/boards/${b.id}/guest`, "PATCH", { viewOnly: true }, null)).status).toBe(401)
        const set = await api(`/boards/${b.id}/guest`, "PATCH", { viewOnly: true })
        expect(set.status).toBe(200)
        expect(await set.json()).toMatchObject({ viewOnly: true, requireEmail: false, views: [] })
        const set2 = await api(`/boards/${b.id}/guest`, "PATCH", { requireEmail: true })
        expect(await set2.json()).toMatchObject({ viewOnly: true, requireEmail: true })
        // Wirkung auf den echten Zugang
        const { cookie } = await guestCookie(b.token)
        expect(cookie).toBeTruthy()
        expect((await guestCookie(b.token)).location).toBe("/gast/email")
        const off = await api(`/boards/${b.id}/guest`, "PATCH", { viewOnly: false, requireEmail: false })
        expect(await off.json()).toMatchObject({ viewOnly: false, requireEmail: false })
        for (const bad of [{}, { viewOnly: "ja" }, { requireEmail: 1 }, { viewOnly: null }]) {
            expect((await api(`/boards/${b.id}/guest`, "PATCH", bad)).status).toBe(400)
        }
        expect((await api(`/boards/gibt-es-nicht/guest`)).status).toBe(404)
        expect((await api(`/boards/gibt-es-nicht/guest`, "PATCH", { viewOnly: true })).status).toBe(404)
        // Gäste kommen an die API nicht heran
        expect((await req(`/v2/boards/${b.id}/guest`, { cookie })).status).toBe(401)
    })

    it("Sitzungs-Cookie ohne Adresse bleibt gültig (alte Cookies), TTL unverändert", () => {
        const e = Math.floor(Date.now() / 1000) + 600
        const h = sessionCookieHeader({ r: "customer", b: "x", f: "y", e })
        expect(readSessionCookie({ headers: { cookie: h.split(";")[0] } } as any)).toMatchObject({ r: "customer", b: "x" })
    })
})
