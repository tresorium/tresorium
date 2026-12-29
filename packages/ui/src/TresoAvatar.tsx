import * as React from "react";

export const TRESO_POSES = [
  "calm",
  "wave",
  "happy",
  "thinking",
  "pointing",
  "in-shell",
] as const;

export type TresoPose = (typeof TRESO_POSES)[number];
export type TresoAvatarSize = 32 | 48 | 64 | 72 | 96 | 128;

export interface TresoAvatarProps {
  readonly pose: TresoPose;
  readonly size?: TresoAvatarSize;
  readonly alt?: string;
  readonly decorative?: boolean;
  readonly breathing?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

const SIZE_CLASS_BY_PX: Record<TresoAvatarSize, string> = {
  32: "tr-treso-32",
  48: "tr-treso-48",
  64: "tr-treso-64",
  72: "tr-treso-72",
  96: "tr-treso-96",
  128: "tr-treso-128",
};

/**
 * 6-pose Treso companion avatar with 180ms opacity crossfade stack.
 * CSP-clean: zero inline styles, serves self-hosted /brand/treso/*.{webp,png}.
 * Lazily mounts each pose on first demand so initial page loads fetch only 1 asset.
 */
export function TresoAvatar({
  pose,
  size = 64,
  alt = "Treso",
  decorative = false,
  breathing = false,
  className = "",
  testId,
}: TresoAvatarProps): React.JSX.Element {
  const [mountedPoses, setMountedPoses] = React.useState<readonly TresoPose[]>(
    () => [pose],
  );

  React.useEffect(() => {
    setMountedPoses((prev) => (prev.includes(pose) ? prev : [...prev, pose]));
  }, [pose]);

  const sizeClass = SIZE_CLASS_BY_PX[size];

  return (
    <span
      data-testid={testId}
      data-pose={pose}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : alt}
      aria-hidden={decorative ? "true" : undefined}
      className={`tr-treso-avatar ${sizeClass} ${breathing ? "tr-treso-breathing" : ""} ${className}`}
    >
      {mountedPoses.map((p) => (
        <picture key={p}>
          <source srcSet={`/brand/treso/${p}.webp`} type="image/webp" />
          <img
            src={`/brand/treso/${p}.png`}
            alt=""
            width={size}
            height={size}
            decoding="async"
            loading="eager"
            draggable={false}
            data-pose-layer={p}
            data-active={p === pose ? "true" : "false"}
            className="tr-treso-pose-img"
          />
        </picture>
      ))}
    </span>
  );
}
