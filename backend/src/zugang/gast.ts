import { inTransaction, withDBClient } from "../db"

// Gast-Einstellungen je Board für den Gastlink (/s/:token). Beide sind standardmäßig aus.
//   viewOnly      = "Nur ansehen": der Server verweigert dem Gast jede Änderung
//   requireEmail  = "Mail-Adresse vor dem Öffnen": einfache Formatprüfung, kein Code, keine Mail
// Gelesen wird immer frisch aus der Datenbank (beim Beitritt, beim Hochladen, beim Öffnen der Seite), nie aus dem Cookie.

export type GuestSettings = { viewOnly: boolean; requireEmail: boolean }
export const DEFAULT_GUEST_SETTINGS: GuestSettings = { viewOnly: false, requireEmail: false }

export type GuestView = { email: string; firstSeen: Date; lastSeen: Date; count: number }

type Listener = (boardId: string) => void
const listeners: Listener[] = []
/** Wird nach jeder Änderung der Einstellungen aufgerufen (schließt offene Gast-Verbindungen, damit sie neu beitreten). */
export function onGuestSettingsChanged(l: Listener) {
    listeners.push(l)
}

export async function getGuestSettings(boardId: string): Promise<GuestSettings> {
    const r = await withDBClient((c) =>
        c.query("SELECT guest_view_only, guest_require_email FROM board WHERE id=$1", [boardId]),
    )
    const row = r.rows[0]
    if (!row) return { ...DEFAULT_GUEST_SETTINGS }
    return { viewOnly: !!row.guest_view_only, requireEmail: !!row.guest_require_email }
}

/** Alle Einstellungen mit einer Abfrage (Board-ID -> Einstellungen), für die Übersicht. */
export async function getAllGuestSettings(): Promise<Map<string, GuestSettings>> {
    const r = await withDBClient((c) => c.query("SELECT id, guest_view_only, guest_require_email FROM board"))
    return new Map(
        r.rows.map((x: any) => [x.id as string, { viewOnly: !!x.guest_view_only, requireEmail: !!x.guest_require_email }]),
    )
}

/** Setzt nur die übergebenen Felder. Gibt den neuen Stand zurück, null wenn es das Board nicht gibt. */
export async function setGuestSettings(boardId: string, patch: Partial<GuestSettings>): Promise<GuestSettings | null> {
    const sets: string[] = []
    const values: unknown[] = [boardId]
    if (patch.viewOnly !== undefined) {
        values.push(patch.viewOnly)
        sets.push(`guest_view_only=$${values.length}`)
    }
    if (patch.requireEmail !== undefined) {
        values.push(patch.requireEmail)
        sets.push(`guest_require_email=$${values.length}`)
    }
    if (sets.length === 0) return (await boardExists(boardId)) ? getGuestSettings(boardId) : null
    const r = await inTransaction((c) =>
        c.query(`UPDATE board SET ${sets.join(", ")} WHERE id=$1 AND id <> 'default'`, values),
    )
    if ((r.rowCount ?? 0) === 0) return null
    listeners.forEach((l) => l(boardId))
    return getGuestSettings(boardId)
}

async function boardExists(boardId: string): Promise<boolean> {
    const r = await withDBClient((c) => c.query("SELECT 1 FROM board WHERE id=$1", [boardId]))
    return r.rows.length > 0
}

// ---------- E-Mail-Adresse ----------
const EMAIL_RE = /^[^\s@<>"',;:()[\]\\]+@[^\s@<>"',;:()[\]\\]+\.[^\s@<>"',;:()[\]\\.]{2,}$/

/** Kleingeschrieben und getrimmt, wenn es wie eine Adresse aussieht (nur Format, keine Bestätigung), sonst null. */
export function normalizeEmail(input: unknown): string | null {
    if (typeof input !== "string") return null
    const e = input.trim().toLowerCase()
    if (e.length < 5 || e.length > 254) return null
    if (!EMAIL_RE.test(e)) return null
    if (e.includes("..") || e.startsWith(".") || e.split("@")[0].endsWith(".")) return null
    return e
}

// ---------- Protokoll "Angesehen von" ----------
/** Eine Ansicht des Boards durch diese Adresse (neue Zeile oder count + 1, last_seen = jetzt). */
export async function logGuestView(boardId: string, email: string): Promise<void> {
    await inTransaction((c) =>
        c.query(
            `INSERT INTO board_gast_ansicht (board_id, email) VALUES ($1,$2)
             ON CONFLICT (board_id, email) DO UPDATE SET last_seen=now(), count=board_gast_ansicht.count+1`,
            [boardId, email],
        ),
    )
}

/** Zuletzt gesehene zuerst. */
export async function listGuestViews(boardId: string): Promise<GuestView[]> {
    const r = await withDBClient((c) =>
        c.query(
            "SELECT email, first_seen, last_seen, count FROM board_gast_ansicht WHERE board_id=$1 ORDER BY last_seen DESC, email",
            [boardId],
        ),
    )
    return r.rows.map((x: any) => ({
        email: x.email,
        firstSeen: x.first_seen,
        lastSeen: x.last_seen,
        count: x.count,
    }))
}

/** Einstellungen und Protokoll eines Boards als JSON (Admin-Übersicht und Board-API). */
export async function guestInfo(boardId: string) {
    const [settings, views] = await Promise.all([getGuestSettings(boardId), listGuestViews(boardId)])
    return {
        viewOnly: settings.viewOnly,
        requireEmail: settings.requireEmail,
        views: views.map((v) => ({
            email: v.email,
            firstSeen: v.firstSeen.toISOString(),
            lastSeen: v.lastSeen.toISOString(),
            count: v.count,
        })),
    }
}
