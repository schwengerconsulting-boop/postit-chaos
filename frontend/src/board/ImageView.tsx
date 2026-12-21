import { componentScope, h } from "harmaja"
import * as L from "lonna"
import { Board, Connection, Image } from "../../../common/src/domain"
import { Rect } from "../../../common/src/geometry"
import { AssetStore } from "../store/asset-store"
import { Dispatch } from "../store/board-store"
import { imSichtbereich, Stufe, stufeFuer, variantenUrl } from "./bild-stufe"
import { BoardCoordinateHelper } from "./board-coordinates"
import { BoardFocus } from "./board-focus"
import { itemDragToMove } from "./item-dragmove"
import { itemSelectionHandler } from "./item-selection"
import { ToolController } from "./tool-selection"
import { itemZIndex } from "./zIndices"

/** Sichtbarer Board-Ausschnitt (em) und Bildschirmpixel je em, entprellt aus BoardView. */
export type BildAnsicht = { sicht: Rect; pxProEm: number }

export const ImageView = ({
    id,
    image,
    assets,
    ansicht,
    board,
    isLocked,
    focus,
    toolController,
    coordinateHelper,
    latestConnection,
    dispatch,
}: {
    board: L.Property<Board>
    id: string
    image: L.Property<Image>
    isLocked: L.Property<boolean>
    focus: L.Atom<BoardFocus>
    toolController: ToolController
    coordinateHelper: BoardCoordinateHelper
    latestConnection: L.Property<Connection | null>
    dispatch: Dispatch
    assets: AssetStore
    ansicht: L.Property<BildAnsicht>
}) => {
    const { selected, onClick, onTouchStart } = itemSelectionHandler(
        id,
        "image",
        focus,
        toolController,
        board,
        coordinateHelper,
        latestConnection,
        dispatch,
    )
    // Variante nach angezeigter Größe: erst 480 px, beim Reinzoomen nur sichtbare Bilder höher schalten,
    // und zwar erst, wenn die größere Datei geladen ist (kein leeres Bild). Zurück wird nie geschaltet.
    const stufe = L.atom<Stufe>(0)
    const basis = L.view(image, (i) => assets.getAsset(i.assetId, i.src))
    let laedt: Stufe | null = null
    L.combine(image, ansicht, basis, (i: Image, a: BildAnsicht, b: string) => ({ i, a, b }))
        .applyScope(componentScope())
        .forEach(({ i, a, b }) => {
            if (!(a.pxProEm > 0) || !imSichtbereich(i, a.sicht)) return
            const ziel = stufeFuer(i.width * a.pxProEm * (window.devicePixelRatio || 1))
            if (ziel <= stufe.get() || (laedt !== null && ziel <= laedt)) return
            const url = variantenUrl(b, ziel)
            if (url === b) return
            laedt = ziel
            const vorab = new window.Image()
            const fertig = (ok: boolean) => {
                if (laedt === ziel) laedt = null
                if (ok && ziel > stufe.get() && basis.get() === b) stufe.set(ziel)
            }
            vorab.onload = () => fertig(true)
            vorab.onerror = () => fertig(false)
            vorab.src = url
        })
    const tool = toolController.tool
    return (
        <span
            className="image"
            data-testid={"image-" + id}
            onClick={onClick}
            onTouchStart={onTouchStart}
            ref={
                itemDragToMove(
                    id,
                    board,
                    focus,
                    toolController,
                    coordinateHelper,
                    latestConnection,
                    dispatch,
                    false,
                ) as any
            }
            style={L.view(
                image,
                (p: Image) =>
                    ({
                        top: 0,
                        left: 0,
                        transform: `translate(${p.x}em, ${p.y}em)`,
                        height: p.height + "em",
                        width: p.width + "em",
                        zIndex: itemZIndex(p),
                        position: "absolute",
                    } as any),
            )}
        >
            <img loading="lazy" src={L.view(basis, stufe, variantenUrl)} />
            {L.view(isLocked, (l) => l && <span className="lock">🔒</span>)}
        </span>
    )
}
