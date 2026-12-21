import { describe, expect, it } from "vitest"
import { imSichtbereich, stufeFuer, variantenUrl } from "./bild-stufe"

describe("Bildvarianten im Board", () => {
    it("Stufe nach gebrauchten Gerätepixeln", () => {
        expect(stufeFuer(58)).toBe(0)
        expect(stufeFuer(480)).toBe(0)
        expect(stufeFuer(481)).toBe(1)
        expect(stufeFuer(1440)).toBe(1)
        expect(stufeFuer(1441)).toBe(2)
    })
    it("Variante nur für eigene Assets, Daten-URLs und Fremdes unverändert", () => {
        expect(variantenUrl("/assets/abc123.png", 0)).toBe("/assets/abc123.png?w=480")
        expect(variantenUrl("/assets/0cc175b9c0f1b6a831c399e269772661", 2)).toBe(
            "/assets/0cc175b9c0f1b6a831c399e269772661?w=voll",
        )
        expect(variantenUrl("data:image/png;base64,AAAA", 1)).toBe("data:image/png;base64,AAAA")
        expect(variantenUrl("/not-uploaded-yet.png", 1)).toBe("/not-uploaded-yet.png")
        expect(variantenUrl("https://example.org/assets/x.png", 1)).toBe("https://example.org/assets/x.png")
        expect(variantenUrl("/assets/../x", 1)).toBe("/assets/../x")
    })
    it("sichtbar mit Vorlade-Rand, leere Sicht nie", () => {
        const sicht = { x: 0, y: 0, width: 100, height: 100 }
        expect(imSichtbereich({ x: 10, y: 10, width: 5, height: 5 }, sicht)).toBe(true)
        expect(imSichtbereich({ x: 140, y: 10, width: 5, height: 5 }, sicht)).toBe(true)
        expect(imSichtbereich({ x: 151, y: 10, width: 5, height: 5 }, sicht)).toBe(false)
        expect(imSichtbereich({ x: 10, y: -200, width: 5, height: 5 }, sicht)).toBe(false)
        expect(imSichtbereich({ x: 10, y: 10, width: 5, height: 5 }, { x: 0, y: 0, width: 0, height: 0 })).toBe(false)
    })
})
