/**
 * Bree's wordmark: "Bree" with both e's tilted 30 degrees, the way Google
 * tilts its e. The site uses this everywhere the name stands as a logo.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={`wordmark${className ? ` ${className}` : ""}`} aria-label="Bree">
      <span aria-hidden="true">Br</span>
      <span aria-hidden="true" className="tilt">
        e
      </span>
      <span aria-hidden="true" className="tilt">
        e
      </span>
    </span>
  );
}
