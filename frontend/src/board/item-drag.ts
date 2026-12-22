import * as L from "lonna"
import { Board, Connection, getConnection, getItem, Item, Point } from "../../../common/src/domain"
import { emptySet } from "../../../common/src/sets"
import { BoardCoordinateHelper } from "./board-coordinates"
import { BoardFocus, getSelectedItemIds } from "./board-focus"
import { boardLocked } from "./board-lock"
import { isItemDragEnabled, isItemTouchDragEnabled } from "./item-drag-rules"
import { isWithinTapSlop } from "./double-tap"
import { getSingleTouch, isSingleTouch } from "./touchScreen"

export const DND_GHOST_HIDING_IMAGE = new Image()
// https://png-pixel.com/
DND_GHOST_HIDING_IMAGE.src =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="

export function onBoardItemDrag(
    elem: HTMLElement,
    id: string,
    board: L.Property<Board>,
    focus: L.Atom<BoardFocus>,
    coordinateHelper: BoardCoordinateHelper,
    onlyWhenSelected: boolean,
    doWhileDragging: (
        // TODO: this abstraction is leaking
        b: Board,
        dragStartPosition: Point,
        items: { current: Item; dragStartPosition: Item }[],
        connections: { current: Connection; dragStartPosition: Connection }[],
        xDiff: number,
        yDiff: number,
    ) => void,
    doOnDrop?: (b: Board, current: Item[]) => void,
    isResizeHandle = false,
) {
    type Drag = { pageX: number; pageY: number; preventDefault: () => void; stopPropagation: () => void }
    type DragEnd = { stopPropagation: () => void }

    const touch2Drag = (e: TouchEvent): Drag => {
        return {
            pageX: e.touches[0].pageX,
            pageY: e.touches[0].pageY,
            stopPropagation: () => e.stopPropagation(),
            preventDefault: () => e.preventDefault(),
        }
    }
    const touch2DragEnd = (e: TouchEvent): DragEnd => {
        return {
            stopPropagation: () => {},
        }
    }

    let dragStart: Drag | null = null
    let dragStartPositions: Board
    let currentPos: { x: number; y: number } | null = null

    // Gesperrt hängen keine Zieh-Handler am Element: das Ziehen landet beim Board und schwenkt es.
    const dragEnabled = L.view(focus, boardLocked, (f, locked) =>
        isItemDragEnabled(f, id, onlyWhenSelected, isResizeHandle, locked),
    )
    const touchDragEnabled = L.view(focus, boardLocked, (f, locked) =>
        isItemTouchDragEnabled(f, id, onlyWhenSelected, locked),
    )

    // Im Bearbeitungsmodus darf ein Text-Drag (markierten Text ziehen) nicht zum Board-Drag
    // (Rahmen aufziehen / Board schieben) hochblubbern, das würde die Bearbeitung beenden.
    const stopWhileEditing = (e: Event) => {
        const f = focus.get()
        if (f.status === "editing" && f.itemId === id) e.stopPropagation()
    }
    ;["dragstart", "drag", "dragend"].forEach((n) => elem.addEventListener(n, stopWhileEditing))

    const onDragStart = (e: DragEvent) => {
        e.dataTransfer?.setDragImage(DND_GHOST_HIDING_IMAGE, 0, 0)
        startDrag(e)
    }
    const startDrag = (e: Drag) => {
        e.stopPropagation()
        const f = focus.get()
        if (f.status === "dragging") {
            if (!f.itemIds.has(id)) {
                focus.set({ status: "dragging", itemIds: new Set([id]), connectionIds: emptySet() })
            }
        } else if (f.status === "selected" && f.itemIds.has(id)) {
            focus.set({ status: "dragging", itemIds: f.itemIds, connectionIds: f.connectionIds })
        } else {
            focus.set({ status: "dragging", itemIds: new Set([id]), connectionIds: emptySet() })
        }

        dragStart = e
        dragStartPositions = board.get()
    }

    let touchStart: Touch | null = null
    const onTouchStart = (e: TouchEvent) => {
        touchStart = getSingleTouch(e)
    }
    const onTouchMove = (e: TouchEvent) => {
        if (isSingleTouch(e)) {
            const d = touch2Drag(e)
            const f = focus.get()
            if (f.status !== "dragging" && touchStart && isWithinTapSlop(touchStart, e.touches[0])) {
                e.stopPropagation() // Zittern beim Tippen: weder ziehen noch das Board schwenken
                return
            }
            e.preventDefault()
            if (f.status !== "dragging") {
                // Ab dem Aufsetzen rechnen, sonst hinkt das Element dem Finger um die Tipp-Toleranz hinterher
                startDrag(touchStart ? { ...d, pageX: touchStart.pageX, pageY: touchStart.pageY } : d)
            }

            coordinateHelper.currentPageCoordinates.set({ x: d.pageX, y: d.pageY })
            drag(d)
        }
    }
    const onDrag = (e: DragEvent) => {
        drag(e)
    }

    const drag = (e: Drag) => {
        e.stopPropagation()
        const f = focus.get()
        if (f.status !== "dragging") {
            e.preventDefault()
            return
        }
        const newPos = coordinateHelper.boardCoordDiffFromThisPageCoordinate({
            x: dragStart!.pageX,
            y: dragStart!.pageY,
        })
        if (currentPos && currentPos.x == newPos.x && currentPos.y === newPos.y) {
            return
        }
        currentPos = newPos
        const { x: xDiff, y: yDiff } = newPos

        const b = board.get()
        const items = [...f.itemIds].map((id) => {
            const current = b.items[id]
            const dragStartPosition = dragStartPositions.items[id]
            if (!current || !dragStartPosition) throw Error("Item not found: " + id)
            return {
                current,
                dragStartPosition,
            }
        })
        const connections = [...f.connectionIds].map((id) => {
            const current = getConnection(b)(id)
            const dragStartPosition = getConnection(dragStartPositions)(id)
            if (!current || !dragStartPosition) throw Error("Connection not found: " + id)
            return { current, dragStartPosition }
        })
        const dragStartBoardPos = coordinateHelper.pageToBoardCoordinates({
            x: dragStart!.pageX,
            y: dragStart!.pageY,
        })
        doWhileDragging(b, dragStartBoardPos, items, connections, xDiff, yDiff)
    }

    const onTouchEnd = (e: TouchEvent) => {
        // Nur nach echtem Ziehen: beim Tippen muss der Klick danach noch kommen, er wählt das Element aus.
        if (focus.get().status === "dragging") {
            e.preventDefault()
            dragEnd(touch2DragEnd(e))
        }
    }
    const onDragEnd = (e: DragEvent) => {
        dragEnd(e)
    }
    const dragEnd = (e: DragEnd) => {
        e.stopPropagation()
        focus.modify((f) => {
            if (f.status !== "dragging") {
                return f
            }
            if (doOnDrop) {
                const b = board.get()
                const items = [...f.itemIds].map(getItem(b))
                doOnDrop(b, items)
            }
            currentPos = null
            return { status: "selected", itemIds: f.itemIds, connectionIds: f.connectionIds }
        })
    }

    dragEnabled.forEach((enabled) => {
        if (enabled) {
            elem.addEventListener("dragstart", onDragStart)
            elem.addEventListener("drag", onDrag)
            elem.addEventListener("dragend", onDragEnd)
        } else {
            elem.removeEventListener("dragstart", onDragStart)
            elem.removeEventListener("drag", onDrag)
            elem.removeEventListener("dragend", onDragEnd)
        }
    })
    touchDragEnabled.forEach((enabled) => {
        if (enabled) {
            elem.addEventListener("touchstart", onTouchStart)
            elem.addEventListener("touchmove", onTouchMove)
            elem.addEventListener("touchend", onTouchEnd)
            elem.addEventListener("touchcancel", onTouchEnd)
        } else {
            elem.removeEventListener("touchstart", onTouchStart)
            elem.removeEventListener("touchmove", onTouchMove)
            elem.removeEventListener("touchend", onTouchEnd)
            elem.removeEventListener("touchcancel", onTouchEnd)
        }
    })
}
