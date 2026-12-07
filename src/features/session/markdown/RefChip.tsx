import { Cpu, Film, ImageIcon, Lock, Paperclip } from "lucide-react";
import { useContext, useMemo, useState } from "react";
import { useCore } from "@/core";
import type { ImageRef } from "@/core/gen";
import { cn, Lightbox, LightboxTrigger } from "@/design";
import { SessionCtx } from "../context";
import { useImageSources } from "../lib/images";
import type { RefKind } from "./parse";

/*
 * omp's typed references in the agent's text (`$$IMG1$$`, omp ≥ 19.4): what the user attached or
 * named, drawn as chips as omp draws them. An image shows its thumbnail when TeleFlock has the
 * user's message carrying it; a secret shows only its number, never a value. Find searches the
 * reference as written (`rowTexts`), so a chip's label is chrome to it.
 */

const LOOK: Record<RefKind, { Icon: typeof Lock; label: string }> = {
  IMG: { Icon: ImageIcon, label: "Image" },
  VID: { Icon: Film, label: "Video" },
  ATT: { Icon: Paperclip, label: "Attachment" },
  MDL: { Icon: Cpu, label: "Model" },
  SEC: { Icon: Lock, label: "Secret" },
};

const CHIP = "mx-0.5 inline-flex max-w-full items-center gap-1 rounded-[6px] bg-ink/[0.06] px-1.5 py-[1px] align-baseline font-sans text-[0.86em] font-semibold text-ink-2 shadow-[inset_0_0_0_1px_var(--color-line)]";

/** One reference as a chip: `Image #1` (with its thumbnail when the session's messages carry it), `Secret #2`. */
export function RefChip({ kind, n }: { kind: RefKind; n: number }) {
  if (kind === "IMG") return <ImageChip n={n} />;
  const { Icon, label } = LOOK[kind];
  return (
    <span data-find-skip className={CHIP} title={`${label} #${n}`}>
      <Icon className="size-3 shrink-0 text-mute" aria-hidden />
      {label} #{n}
    </span>
  );
}

/**
 * omp's keyed placeholder of a secret in the agent's text (`$$GITHUBTOKEN_K3J9…:M$$`), drawn as omp
 * draws it: a lock and the friendly name it carries (else "secret"). The placeholder stands for the
 * value wherever the agent passes it to a tool; the tooltip shows it to copy, never the value.
 */
export function SecretChip({ token, name }: { token: string; name?: string }) {
  return (
    <span data-find-skip className={CHIP} title={`Secret: the agent passes ${token} and omp puts the value in its place`}>
      <Lock className="size-3 shrink-0 text-mute" aria-hidden />
      {name ?? "secret"}
    </span>
  );
}

/**
 * The image `$$IMG<n>$$` names: omp numbers the images of the user's messages across the session,
 * in order, apart from videos (`SessionAtomRefs`), so it is the `n`th of them. Unknown while older
 * rows are not loaded: counting only the loaded ones would show another image.
 */
function useSessionImage(n: number): ImageRef | undefined {
  const key = useContext(SessionCtx)?.key ?? "";
  return useCore((s) => {
    const sess = s.sessions[key];
    if (!sess || sess.hasMore) return undefined;
    let left = n;
    for (const id of sess.itemIds) {
      const it = sess.items[id];
      if (it?.kind !== "user") continue;
      for (const img of it.images) if (!img.mime.startsWith("video/") && --left === 0) return img;
    }
    return undefined;
  });
}

function ImageChip({ n }: { n: number }) {
  const image = useSessionImage(n);
  const images = useMemo(() => (image ? [image] : []), [image]);
  const [source] = useImageSources(images);
  const [open, setOpen] = useState<number | null>(null);
  const name = `Image #${n}`;
  if (source?.state !== "ready")
    return (
      <span data-find-skip className={CHIP} title={name}>
        <ImageIcon className="size-3 shrink-0 text-mute" aria-hidden />
        {name}
      </span>
    );
  return (
    <>
      <LightboxTrigger data-find-skip label={`Open ${name}`} onClick={() => setOpen(0)} className={cn(CHIP, "inline-flex py-0 pl-0.5")}>
        <img src={source.src} alt="" className="h-[1.35em] w-auto max-w-[3em] rounded-[4px] object-cover" />
        {name}
      </LightboxTrigger>
      <Lightbox images={[{ src: source.src, alt: name }]} index={open} onIndexChange={setOpen} />
    </>
  );
}
