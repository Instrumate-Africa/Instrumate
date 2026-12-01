// src/components/SignShowcase.tsx
//
// Closing section for the Home page: copy on the left, a live signing avatar on the right.
//
// Performance / scroll notes
//  - The avatar (and three.js with it) is code-split with React.lazy and only mounted once the
//    section is within ~one screen of the viewport, so it never competes with page scrolling.
//  - Only `opacity` and `transform` are animated, so scrolling stays on the compositor.
//  - One reveal sequence per page view (text, then card); nothing re-triggers on scroll back.
//  - `prefers-reduced-motion` turns the reveal and the squiggle draw off.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';
import type { MpFrame } from '../demo/RPMThreeMpPose';

const SignAvatar = lazy(() => import('./SignAvatar'));

// Demo clip played in the card. Lives in /public. Replace with any MediaPipe JSON (array of frames).
const DEMO_ANIMATION_URL = '/ALWAYS_final_flatfingers_close.json';
const  CARD_BG = '#2D1A4A';   // same deep purple as the "Translate" card and the Enter button

export default function SignShowcase() {
  const navigate    = useNavigate();
  const sectionRef  = useRef<HTMLElement>(null);
  const [revealed, setRevealed] = useState(false);   // text + card fade in
  const [mountAvatar, setMountAvatar] = useState(false);   // WebGL starts loading
  const [animation, setAnimation] = useState<{ animation_data: MpFrame[] } | null>(null);

  // reveal when the section is ~15% visible; start loading the avatar a screen earlier
  useEffect(() => {
    const el = sectionRef.current;
    if (!el) return;

    const early = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) { setMountAvatar(true); early.disconnect(); }
    }, { rootMargin: '100% 0px' });

    const visible = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) { setRevealed(true); visible.disconnect(); }
    }, { threshold: 0.15 });

    early.observe(el);
    visible.observe(el);
    return () => { early.disconnect(); visible.disconnect(); };
  }, []);

  // fetch the demo clip only when the avatar is about to mount
  useEffect(() => {
    if (!mountAvatar) return;
    const ctrl = new AbortController();
    fetch(DEMO_ANIMATION_URL, { signal: ctrl.signal })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((json) => {
        const frames: MpFrame[] = Array.isArray(json) ? json : json?.animation_data;
        if (Array.isArray(frames) && frames.length > 0) setAnimation({ animation_data: frames });
      })
      .catch((err) => { if (err.name !== 'AbortError') console.warn('Demo animation unavailable:', err); });
    return () => ctrl.abort();
  }, [mountAvatar]);

  return (
    <section
      ref={sectionRef}
      className={`sv-section max-w-7xl mx-auto px-6 mt-48 ${revealed ? 'is-in' : ''}`}
      aria-labelledby="sv-heading"
    >
      <style>
        {`
          .sv-reveal {
            opacity: 0;
            transform: translate3d(0, 24px, 0);
            transition: opacity 900ms cubic-bezier(.22,1,.36,1), transform 900ms cubic-bezier(.22,1,.36,1);
            transition-delay: var(--sv-delay, 0ms);
          }
          .sv-card {
            opacity: 0;
            transform: translate3d(0, 40px, 0) scale(.97);
            transition: opacity 1100ms cubic-bezier(.22,1,.36,1), transform 1100ms cubic-bezier(.22,1,.36,1);
            transition-delay: 220ms;
          }
          .sv-section.is-in .sv-reveal,
          .sv-section.is-in .sv-card { opacity: 1; transform: none; }

          .sv-squiggle path {
            stroke-dasharray: 1;
            stroke-dashoffset: 1;
            transition: stroke-dashoffset 1100ms cubic-bezier(.65,0,.35,1) 700ms;
          }
          .sv-section.is-in .sv-squiggle path { stroke-dashoffset: 0; }

          @keyframes sv-spin { to { transform: rotate(360deg); } }

          @media (prefers-reduced-motion: reduce) {
            .sv-reveal, .sv-card { opacity: 1; transform: none; transition: none; }
            .sv-squiggle path { stroke-dashoffset: 0; transition: none; }
          }
          @media (prefers-reduced-motion: no-preference) {
            html { scroll-behavior: smooth; }
          }
        `}
      </style>

      <div className="flex flex-col lg:flex-row items-center gap-16 lg:gap-24">

        {/* Left: copy */}
        <div className="flex-1 space-y-8 w-full">
          <h2
            id="sv-heading"
            className="sv-reveal text-5xl md:text-6xl font-[800] text-[#2D1A4A] leading-[1.1] tracking-tight"
          >
            Type a sentence.<br />
            Watch it sign in{' '}
            <span className="relative inline-block text-[#5E3BEE] italic">
              KSL
              <svg
                className="sv-squiggle absolute -bottom-3 left-0 w-full h-4"
                viewBox="0 0 100 10"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path
                  d="M0,7 Q25,0 50,7 T100,7"
                  pathLength={1}
                  stroke="#F59E0B"
                  strokeWidth="4"
                  fill="transparent"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            .
          </h2>

          <p
            className="sv-reveal text-xl text-[#514B5C] max-w-lg leading-relaxed font-light"
            style={{ ['--sv-delay' as string]: '120ms' }}
          >
            Our AI turns English text into Kenyan Sign Language, performed by a 3D avatar
            you can rotate, zoom and replay. Every sign is built from real KSL movement data,
            so learners see the hands, face and body together.
          </p>

          <div className="sv-reveal flex flex-wrap items-center gap-6" style={{ ['--sv-delay' as string]: '240ms' }}>
            <button
              onClick={() => navigate('/translation')}
              className="group flex items-center gap-4 px-10 py-5 bg-white border-2 border-[#2D1A4A] rounded-full font-bold text-[#2D1A4A] hover:bg-[#2D1A4A] hover:text-white transition-colors shadow-xl focus:outline-none focus-visible:ring-4 focus-visible:ring-[#5E3BEE]/40"
            >
              Try the translator
              <span className="w-10 h-10 bg-[#5E3BEE] rounded-full flex items-center justify-center text-white group-hover:bg-white group-hover:text-[#5E3BEE] transition-all transform group-hover:rotate-45">
                <ArrowUpRight size={20} />
              </span>
            </button>
          </div>
        </div>

        {/* Right: avatar card */}
        <div className="flex-1 w-full max-w-2xl">
          <div
            className="sv-card relative aspect-[16/11] rounded-[3rem] overflow-hidden border border-white/10 shadow-[0_30px_60px_rgba(45,26,74,0.25)]"
            style={{ background: CARD_BG }}
            role="img"
            aria-label="3D avatar signing in Kenyan Sign Language"
          >
            {mountAvatar && (
              <Suspense fallback={<CardLoader />}>
                <SignAvatar animationData={animation} background={CARD_BG} minimal />
              </Suspense>
            )}

            {/* live badge, same language as the hero chip */}
            <div className="absolute left-5 top-5 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white/10 border border-white/15 backdrop-blur-sm pointer-events-none">
              <span className="flex h-2 w-2 rounded-full bg-green-400 animate-pulse" />
              <span className="text-white/80 font-bold text-[10px] tracking-[0.2em] uppercase">Live KSL avatar</span>
            </div>
          </div>
        </div>

      </div>
    </section>
  );
}

function CardLoader() {
  return (
    <div className="absolute inset-0 flex items-center justify-center">
      <svg width="36" height="36" viewBox="0 0 40 40" style={{ animation: 'sv-spin 1s linear infinite' }} aria-hidden="true">
        <circle cx="20" cy="20" r="16" fill="none" stroke="#8ab4f8" strokeWidth="3" strokeDasharray="60 40" />
      </svg>
    </div>
  );
}