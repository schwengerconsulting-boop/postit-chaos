import { describe, expect, it } from "vitest"
import { doubleTapDetector } from "./double-tap"

const p = (pageX: number, pageY: number) => ({ pageX, pageY })

describe("doppeltes Tippen", () => {
    it("zweimal kurz an derselben Stelle zählt", () => {
        const d = doubleTapDetector()
        d.touchStart(p(100, 100), 0)
        expect(d.touchEnd(p(102, 101), 60)).toBe(false)
        d.touchStart(p(104, 103), 200)
        expect(d.touchEnd(p(104, 103), 260)).toBe(true)
        // drittes Tippen ist nicht gleich wieder ein Doppeltippen
        d.touchStart(p(104, 103), 400)
        expect(d.touchEnd(p(104, 103), 450)).toBe(false)
    })
    it("zwei schnelle Wischer zählen nicht", () => {
        const d = doubleTapDetector()
        d.touchStart(p(100, 300), 0)
        expect(d.touchEnd(p(100, 200), 80)).toBe(false)
        d.touchStart(p(100, 300), 180)
        expect(d.touchEnd(p(100, 200), 260)).toBe(false)
    })
    it("Tippen und dann Wischen, zu weit auseinander, zu langsam oder zwei Finger zählen nicht", () => {
        const zweites = (start: any, ende: any, t0: number, t1: number) => {
            const d = doubleTapDetector()
            d.touchStart(p(100, 100), 0)
            d.touchEnd(p(100, 100), 50)
            d.touchStart(start, t0)
            return d.touchEnd(ende, t1)
        }
        expect(zweites(p(100, 100), p(100, 100), 150, 200)).toBe(true) // Gegenprobe
        expect(zweites(p(100, 100), p(100, 40), 150, 200)).toBe(false)
        expect(zweites(p(200, 100), p(200, 100), 150, 200)).toBe(false)
        expect(zweites(p(100, 100), p(100, 100), 600, 650)).toBe(false)
        expect(zweites(null, p(100, 100), 150, 200)).toBe(false)
    })
})
