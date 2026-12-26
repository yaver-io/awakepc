/** A drawing of the planned box: its front with the screen, and what plugs in. */
export default function BoxPicture() {
  const row = "flex items-baseline justify-between gap-4";
  return (
    <figure className="mx-auto w-full max-w-sm">
      <div className="rounded-[28px] border-b-8 border-[#c9bfae] bg-white p-5 text-[#1e1c19]">
        <div className="rounded-2xl bg-[#1e1c19] p-5 text-[#f6f2ea]">
          <p className="text-2xl font-semibold">PC is on</p>
          <div className="mt-5 grid gap-2 text-sm">
            <p className={row}><span className="opacity-75">Internet</span><span>SIM card</span></p>
            <p className={row}><span className="opacity-75">Power</span><span>Own battery</span></p>
            <p className={row}><span className="opacity-75">Connected</span><span>Nobody</span></p>
          </div>
        </div>
        <div className="mt-4 flex items-center justify-between px-1">
          <span className="text-sm font-semibold text-[#b8431a]">AwakePC Box</span>
          <span className="flex items-center gap-2 text-xs">Lock<span className="h-6 w-6 rounded-full bg-[#b8431a]" /></span>
        </div>
      </div>
      <figcaption className="tone-soft mt-4 text-center text-sm">Drawing of the planned box, not a photo.</figcaption>
    </figure>
  );
}
