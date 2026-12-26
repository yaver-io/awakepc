/** The AwakePC mark and name. The shape is the same as in brand/make_icons.py. */
export default function Logo() {
  return (
    <span className="flex items-center gap-2.5">
      <svg viewBox="0 0 512 512" aria-hidden className="h-9 w-9">
        <rect width="512" height="512" rx="115" fill="#b8431a" />
        <g fill="#f6f2ea" transform="translate(87.6 87.6) scale(3.368)"><path fillRule="evenodd" d="M19 12H81A11 11 0 0 1 92 23V61A11 11 0 0 1 81 72H19A11 11 0 0 1 8 61V23A11 11 0 0 1 19 12ZM33 58A17 17 0 0 1 67 58ZM47.75 24A2.25 2.25 0 0 1 52.25 24L52.25 31A2.25 2.25 0 0 1 47.75 31ZM27.91 34.09A2.25 2.25 0 0 1 31.09 30.91L36.09 35.91A2.25 2.25 0 0 1 32.91 39.09ZM68.91 30.91A2.25 2.25 0 0 1 72.09 34.09L67.09 39.09A2.25 2.25 0 0 1 63.91 35.91ZM35 80H65A4 4 0 0 1 65 88H35A4 4 0 0 1 35 80Z" /></g>
      </svg>
      <span className="text-xl font-bold tracking-tight text-surface-50">AwakePC</span>
    </span>
  );
}
