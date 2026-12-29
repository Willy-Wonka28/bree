/**
 * Activity indicator: 12 short vertical bars arranged in a circle, fading in
 * turn (the classic iOS style), not a ring.
 */
export function BarSpinner({ size = 18, label }: { size?: number; label?: string }) {
  return (
    <span className="bar-spinner" style={{ width: size, height: size }} role="status" aria-label={label ?? "Loading"}>
      {Array.from({ length: 12 }, (_, i) => (
        <span key={i} style={{ transform: `rotate(${i * 30}deg)`, animationDelay: `${(i - 12) / 12}s` }} />
      ))}
    </span>
  );
}
