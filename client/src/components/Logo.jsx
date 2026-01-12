import React, { useState } from "react";

export default function Logo({ height = 64, className, alt = "Coffee-Ko Logo" }) {
  const src = import.meta.env.VITE_LOGO_URL || "/assets/coffee-ko-logo.png";
  const [errored, setErrored] = useState(false);

  if (errored) {
    return (
      <svg
        width={height}
        height={height}
        viewBox="0 0 64 64"
        className={className}
        aria-label={alt}
      >
        <defs>
          <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6f4e37" />
            <stop offset="100%" stopColor="#3b2f2f" />
          </linearGradient>
        </defs>
        <rect x="10" y="22" rx="8" ry="8" width="36" height="26" fill="#ffffff" stroke="#1f2937" strokeWidth="2" />
        <rect x="12" y="24" rx="6" ry="6" width="32" height="22" fill="url(#g)" />
        <path d="M46 28 h8 a6 6 0 0 1 0 12 h-8" fill="none" stroke="#1f2937" strokeWidth="2" />
        <path d="M22 16 c0 -4 8 -4 8 0 c0 -6 10 -6 10 0" fill="none" stroke="#6b7280" strokeWidth="2" />
        <text x="32" y="60" textAnchor="middle" fontSize="10" fill="#1f2937">Coffee-Ko</text>
      </svg>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      style={{ height }}
      className={className}
      onError={() => setErrored(true)}
    />
  );
}