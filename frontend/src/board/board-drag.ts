import { componentScope } from "harmaja"
import * as _ from "lodash"
import * as L from "lonna"
import { connectionRect } from "../../../common/src/connection-utils"
import { Board, Connection, Point } from "../../../common/src/domain"
import { containedBy, overlaps, Rect, rectFromPoints } from "../../../common/src/geometry"
import { Dispatch } from "../store/server-connection"
import { BoardCoordinateHelper, BoardCoordinates } from "./board-coordinates"
import { BoardFocus, getSelectedConnectionIds, getSelectedItemIds, isAnythingSelected, noFocus } from "./board-focus"
import { newConnectionCreator } from "./item-connect"
import { DND_GHOST_HIDING_IMAGE } from "./item-drag"
import { isBoardDragBlockedByEditing } from "./item-drag-rules"
import { ToolController } from "./tool-selection"
import { getSingleTouch } from "./touchScreen"

export type DragAction =
    | { action: "select"; selectedAtStart: BoardFocus }
    | { action: "pan" }
    | { action: "none" }
    | { action: "connect"; startPos: Point }

export function boardDragHandler({
    boardElem,
    scrollElem,
    coordinateHelper,
    latestConnection,
    board,
    toolController,
    focus,
    dispatch,
}: {
    boardElem: L.Property<HTMLElement | null>
    scrollElem: L.Property<HTMLElement | null>
    coordinateHelper: BoardCoordinateHelper
    latestConnection: L.Property<Connection | null>
    board: L.Property<Board>
    toolController: ToolController
    focus: L.Atom<BoardFocus>
    dispatch: Dispatch
}) {
    let start: L.Atom<BoardCoordinates | null> = L.atom(null)
    let current: L.Atom<BoardCoordinates | null> = L.atom(null)
    let rect: L.Property<Rect | null> = L.view(start, current, (s, c) => {
        if (!s || !c) return null
        return rectFromPoints(s, c)
    })
    const tool = toolController.tool

    const connector = newConnectionCreator(board, focus, latestConnection, dispatch)

    const dragAction = L.atom<DragAction>({ action: "none" })

    boardElem.forEach((el) => {
        if (!el) return
        // Das Drag-Ereignis hat bei verschiebbarem Board das Board als Ziel, nicht das Element darunter.
        // Darum merken wir uns, wo der Mausdruck lag.
        let mouseDownItemId: string | null = null
        el.addEventListener(
            "mousedown",
            (e) => {
                const target = e.target as HTMLElement | null
                mouseDownItemId = target?.closest?.("[data-itemid]")?.getAttribute("data-itemid") ?? null
                // Mausdruck am Rand/Innenabstand des bearbeiteten Elements (nicht im Text): nichts starten und den
                // Fokus im Editor lassen. Das Loslassen ausserhalb des Elements zaehlt sonst als Klick auf das Board
                // und beendet die Bearbeitung.
                if (isBoardDragBlockedByEditing(focus.get(), mouseDownItemId) && !target?.closest(".ql-editor")) {
                    e.preventDefault()
                    const swallow = (ev: Event) => {
                        if (ev.target === el) ev.stopImmediatePropagation()
                    }
                    el.addEventListener("click", swallow, { capture: true, once: true })
                    setTimeout(() => el.removeEventListener("click", swallow, true), 1000)
                }
            },
            true,
        )

        el.addEventListener("dragstart", (e) => {
            if (isBoardDragBlockedByEditing(focus.get(), mouseDownItemId)) {
                e.preventDefault()
                return
            }
            const t = tool.get()
            const shouldDragSelect = t === "pan" ? !!e.altKey || !!e.shiftKey : !e.altKey
            e.dataTransfer?.setDragImage(DND_GHOST_HIDING_IMAGE, 0, 0)
            const pos = coordinateHelper.pageToBoardCoordinates({ x: e.pageX, y: e.pageY })
            start.set(pos)
            current.set(pos)
            if (t === "connect") {
                dragAction.set({ action: "connect", startPos: pos })
            } else if (!shouldDragSelect) {
                dragAction.set({ action: "pan" })
            } else {
                const f = focus.get()
                const selectedAtStart = e.shiftKey ? f : noFocus
                const anySelected = isAnythingSelected(selectedAtStart)
                focus.set(
                    anySelected
                        ? {
                              status: "selected",
                              itemIds: getSelectedItemIds(selectedAtStart),
                              connectionIds: getSelectedConnectionIds(selectedAtStart),
                          }
                        : noFocus,
                )
                dragAction.set({ action: "select", selectedAtStart })
            }
        })

        el.addEventListener(
            "drag",
            _.throttle(
                (e: DragEvent) => {
                    const coords = coordinateHelper.currentBoardCoordinates.get()
                    current.set(coords)
                    const da = dragAction.get()
                    if (da.action === "select") {
                        const bounds = rect.get()!
                        const startPoint = start.get()!
                        const b = board.get()

                        const itemIds = new Set([
                            ...Object.values(b.items)
                                .filter((i) => overlaps(i, bounds) && !containedBy(startPoint, i) && !i.hidden) // Do not select container if drag originates from within container
                                .map((i) => i.id),
                            ...getSelectedItemIds(da.selectedAtStart),
                        ])

                        const connectionIds = new Set([
                            ...b.connections.filter((c) => overlaps(connectionRect(b)(c), bounds)).map((i) => i.id),
                            ...getSelectedConnectionIds(da.selectedAtStart),
                        ])

                        itemIds.size + connectionIds.size > 0
                            ? focus.set({ status: "selected", itemIds, connectionIds })
                            : focus.set(noFocus)
                    } else if (da.action === "pan") {
                        const s = start.get()
                        const c = current.get()
                        s &&
                            c &&
                            (el.style.transform = `translate(${coordinateHelper.emToPagePx(
                                c.x - s.x,
                            )}px, ${coordinateHelper.emToPagePx(c.y - s.y)}px)`)
                    } else if (da.action === "connect") {
                        connector.whileDragging(da.startPos, coords, "connect")
                    }
                },
                15,
                { leading: true, trailing: true },
            ),
        )

        el.addEventListener("drop", end)

        el.addEventListener("dragend", reset)

        function reset() {
            const da = dragAction.get()
            if (da.action === "pan") {
                boardElem.get()!.style.transform = "translate(0, 0)"
                if (!start.get() || !current.get()) return
                const s = document.querySelector(".scroll-container")!
                const { x: startX, y: startY } = start.get()!
                const { x, y } = current.get()!
                const xDiff = coordinateHelper.emToPagePx(startX - x)
                const yDiff = coordinateHelper.emToPagePx(startY - y)
                s.scrollBy(xDiff, yDiff)
            } else if (da.action === "connect") {
                toolController.useDefaultTool()
                connector.endDrag()
            }
            dragAction.set({ action: "none" })
        }

        function end() {
            reset()
            if (start.get()) {
                start.set(null)
                current.set(null)
            }
        }

        // Ohne preventDefault käme nach dem Berühren der Board-Fläche noch ein Klick hinterher.
        const preventDefaultTouch = (e: TouchEvent) => {
            if (e.target === el) e.preventDefault()
        }
        el.addEventListener("touchmove", preventDefaultTouch)
        el.addEventListener("touchend", preventDefaultTouch)
    })

    // Ein Finger schwenkt das Board genau um den Fingerweg, auch vom leeren Rand neben dem Board aus. Das eigene
    // Scrollen des Browsers ist per CSS aus (touch-action: none, board.scss), sonst liefe es auf Elementen zusätzlich
    // mit und die Ansicht landete viel zu weit.
    scrollElem.forEach((scroll) => {
        if (!scroll) return
        let previous: Touch | null = null
        // Der Browser rundet die Scroll-Position auf ganze Pixel. Den Rest mitnehmen, sonst bleibt das Board bei
        // langsamem Wischen (Schritte unter 1 px) hinter dem Finger zurück.
        let restX = 0
        let restY = 0
        const reset = (e: TouchEvent) => {
            const drawing = (e.target as Element | null)?.closest?.(".draw-layer")
            previous = drawing ? null : getSingleTouch(e)
            restX = restY = 0
        }
        scroll.addEventListener("touchstart", reset, true)
        scroll.addEventListener("touchend", reset, true)
        scroll.addEventListener("touchcancel", reset, true)
        // Nicht in der Capture-Phase: ein gezogenes Element (item-drag.ts) stoppt das Ereignis, dann nicht schwenken.
        scroll.addEventListener("touchmove", (e) => {
            const touch = getSingleTouch(e)
            if (previous && touch) {
                const x = restX + previous.pageX - touch.pageX
                const y = restY + previous.pageY - touch.pageY
                const { scrollLeft, scrollTop } = scroll
                scroll.scrollBy(x, y)
                restX = x - (scroll.scrollLeft - scrollLeft)
                restY = y - (scroll.scrollTop - scrollTop)
                // Am Rand der Fläche geht es nicht weiter: nichts aufsparen, Zurückwischen greift sofort
                if (Math.abs(restX) > 1) restX = 0
                if (Math.abs(restY) > 1) restY = 0
                previous = touch
            }
        })
    })

    return {
        selectionRect: L.pipe(
            L.combine(rect, dragAction, (rect: Rect | null, dragAction: DragAction) => {
                if (!rect || dragAction.action !== "select") return null
                return rect
            }),
            L.skipDuplicates<Rect | null>(_.isEqual, componentScope()),
        ),
    }
}
