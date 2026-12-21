import fs from "fs"
import os from "os"
import path from "path"
import sharp from "sharp"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
    istUmrechenbar,
    nachrechnen,
    varianteOderNull,
    variantenErzeugen,
    variantenPfad,
    zielBreite,
} from "./bild-varianten"

let dir: string
const istAsset = (n: string) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(n)

async function bild(name: string, w: number, h: number, format: "png" | "jpeg" | "gif") {
    const buf = await sharp({ create: { width: w, height: h, channels: 3, background: "#3366aa" } })
        [format]()
        .toBuffer()
    fs.writeFileSync(path.join(dir, name), buf)
    return buf
}

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-varianten-"))
})
afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("Bildvarianten (Server)", () => {
    it("Zielbreite: Stufe, nie größer als das Original, Kanten höchstens 16.383 px", () => {
        expect(zielBreite("480", 2880, 15672)).toBe(480)
        expect(zielBreite("1440", 2880, 15672)).toBe(1440)
        expect(zielBreite("voll", 2880, 15672)).toBe(2880)
        expect(zielBreite("voll", 780, 18144)).toBe(704) // 780 * 16383 / 18144
        expect(zielBreite("1440", 300, 200)).toBe(300)
    })

    it("erkennt umrechenbare Arten an den ersten Bytes", async () => {
        const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } })
            .png()
            .toBuffer()
        const jpg = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } })
            .jpeg()
            .toBuffer()
        const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } })
            .webp()
            .toBuffer()
        const gif = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } })
            .gif()
            .toBuffer()
        expect(istUmrechenbar(png)).toBe(true)
        expect(istUmrechenbar(jpg)).toBe(true)
        expect(istUmrechenbar(webp)).toBe(true)
        expect(istUmrechenbar(gif)).toBe(false)
        expect(istUmrechenbar(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(false)
        // APNG: acTL vor IDAT
        const apng = Buffer.concat([
            png.subarray(0, 33),
            Buffer.from("\0\0\0\x08acTL\0\0\0\x02\0\0\0\0\0\0\0\0", "latin1"),
            png.subarray(33),
        ])
        expect(istUmrechenbar(apng)).toBe(false)
    })

    it("erzeugt drei WebP-Varianten in richtiger Größe, Original bleibt unverändert", async () => {
        const orig = await bild("hoch.png", 2000, 6000, "png")
        expect(await variantenErzeugen(dir, "hoch.png", true)).toBe(3)
        for (const [v, w, h] of [
            ["480", 480, 1440],
            ["1440", 1440, 4320],
            ["voll", 2000, 6000],
        ] as const) {
            const m = await sharp(variantenPfad(dir, "hoch.png", v)).metadata()
            expect([m.format, m.width, m.height]).toEqual(["webp", w, h])
        }
        expect(fs.readFileSync(path.join(dir, "hoch.png")).equals(orig)).toBe(true)
        expect(varianteOderNull(dir, "hoch.png", "480")).toBe(variantenPfad(dir, "hoch.png", "480"))
    })

    it("GIF bekommt keine Variante (Original wird ausgeliefert)", async () => {
        await bild("bewegt.gif", 50, 50, "gif")
        expect(await variantenErzeugen(dir, "bewegt.gif")).toBe(0)
        expect(varianteOderNull(dir, "bewegt.gif", "480")).toBeNull()
        expect(fs.existsSync(variantenPfad(dir, "bewegt.gif", "480"))).toBe(false)
    })

    it("fehlende Variante: sofort null, danach im Hintergrund erzeugt", async () => {
        await bild("spaet.jpg", 900, 600, "jpeg")
        expect(varianteOderNull(dir, "spaet.jpg", "1440")).toBeNull()
        for (let i = 0; i < 100 && !fs.existsSync(variantenPfad(dir, "spaet.jpg", "1440")); i++) {
            await new Promise((r) => setTimeout(r, 20))
        }
        const m = await sharp(variantenPfad(dir, "spaet.jpg", "1440")).metadata()
        expect([m.format, m.width, m.height]).toEqual(["webp", 900, 600])
    })

    it("nachrechnen: nur fehlende, Punkt-Dateien und Varianten-Ordner nicht als Asset", async () => {
        await bild("neu.png", 100, 100, "png")
        fs.writeFileSync(path.join(dir, ".halb.part"), "x")
        const r = await nachrechnen(dir, istAsset)
        expect(r.assets).toBe(4) // hoch.png, bewegt.gif, spaet.jpg, neu.png
        expect(r.erzeugt).toBe(5) // neu.png 3 + spaet.jpg 480 + voll
        expect(r.ohne).toBe(3) // bewegt.gif
        const nochmal = await nachrechnen(dir, istAsset)
        expect(nochmal.erzeugt).toBe(0)
    })
})
