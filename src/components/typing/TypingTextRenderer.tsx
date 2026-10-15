'use client';

/**
 * TypingTextRenderer.tsx
 * Renders the passage character-by-character with colour coding.
 * Virtual scroll: keeps the active line visible using an out-of-bounds check
 * and smooth programmatic scrolling to avoid continuous layout thrashing.
 *
 * Performance notes:
 *  - CharSpan independently subscribes to the store for its own state and cursor status.
 *  - TypingTextRenderer renders exactly once per passage. It does NOT re-render on keystrokes.
 */

import React, { useRef, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { TypingEngineStore } from './useTypingEngine';

interface CharProps {
  char: string;
  idx: number;
  store: TypingEngineStore;
  finished: boolean;
  cursorRef: React.MutableRefObject<HTMLSpanElement | null>;
  /** Every char element, by index (the smooth caret measures these). */
  els: React.MutableRefObject<Array<HTMLSpanElement | null>>;
  /** Smooth caret mode: the active char no longer draws its own caret bar. */
  smooth: boolean;
}

// Memoized individual character that autonomously manages its own state!
const CharSpan = React.memo(function CharSpan({ char, idx, store, finished, cursorRef, els, smooth }: CharProps) {
  const [state, setState] = useState(store.getCharState(idx));
  const [isCursor, setIsCursor] = useState(!finished && store.getCursor() === idx);

  // Subscribe to my own character state updates
  useEffect(() => store.subscribeChar(idx, setState), [store, idx]);
  
  // Subscribe to cursor movements to see if I am now the cursor
  useEffect(() => {
    return store.subscribeCursor(pos => {
      const imCursor = !finished && pos === idx;
      setIsCursor(prev => prev !== imCursor ? imCursor : prev);
    });
  }, [store, idx, finished]);

  let color: string;
  if (state === 'correct') color = '#d1d0c5';
  else if (state === 'incorrect') color = '#ca4754';
  else color = '#646669';

  return (
    <span
      ref={(el) => {
        els.current[idx] = el;
        if (el && isCursor) cursorRef.current = el;
      }}
      style={{
        color,
        // Caret: a bright bar on the left edge of the active character (no layout shift).
        boxShadow: isCursor && !smooth ? 'inset 2px 0 0 #e2b714' : undefined,
        backgroundColor:
          state === 'incorrect' && char === ' '
            ? 'rgba(202,71,84,0.3)'
            : undefined,
      }}
    >
      {char}
    </span>
  );
});

interface Props {
  passage: string;
  store: TypingEngineStore;
  finished: boolean;
  /** Cosmetic: a single caret that glides between characters instead of jumping (Practice only). */
  smoothCaret?: boolean;
}

const TypingTextRenderer = React.memo(function TypingTextRenderer({
  passage,
  store,
  finished,
  smoothCaret = false,
}: Props) {
  const cursorRef = useRef<HTMLSpanElement | null>(null);
  const els = useRef<Array<HTMLSpanElement | null>>([]);
  const caretRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [globalCursor, setGlobalCursor] = useState(store.getCursor());

  // useMemo prevents splitting a 500-char string on every render (though it only renders once now)
  const chars = useMemo(() => passage.split(''), [passage]);

  // We need to know the global cursor position JUST for scrolling and the end-of-passage blinking cursor
  useEffect(() => {
    return store.subscribeCursor(setGlobalCursor);
  }, [store]);

  // Smooth caret: place one absolutely-positioned bar on the active character. Moving it with a CSS
  // transition makes it glide (also across line wraps); typing logic is not involved at all.
  useLayoutEffect(() => {
    if (!smoothCaret) return;
    const place = (pos: number) => {
      const caret = caretRef.current;
      if (!caret) return;
      const last = chars.length - 1;
      const atEnd = pos > last;
      const el = els.current[atEnd ? last : pos];
      if (!el) return;
      const x = el.offsetLeft + (atEnd ? el.offsetWidth : 0);
      caret.style.height = `${el.offsetHeight}px`;
      caret.style.transform = `translate(${x}px, ${el.offsetTop}px)`;
      caret.style.opacity = '1';
    };
    place(store.getCursor());
    const unsub = store.subscribeCursor(place);
    const onResize = () => place(store.getCursor());
    window.addEventListener('resize', onResize);
    // Fonts / layout may settle after the first paint.
    const settle = setTimeout(onResize, 150);
    return () => {
      unsub();
      window.removeEventListener('resize', onResize);
      clearTimeout(settle);
    };
  }, [smoothCaret, store, chars]);

  // Scroll cursor into view ONLY when it leaves the visible boundary
  useEffect(() => {
    if (!cursorRef.current || !containerRef.current) return;
    const cursor = cursorRef.current;
    const container = containerRef.current;
    
    // We defer the scroll measurement to avoid synchronous layout thrashing on the same frame
    const rafId = requestAnimationFrame(() => {
      const cursorRect = cursor.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      
      // Check if cursor has moved below the visible text area (or above it)
      if (cursorRect.bottom > containerRect.bottom - 4 || cursorRect.top < containerRect.top + 4) {
        cursor.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    });

    return () => cancelAnimationFrame(rafId);
  }, [globalCursor]); // This effect still runs on keystrokes, but without re-rendering the 300 characters!

  if (!passage) return null;

  return (
    <div
      ref={containerRef}
      className="relative overflow-y-auto"
      style={{
        maxHeight: '9.6rem',    // Exactly 3 visible lines (3 * 3.2rem)
        lineHeight: '3.2rem',
        wordBreak: 'break-word',
        scrollbarWidth: 'none',
        msOverflowStyle: 'none',
      } as React.CSSProperties}
    >
      <p
        className="font-mono text-[1.65rem] select-none"
        style={{ whiteSpace: 'pre-wrap', position: 'relative' }}
        aria-label="Typing passage"
        role="textbox"
        aria-readonly="true"
      >
        {smoothCaret && (
          <div
            ref={caretRef}
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              width: '2px',
              borderRadius: '1px',
              background: '#e2b714',
              opacity: 0,
              pointerEvents: 'none',
              transition: 'transform 110ms cubic-bezier(0.22, 1, 0.36, 1)',
              willChange: 'transform',
            }}
          />
        )}
        {chars.map((char, idx) => (
          <CharSpan
            key={idx}
            char={char}
            idx={idx}
            store={store}
            finished={finished}
            cursorRef={cursorRef}
            els={els}
            smooth={smoothCaret}
          />
        ))}
        {/* Blinking cursor at end of passage */}
        {!smoothCaret && !finished && globalCursor >= chars.length && (
          <span
            ref={cursorRef}
            style={{
              display: 'inline-block',
              width: '2px',
              height: '1.1em',
              background: '#e2b714',
              marginLeft: '1px',
              verticalAlign: 'text-bottom',
              animation: 'blink-cursor 1s step-end infinite',
            }}
          />
        )}
      </p>
    </div>
  );
});

export default TypingTextRenderer;
