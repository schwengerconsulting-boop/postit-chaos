type Point = { pageX: number; pageY: number }

/** Ab diesem Fingerweg ist es ein Wischen, kein Tippen (px). */
export const TAP_SLOP_PX = 10

export function isWithinTapSlop(a: Point, b: Point) {
    return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) <= TAP_SLOP_PX
}

const MAX_TAP_MS = 300
const MAX_GAP_MS = 300
const MAX_DISTANCE_PX = 40

/**
 * Erkennt doppeltes Tippen: zwei kurze Berührungen ohne Fingerweg, kurz nacheinander an derselben Stelle.
 * Schnelles Wischen zählt nicht (legte früher beim zweiten Wischer eine Notiz an).
 */
export function doubleTapDetector() {
    let start: (Point & { time: number }) | null = null
    let previousTap: (Point & { time: number }) | null = null

    return {
        /** touch = null: mehrere Finger oder Berührung, die nicht zählen soll */
        touchStart(touch: Point | null, time: number) {
            start = touch && { pageX: touch.pageX, pageY: touch.pageY, time }
            if (!touch) previousTap = null
        },
        /** true, wenn diese Berührung das zweite Tippen war */
        touchEnd(touch: Point, time: number): boolean {
            const s = start
            start = null
            if (!s || time - s.time > MAX_TAP_MS || !isWithinTapSlop(s, touch)) {
                previousTap = null
                return false
            }
            const p = previousTap
            if (
                p &&
                s.time - p.time < MAX_GAP_MS &&
                Math.hypot(p.pageX - s.pageX, p.pageY - s.pageY) <= MAX_DISTANCE_PX
            ) {
                previousTap = null
                return true
            }
            previousTap = { pageX: s.pageX, pageY: s.pageY, time }
            return false
        },
    }
}
