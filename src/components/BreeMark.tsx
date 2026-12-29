export function BreeMark({ size = 28 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 28 28" className="bree-mark">
      <circle cx="14" cy="14" r="13" fill="#1F5BFF" />
      <path d="M8 17c2.5 3 9.5 3 12 0" stroke="#fff" strokeWidth="2.2" fill="none" strokeLinecap="round" />
      <circle cx="10.5" cy="11.5" r="1.6" fill="#fff" />
      <circle cx="17.5" cy="11.5" r="1.6" fill="#fff" />
    </svg>
  );
}
