"use client";

import { useRef, useState } from "react";

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}

/**
 * Click-to-play demo. The white play control and the time badge sit on the
 * video pixels, so they stay white and black in both themes.
 */
export function DemoPlayer({
  src,
  overlay,
  playLabel,
  posterAt = 0
}: {
  src: string;
  overlay: string;
  playLabel: string;
  posterAt?: number;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const retried = useRef(false);
  const playingRef = useRef(false);
  const [started, setStarted] = useState(false);
  const [clock, setClock] = useState("");

  function retryOnce() {
    const video = videoRef.current;
    if (!video || retried.current) return;
    retried.current = true;
    video.load();
  }

  function parkPoster(video: HTMLVideoElement) {
    if (playingRef.current) return;
    if (posterAt > 0 && posterAt < video.duration && video.currentTime < 0.25) {
      video.currentTime = posterAt;
    }
  }

  function play() {
    const video = videoRef.current;
    if (!video) return;
    playingRef.current = true;
    setStarted(true);
    void video.play();
  }

  return (
    <div className="relative overflow-hidden rounded-2xl border border-parchment/10 bg-black shadow-sm">
      <video
        ref={videoRef}
        src={src}
        playsInline
        preload="metadata"
        controls={started}
        className="aspect-video w-full bg-black object-cover"
        onLoadedMetadata={(event) => setClock(formatClock(event.currentTarget.duration))}
        onLoadedData={(event) => parkPoster(event.currentTarget)}
        onError={retryOnce}
        onEnded={() => {
          playingRef.current = false;
          setStarted(false);
          const video = videoRef.current;
          if (!video) return;
          video.currentTime = posterAt > 0 && posterAt < video.duration ? posterAt : 0;
        }}
      />
      {!started && (
        <button
          type="button"
          onClick={play}
          aria-label={playLabel}
          className="absolute inset-0 flex items-center justify-center text-left"
        >
          <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent px-5 pb-5 pr-16 pt-16">
            <span className="block max-w-[16rem] text-lg font-semibold leading-snug text-white sm:text-xl">
              {overlay}
            </span>
          </span>
          <span className="relative z-10 flex h-14 w-14 items-center justify-center rounded-full bg-white text-[#102433] shadow-lg">
            <svg viewBox="0 0 24 24" className="ml-1 h-6 w-6" aria-hidden>
              <path d="M8 5v14l12-7z" fill="currentColor" />
            </svg>
          </span>
          {clock ? (
            <span className="absolute bottom-3 right-3 z-10 rounded bg-black/70 px-1.5 py-0.5 text-xs font-medium text-white">
              {clock}
            </span>
          ) : null}
        </button>
      )}
    </div>
  );
}
