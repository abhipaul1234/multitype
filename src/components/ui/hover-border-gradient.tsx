'use client';

import React, { useEffect, useState } from 'react';

type Direction = 'TOP' | 'LEFT' | 'BOTTOM' | 'RIGHT';

const MOVING_MAP: Record<Direction, string> = {
  TOP: 'radial-gradient(20.7% 50% at 50% 0%, hsl(0, 0%, 100%) 0%, rgba(255, 255, 255, 0) 100%)',
  LEFT: 'radial-gradient(16.6% 43.1% at 0% 50%, hsl(0, 0%, 100%) 0%, rgba(255, 255, 255, 0) 100%)',
  BOTTOM: 'radial-gradient(20.7% 50% at 50% 100%, hsl(0, 0%, 100%) 0%, rgba(255, 255, 255, 0) 100%)',
  RIGHT: 'radial-gradient(16.2% 41.199999999999996% at 100% 50%, hsl(0, 0%, 100%) 0%, rgba(255, 255, 255, 0) 100%)',
};

const HIGHLIGHT =
  'radial-gradient(75% 181.15942028985506% at 50% 50%, #3275F8 0%, rgba(255, 255, 255, 0) 100%)';

const DIRECTIONS: Direction[] = ['TOP', 'LEFT', 'BOTTOM', 'RIGHT'];

type Props<T extends React.ElementType> = React.PropsWithChildren<
  {
    as?: T;
    containerClassName?: string;
    className?: string;
    duration?: number;
    clockwise?: boolean;
  } & Omit<React.ComponentPropsWithoutRef<T>, 'as' | 'className'>
>;

/**
 * HoverBorderGradient (Aceternity UI pattern): a pill whose border is lit by a gradient that
 * circles the edge and turns into a blue glow on hover. Re-implemented with plain React + CSS
 * (no framer-motion dependency); the markup, classes and gradients follow the original.
 */
export function HoverBorderGradient<T extends React.ElementType = 'button'>({
  children,
  containerClassName = '',
  className = '',
  as,
  duration = 1,
  clockwise = true,
  ...props
}: Props<T>) {
  const Tag = (as || 'button') as React.ElementType;
  const [hovered, setHovered] = useState(false);
  const [direction, setDirection] = useState<Direction>('TOP');

  useEffect(() => {
    if (hovered) return undefined;
    const id = setInterval(() => {
      setDirection((current) => {
        const i = DIRECTIONS.indexOf(current);
        const next = clockwise ? (i - 1 + DIRECTIONS.length) % DIRECTIONS.length : (i + 1) % DIRECTIONS.length;
        return DIRECTIONS[next];
      });
    }, duration * 1000);
    return () => clearInterval(id);
  }, [hovered, duration, clockwise]);

  return (
    <Tag
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`relative flex h-min w-fit flex-col flex-nowrap content-center items-center justify-center gap-10 overflow-visible rounded-full border bg-black/20 decoration-clone p-px transition duration-500 hover:bg-black/10 dark:bg-white/20 ${containerClassName}`}
      {...props}
    >
      <div className={`z-10 w-auto rounded-[inherit] bg-black px-4 py-2 text-white ${className}`}>{children}</div>
      <div
        className="absolute inset-0 z-0 flex-none overflow-hidden rounded-[inherit]"
        style={{
          filter: 'blur(2px)',
          position: 'absolute',
          width: '100%',
          height: '100%',
          background: hovered ? `${HIGHLIGHT}, ${MOVING_MAP[direction]}` : MOVING_MAP[direction],
          transition: `background ${duration}s linear`,
        }}
      />
      <div className="absolute inset-[2px] z-[1] flex-none rounded-[100px] bg-black" />
    </Tag>
  );
}
