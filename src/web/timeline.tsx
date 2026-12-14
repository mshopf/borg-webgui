// The archive timeline: an ordinal ruler (one tick per backup) and the version bars of each entry,
// both with the pinned backup as a line across.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { densityBands, densityName, positionAt, rulerLabels } from './archives.js';
import { segments } from './versions.js';
import type { RefObject } from 'preact';
import type { Archive } from './archives.js';

/** Left edge (in %) of a 0-based position on a ruler of `count` backups. */
function left (position: number, count: number): string { return String (position / count * 100) + '%'; }
function centre (position: number, count: number): string { return String ((position + 0.5) / count * 100) + '%'; }
function positionOf (event: MouseEvent, count: number): number {
    const target = event.currentTarget as HTMLElement;
    const box = target.getBoundingClientRect ();
    return positionAt (box.width > 0 ? (event.clientX - box.left) / box.width : 1, count);
}

/** Width of an element, kept current. */
function useWidth (fallback: number): [RefObject<HTMLDivElement | null>, number] {
    const ref = useRef<HTMLDivElement> (null);
    const [width, setWidth] = useState (fallback);
    useEffect (() => {
        const element = ref.current;
        if (!element) return undefined;
        const measure = () => { if (element.clientWidth > 0) setWidth (element.clientWidth); };
        measure ();
        if (!('ResizeObserver' in window)) return undefined;
        const observer = new window.ResizeObserver (measure);
        observer.observe (element);
        return () => { observer.disconnect (); };
    }, []);
    return [ref, width];
}

/**
 * The ruler: density bands (daily, weekly, monthly), ticks, date labels and the pinned backup. Click or
 * use the arrow keys to pin another backup.
 */
export function Ruler ({ archives, pin, onPin }: { archives: readonly Archive[]; pin: number; onPin: (position: number) => void }) {
    const [ref, width] = useWidth (480);
    const count = archives.length;
    const bands = useMemo (() => densityBands (archives), [archives]);
    const labels = useMemo (() => rulerLabels (archives, bands, width), [archives, bands, width]);
    const pinned = archives[pin];
    const keys: Record<string, number> = { ArrowLeft: pin - 1, ArrowRight: pin + 1, PageUp: pin - 10, PageDown: pin + 10, Home: 0, End: count - 1 };
    const onKeyDown = (event: KeyboardEvent) => {
        const next = keys[event.key];
        if (next === undefined) return;
        event.preventDefault ();
        onPin (Math.min (count - 1, Math.max (0, next)));
    };
    return (
        <div ref={ref} class="ruler" role="slider" tabIndex={0} aria-label="Pinned backup" aria-valuemin={1} aria-valuemax={count} aria-valuenow={pin + 1}
            aria-valuetext={pinned?.title} onKeyDown={onKeyDown} onClick={event => { onPin (positionOf (event, count)); }}>
            <div class="bands">
                {bands.map (band => <span key={band.from} class={'band ' + band.density} title={densityName (band.density)}
                    style={{ left: left (band.from, count), width: 'calc(' + left (band.to - band.from + 1, count) + ' - 1px)' }} />)}
            </div>
            {width / Math.max (1, count) >= 3 && <div class="ticks" style={{ '--n': String (count) }} />}
            {labels.map (label => <span key={label.position} class={label.end ? 'lab end' : 'lab'} style={label.end ? undefined : { left: left (label.position, count) }}>{label.text}</span>)}
            {pinned && <>
                <span class="pin" style={{ left: centre (pin, count) }} />
                <span class="pinlab" style={{ left: 'clamp(70px, ' + centre (pin, count) + ', calc(100% - 70px))' }}>{pinned.title}</span>
            </>}
        </div>
    );
}

/** Presence of an entry across the backups: versions alternate two tones; directories are grey. */
export function VersionBars ({ history, directory, archives, positions, pin, onPin }: {
    history: readonly number[] | undefined; directory: boolean; archives: readonly Archive[]; positions: ReadonlyMap<number, number>;
    pin: number | undefined; onPin: (position: number) => void;
}) {
    const count = archives.length;
    return (
        <div class="hist" onClick={event => { onPin (positionOf (event, count)); }}>
            {segments (history, directory).map (segment => {
                const from = positions.get (segment.from), to = positions.get (segment.to);
                if (from === undefined || to === undefined) return null;
                const first = archives[from], last = archives[to];
                const title = first && last ? (from === to ? first.title : first.title + ' to ' + last.title + ', ' + String (to - from + 1) + ' backups') : undefined;
                return <b key={segment.from} class={directory ? 'dir' : segment.version % 2 ? 'v1' : 'v0'} title={title}
                    style={{ left: left (from, count), width: 'max(2px, calc(' + left (to - from + 1, count) + ' - 1px))' }} />;
            })}
            {pin !== undefined && <span class="pin" style={{ left: centre (pin, count) }} />}
        </div>
    );
}
