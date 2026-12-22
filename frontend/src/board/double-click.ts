import { componentScope } from "harmaja"
import * as L from "lonna"
import { doubleTapDetector } from "./double-tap"
import { getSingleTouch, IS_TOUCHSCREEN } from "./touchScreen"

export function installDoubleClickHandler(action: (e: JSX.UIEvent) => boolean) {
    if (IS_TOUCHSCREEN) {
        const detector = doubleTapDetector()
        const scope = componentScope()
        L.fromEvent<JSX.TouchEvent>(window, "touchstart")
            .pipe(L.applyScope(scope))
            .forEach((e) => {
                const ignore = !!(e as any).PREVENT_DBL_CLICK
                detector.touchStart(ignore ? null : getSingleTouch(e), Date.now())
            })
        L.fromEvent<JSX.TouchEvent>(window, "touchend")
            .pipe(L.applyScope(scope))
            .forEach((e) => {
                // Nur wenn etwas angelegt wurde: keinen Klick nachreichen, er würde die neue Notiz gleich wieder
                // abwählen. Sonst (z. B. zweimal schnell auf Zoom) muss der zweite Klick durchkommen.
                if (detector.touchEnd(e.changedTouches[0], Date.now()) && action(e)) e.preventDefault()
            })
    } else {
        L.fromEvent<JSX.MouseEvent>(window, "dblclick")
            .pipe(L.applyScope(componentScope()))
            .forEach((e) => {
                e.preventDefault()
                action(e)
            })
    }
}

export function preventDoubleClick(e: JSX.TouchEvent) {
    ;(e as any).PREVENT_DBL_CLICK = true
}
