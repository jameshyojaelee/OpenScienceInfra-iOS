/**
 * Unified Pointer Events gesture recognizer for scientific canvases on iPadOS & iOS.
 *
 * Handles:
 * - 2-finger pinch-zoom + pan (with focal point preservation)
 * - Long-press (500ms stationary touch) -> synthetic context menu trigger
 * - Apple Pencil (`pointerType === 'pen'`) palm rejection while pen is active
 */

export interface CanvasGestureCallbacks {
  onPinchZoom?: (ev: {
    scaleDelta: number;
    centerX: number;
    centerY: number;
    panDeltaX: number;
    panDeltaY: number;
  }) => void;
  onLongPress?: (ev: { clientX: number; clientY: number; pointerType: string }) => void;
  onPenHover?: (ev: { clientX: number; clientY: number; pressure: number }) => void;
  /** Optional predicate; return true if 1-finger touch should be ignored while Apple Pencil is down */
  palmRejection?: boolean;
}

interface ActivePoint {
  x: number;
  y: number;
  pointerType: string;
}

export function attachCanvasGestures(
  element: HTMLElement,
  callbacks: CanvasGestureCallbacks,
): () => void {
  const points = new Map<number, ActivePoint>();
  let penActive = false;
  let lastPinchDist = 0;
  let lastCenter = { x: 0, y: 0 };
  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let longPressOrigin: { x: number; y: number } | null = null;

  const clearLongPress = () => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressOrigin = null;
  };

  const twoPointMetrics = () => {
    const [a, b] = Array.from(points.values());
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return {
      dist: Math.hypot(dx, dy),
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
    };
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === 'pen') {
      penActive = true;
    } else if (e.pointerType === 'touch' && penActive && callbacks.palmRejection !== false) {
      return;
    }

    try {
      element.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic or detached PointerEvents may not support pointer capture
    }

    points.set(e.pointerId, { x: e.clientX, y: e.clientY, pointerType: e.pointerType });

    if (points.size === 1 && e.pointerType !== 'mouse') {
      clearLongPress();
      longPressOrigin = { x: e.clientX, y: e.clientY };
      longPressTimer = setTimeout(() => {
        if (points.size === 1 && longPressOrigin) {
          callbacks.onLongPress?.({
            clientX: longPressOrigin.x,
            clientY: longPressOrigin.y,
            pointerType: e.pointerType,
          });
        }
        clearLongPress();
      }, 500);
    } else if (points.size >= 2) {
      clearLongPress();
      const { dist, cx, cy } = twoPointMetrics();
      lastPinchDist = Math.max(dist, 1);
      lastCenter = { x: cx, y: cy };
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!points.has(e.pointerId)) {
      if (e.pointerType === 'pen' && e.buttons === 0) {
        callbacks.onPenHover?.({
          clientX: e.clientX,
          clientY: e.clientY,
          pressure: e.pressure,
        });
      }
      return;
    }

    points.set(e.pointerId, { x: e.clientX, y: e.clientY, pointerType: e.pointerType });

    if (points.size === 1 && longPressOrigin) {
      const moved = Math.hypot(e.clientX - longPressOrigin.x, e.clientY - longPressOrigin.y);
      if (moved > 10) {
        clearLongPress();
      }
    } else if (points.size === 2) {
      const { dist, cx, cy } = twoPointMetrics();
      const safeDist = Math.max(dist, 1);
      const scaleDelta = lastPinchDist > 0 ? safeDist / lastPinchDist : 1;
      const panDeltaX = cx - lastCenter.x;
      const panDeltaY = cy - lastCenter.y;
      lastPinchDist = safeDist;
      lastCenter = { x: cx, y: cy };
      callbacks.onPinchZoom?.({
        scaleDelta,
        centerX: cx,
        centerY: cy,
        panDeltaX,
        panDeltaY,
      });
    }
  };

  const onPointerEnd = (e: PointerEvent) => {
    if (!points.has(e.pointerId) && e.pointerType !== 'pen') return;
    points.delete(e.pointerId);
    try {
      if (element.hasPointerCapture?.(e.pointerId)) {
        element.releasePointerCapture?.(e.pointerId);
      }
    } catch {
      // Ignore release errors on synthetic events
    }
    if (e.pointerType === 'pen') {
      penActive = Array.from(points.values()).some((p) => p.pointerType === 'pen');
    }
    if (points.size === 2) {
      // Re-anchor pinch baseline when dropping from 3+ fingers to 2 so there is zero zoom/pan jump.
      const { dist, cx, cy } = twoPointMetrics();
      lastPinchDist = Math.max(dist, 1);
      lastCenter = { x: cx, y: cy };
    } else if (points.size < 2) {
      lastPinchDist = 0;
    }
    if (points.size === 0) {
      penActive = false;
      clearLongPress();
    }
  };

  const onWindowBlur = () => {
    points.clear();
    penActive = false;
    lastPinchDist = 0;
    clearLongPress();
  };

  element.addEventListener('pointerdown', onPointerDown, { passive: true });
  element.addEventListener('pointermove', onPointerMove, { passive: true });
  element.addEventListener('pointerup', onPointerEnd, { passive: true });
  element.addEventListener('pointercancel', onPointerEnd, { passive: true });
  if (typeof window !== 'undefined') {
    window.addEventListener('pointerup', onPointerEnd, { passive: true });
    window.addEventListener('pointercancel', onPointerEnd, { passive: true });
    window.addEventListener('blur', onWindowBlur);
  }

  return () => {
    clearLongPress();
    element.removeEventListener('pointerdown', onPointerDown);
    element.removeEventListener('pointermove', onPointerMove);
    element.removeEventListener('pointerup', onPointerEnd);
    element.removeEventListener('pointercancel', onPointerEnd);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('blur', onWindowBlur);
    }
  };
}
