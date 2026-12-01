import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChartEngine } from "./engine";
import {
  type EngineBar,
  type EngineColors,
  type OverlayLine,
  type OverlaySegment,
} from "./types";

const TEST_COLORS: EngineColors = {
  background: "#000",
  text: "#fff",
  textDim: "#888",
  grid: "#222",
  up: "#0f0",
  down: "#f00",
  accent: "#0af",
  crosshair: "#666",
  crosshairLabelBg: "#111",
  volumeUp: "#0f04",
  volumeDown: "#f004",
};

function makeMockCanvas() {
  const ctx = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 40 })),
    arc: vi.fn(),
    lineWidth: 1,
    strokeStyle: "",
    fillStyle: "",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
  };
  return {
    style: {} as Record<string, string>,
    width: 0,
    height: 0,
    getContext: () => ctx,
    remove: vi.fn(),
  };
}

function makeMockContainer(width = 800, height = 500) {
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const captured = new Set<number>();
  const setPointerCapture = vi.fn((id: number) => {
    captured.add(id);
  });
  const releasePointerCapture = vi.fn((id: number) => {
    captured.delete(id);
  });
  const hasPointerCapture = vi.fn((id: number) => captured.has(id));

  const container = {
    style: {} as Record<string, string>,
    appendChild: vi.fn(),
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width,
      height,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    addEventListener: vi.fn(
      (type: string, fn: (e: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    ),
    setPointerCapture,
    releasePointerCapture,
    hasPointerCapture,
    dispatch(type: string, event: Record<string, unknown>) {
      for (const fn of listeners.get(type) ?? []) {
        fn({ type, ...event });
      }
    },
  };
  return { container, setPointerCapture, releasePointerCapture };
}

function makeBars(count = 20): EngineBar[] {
  return Array.from({ length: count }, (_, i) => ({
    time: 1_700_000_000 + i * 3600,
    open: 100 + i * 0.2,
    high: 102 + i * 0.2,
    low: 98 + i * 0.2,
    close: 101 + i * 0.2,
    volume: 1_000,
  }));
}

describe("ChartEngine pointer capture and drag-outside revert", () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origResizeObserver = globalThis.ResizeObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  let rafQueue: Array<FrameRequestCallback> = [];
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const q = rafQueue;
      rafQueue = [];
      for (const cb of q) cb(0);
    }
  };

  beforeEach(() => {
    rafQueue = [];
    (globalThis as unknown as Record<string, unknown>).document = {
      createElement: () => makeMockCanvas(),
    };
    (globalThis as unknown as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      matchMedia: () => ({
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as unknown as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    (globalThis as unknown as Record<string, unknown>).requestAnimationFrame = (
      cb: FrameRequestCallback,
    ) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    (globalThis as unknown as Record<string, unknown>).cancelAnimationFrame =
      vi.fn();
  });

  afterEach(() => {
    (globalThis as unknown as Record<string, unknown>).document = origDocument;
    (globalThis as unknown as Record<string, unknown>).window = origWindow;
    (globalThis as unknown as Record<string, unknown>).ResizeObserver =
      origResizeObserver;
    (globalThis as unknown as Record<string, unknown>).requestAnimationFrame =
      origRaf;
    (globalThis as unknown as Record<string, unknown>).cancelAnimationFrame =
      origCancelRaf;
  });

  it("does not call setPointerCapture during drawMode clicks", () => {
    const { container, setPointerCapture } = makeMockContainer();
    const engine = new ChartEngine(container as unknown as HTMLElement, {
      colors: TEST_COLORS,
      style: "candle",
      intraday: true,
      fontFamily: "monospace",
    });
    engine.setBars(makeBars());
    flushRaf();
    engine.setDrawMode("trendline");

    container.dispatch("pointerdown", {
      button: 0,
      pointerId: 7,
      clientX: 200,
      clientY: 200,
    });

    expect(setPointerCapture).not.toHaveBeenCalled();
    engine.destroy();
  });

  it("reverts alert line drag when released outside the chart bounds", () => {
    const { container, setPointerCapture } = makeMockContainer(800, 500);
    const onLineDragEnd = vi.fn();
    const engine = new ChartEngine(container as unknown as HTMLElement, {
      colors: TEST_COLORS,
      style: "candle",
      intraday: true,
      fontFamily: "monospace",
      onLineDragEnd,
    });
    engine.setBars(makeBars());

    const line: OverlayLine = {
      id: "alert-1",
      price: 101.5,
      color: "#ff0",
      dash: [4, 4],
      draggable: true,
      label: "Alert",
    };
    engine.setOverlays({ lines: [line], segments: [] });
    flushRaf();

    // Locate the line's exact screen Y from the computed scene.
    const internal = engine as unknown as {
      scene: { priceRange: { min: number; max: number }; layout: { price: { y: number; h: number } } };
    };
    const { min, max } = internal.scene.priceRange;
    const pr = internal.scene.layout.price;
    const lineY = pr.y + ((max - line.price) / (max - min)) * pr.h;

    container.dispatch("pointerdown", {
      button: 0,
      pointerId: 1,
      clientX: 200,
      clientY: lineY,
    });
    expect(setPointerCapture).toHaveBeenCalledWith(1);

    // Drag far above the chart (extreme price clamp), then release outside.
    container.dispatch("pointermove", {
      pointerId: 1,
      clientX: 200,
      clientY: -120,
    });
    expect(line.price).not.toBe(101.5);

    container.dispatch("pointerup", {
      pointerId: 1,
      clientX: 200,
      clientY: -120,
    });

    expect(line.price).toBe(101.5);
    expect(onLineDragEnd).not.toHaveBeenCalled();
    engine.destroy();
  });

  it("commits alert line drag when released inside the chart bounds", () => {
    const { container } = makeMockContainer(800, 500);
    const onLineDragEnd = vi.fn();
    const engine = new ChartEngine(container as unknown as HTMLElement, {
      colors: TEST_COLORS,
      style: "candle",
      intraday: true,
      fontFamily: "monospace",
      onLineDragEnd,
    });
    engine.setBars(makeBars());

    const line: OverlayLine = {
      id: "alert-2",
      price: 101.5,
      color: "#ff0",
      dash: [4, 4],
      draggable: true,
    };
    engine.setOverlays({ lines: [line], segments: [] });
    flushRaf();

    const internal = engine as unknown as {
      scene: { priceRange: { min: number; max: number }; layout: { price: { y: number; h: number } } };
    };
    const { min, max } = internal.scene.priceRange;
    const pr = internal.scene.layout.price;
    const lineY = pr.y + ((max - line.price) / (max - min)) * pr.h;

    container.dispatch("pointerdown", {
      button: 0,
      pointerId: 2,
      clientX: 200,
      clientY: lineY,
    });
    container.dispatch("pointermove", {
      pointerId: 2,
      clientX: 200,
      clientY: lineY + 30,
    });
    container.dispatch("pointerup", {
      pointerId: 2,
      clientX: 200,
      clientY: lineY + 30,
    });

    expect(onLineDragEnd).toHaveBeenCalledTimes(1);
    expect(onLineDragEnd.mock.calls[0][0]).toBe("alert-2");
    expect(onLineDragEnd.mock.calls[0][1]).not.toBe(101.5);
    engine.destroy();
  });

  it("reverts trendline segment drag when released outside the chart bounds", () => {
    const { container } = makeMockContainer(800, 500);
    const onSegmentDragEnd = vi.fn();
    const engine = new ChartEngine(container as unknown as HTMLElement, {
      colors: TEST_COLORS,
      style: "candle",
      intraday: true,
      fontFamily: "monospace",
      onSegmentDragEnd,
    });
    const bars = makeBars();
    engine.setBars(bars);

    const startA = { time: bars[5].time, price: 100.5 };
    const startB = { time: bars[15].time, price: 102.0 };
    const seg: OverlaySegment = {
      id: "seg-1",
      a: { ...startA },
      b: { ...startB },
      color: "#0ff",
      draggable: true,
    };
    engine.setOverlays({ lines: [], segments: [seg] });
    flushRaf();

    // Place engine directly into an active segDrag on endpoint 'a', mutate preview, release outside.
    const internal = engine as unknown as {
      segDrag: {
        id: string;
        seg: OverlaySegment;
        part: "a" | "b" | "width";
        startA: typeof startA;
        startB: typeof startB;
        startOffset?: number;
      } | null;
    };
    internal.segDrag = {
      id: "seg-1",
      seg,
      part: "a",
      startA: { ...startA },
      startB: { ...startB },
    };
    seg.a = { time: bars[5].time, price: 999.0 };

    container.dispatch("pointerup", {
      pointerId: 3,
      clientX: 900,
      clientY: 200,
    });

    expect(seg.a).toEqual(startA);
    expect(seg.b).toEqual(startB);
    expect(onSegmentDragEnd).not.toHaveBeenCalled();
    engine.destroy();
  });
});
