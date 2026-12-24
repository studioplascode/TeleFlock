import { ImageIcon, RotateCw } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { core, linkProps, toApiError } from "@/core";
import type { PullRequest } from "@/core/gen";
import { Shimmer } from "@/design";
import { cachedImage, loadImage } from "@/features/session/lib/images";
import { imageBox, InlineImage, LinkedImageCtx } from "@/features/session/markdown/Figures";
import type { ImageNode } from "@/features/session/markdown/parse";

/** A picture is fetched once it is this close to the screen. */
const NEAR = "600px";
/** The box of a picture whose size the description doesn't give, while it loads. */
const UNKNOWN_BOX = { width: 176, height: 112 };

/** A picture that isn't shown here: its text, as a link to where it is. */
function PictureLink({ alt, href, onRetry }: { alt: string; href: string; onRetry?: () => void }) {
  const linked = useContext(LinkedImageCtx);
  const label = (
    <>
      <ImageIcon className="mr-1 inline size-3.5 align-[-2px]" aria-hidden />
      {alt || "Image"}
    </>
  );
  const link = linkProps(href);
  return (
    <>
      {linked || !link ? (
        <span>{label}</span>
      ) : (
        <a {...link} className="font-semibold text-accent-hi underline decoration-accent/40 underline-offset-2 hover:decoration-accent-hi">
          {label}
        </a>
      )}
      {onRetry && !linked && (
        <button type="button" onClick={onRetry} className="focus-ring relative ml-1.5 touch-hit rounded-xs text-2xs font-semibold text-mute hover:text-ink">
          <RotateCw className="mr-1 inline size-3 align-[-1px]" aria-hidden />
          Load again
        </button>
      )}
    </>
  );
}

/**
 * A picture of a pull request's description: read through the host's gh (glab) sign-in
 * (`pulls.image`, hosts ≥ 0.10.1) once it comes near the screen, in the box it will take, then as
 * any picture in Markdown (a tap opens the viewer). One the host doesn't hand out (kept elsewhere
 * than on the forge, an older host, no longer there) is a link.
 */
export function PullPicture({ hostId, setId, pr, image }: { hostId: string; setId: string; pr: Pick<PullRequest, "number" | "url">; image: ImageNode }) {
  // Markdown leaves the entities of an address; an `<img>`'s are resolved.
  const src = image.src.replaceAll("&amp;", "&");
  const key = `pulls:${hostId}\u0000${setId}\u0000${pr.number}\u0000${src}`;
  const [got, setGot] = useState<{ key: string; src?: string; retryable?: boolean }>();
  const box = useRef<HTMLSpanElement>(null);
  const here = got?.key === key ? got : undefined;
  const shown = here?.src ?? cachedImage(key);
  // GitLab names a project's uploads by path; any other path means nothing here.
  const absolute = /^https?:\/\//i.test(src);
  const asked = /^https:\/\//i.test(src) || src.startsWith("/uploads/");
  const wanted = asked && !shown && !here;
  useEffect(() => {
    const el = box.current;
    if (!wanted || !el) return;
    let alive = true;
    const near = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        near.disconnect();
        loadImage(key, () => core.host(hostId).call("pulls.image", { id: setId, number: pr.number, src }), "image/png").then(
          (data) => alive && setGot({ key, src: data }),
          (e: unknown) => alive && setGot({ key, retryable: toApiError(e).retryable }),
        );
      },
      { rootMargin: NEAR, scrollMargin: NEAR } as IntersectionObserverInit,
    );
    near.observe(el);
    return () => {
      alive = false;
      near.disconnect();
    };
  }, [wanted, key, hostId, setId, pr.number, src]);

  if (shown) return <InlineImage src={shown} alt={image.alt} width={image.width} />;
  if (!wanted) return <PictureLink alt={image.alt} href={absolute ? src : pr.url} onRetry={here?.retryable ? () => setGot(undefined) : undefined} />;
  return (
    <span
      ref={box}
      role="img"
      aria-label={image.alt || "Image"}
      aria-busy
      className="my-1 inline-grid max-w-full place-items-center rounded-md bg-bg-deep align-middle text-2xs text-mute-2 shadow-hairline"
      style={imageBox(image) ?? { ...UNKNOWN_BOX, ...(typeof image.width === "string" && { width: image.width }) }}
    >
      <Shimmer>Loading…</Shimmer>
    </span>
  );
}
