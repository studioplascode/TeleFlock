import { createContext, memo, type ReactNode, useContext, useState } from "react";
import { linkProps } from "@/core";
import { Caret, cn } from "@/design";
import { PreviewButton } from "@/features/preview";
import { SessionCtx } from "../context";
import { lruMemo } from "../lib/lru";
import { CodeBlock } from "./CodeBlock";
import { DisplayMath, InlineImage, InlineMath, LinkedImageCtx, MermaidFigure, SvgFigure } from "./Figures";
import { type Block, definedTags, type ImageNode, type Inline, localhostPort, type Panel, parseBlocks, parseInline, streamingShown, type TreeNode } from "./parse";
import { RefChip, SecretChip } from "./RefChip";
import { RefsText } from "@/features/refs/ForgeChip";
import { Callout, Cards, Columns, FileTree, Fold, Section, Stats, StepMarkText, Steps, TabGroup, TagPill, type TreeItem } from "./Rich";

const parseBlocksCached = lruMemo(300, parseBlocks);

/** The inline tags the text defines as link references (`definedTags`): there `[INFERENCE]` stays text. */
const DefinedTagsCtx = createContext("");

/** `data:` image sources the renderer will show: nothing else is fetched on the author's say-so. */
const SHOWN_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i;

/** How `![alt](src)` sources become shown ones (see `MarkdownProps.imageSrc`). */
const ImageSrcCtx = createContext<((src: string) => string | undefined) | undefined>(undefined);
/** Who draws the text's pictures instead (see `MarkdownProps.image`). */
const ImageCtx = createContext<((image: ImageNode) => ReactNode) | undefined>(undefined);

export interface MarkdownProps {
  text: string;
  /** Shows the glowing caret at the end of the last block. */
  streaming?: boolean;
  className?: string;
  /**
   * Maps an image's source (a relative path, say) to what is shown, or undefined to show its alt
   * text (an `<img>`: the tag as written). Only `data:image/*` results are shown; without this,
   * only such sources are.
   */
  imageSrc?: (src: string) => string | undefined;
  /** Draws every picture of the text itself (a pull request's description fetches its own); a stable function. */
  image?: (image: ImageNode) => ReactNode;
}

/** How long a streamed chunk keeps its own fade-in span before it settles into plain text. */
const FRESH_MS = 700;
const MAX_FRESH = 10;
const NO_FRESH: FreshChunk[] = [];

interface FreshChunk {
  key: number;
  len: number;
  at: number;
}

/**
 * Tracks the trailing chunks appended while streaming, so each one can fade in on its own
 * (`.tf-token`). Derived during render from the previous text, like `StreamText`.
 */
function useFreshChunks(text: string, streaming: boolean): FreshChunk[] {
  const [s, setS] = useState<{ source: string; chunks: FreshChunk[]; next: number }>({ source: text, chunks: NO_FRESH, next: 0 });
  if (text !== s.source) {
    if (streaming && text.startsWith(s.source)) {
      const now = performance.now();
      const chunks = [...s.chunks.filter((c) => now - c.at < FRESH_MS), { key: s.next, len: text.length - s.source.length, at: now }].slice(-MAX_FRESH);
      setS({ source: text, chunks, next: s.next + 1 });
    } else {
      setS({ source: text, chunks: NO_FRESH, next: s.next + 1 });
    }
  }
  return streaming ? s.chunks : NO_FRESH;
}

/**
 * Wraps the trailing characters of an inline tree in `fresh` nodes, newest chunk last. Counts
 * visible characters, so markdown syntax at the tail shifts the boundary by a glyph at most.
 */
function markFresh(nodes: Inline[], chunks: FreshChunk[]): Inline[] {
  if (chunks.length === 0) return nodes;
  const queue = chunks.map((c) => ({ key: c.key, len: c.len })).reverse();
  const walk = (list: Inline[]): Inline[] => {
    const out: Inline[] = [];
    let i = list.length - 1;
    for (; i >= 0 && queue.length > 0; i--) {
      const n = list[i]!;
      if (n.t === "text") {
        let rest = n.v;
        const parts: Inline[] = [];
        while (rest.length > 0 && queue.length > 0) {
          const c = queue[0]!;
          const take = Math.min(c.len, rest.length);
          parts.unshift({ t: "fresh", key: c.key, v: rest.slice(rest.length - take) });
          rest = rest.slice(0, rest.length - take);
          c.len -= take;
          if (c.len === 0) queue.shift();
        }
        if (rest) parts.unshift({ t: "text", v: rest });
        out.unshift(...parts);
      } else if (n.t === "strong" || n.t === "em" || n.t === "del" || n.t === "mark" || n.t === "link") {
        out.unshift({ ...n, c: walk(n.c) });
      } else {
        // Inline code, references (`$$IMG1$$`), secret placeholders, tags and breaks are atomic: consume their width without splitting them.
        let w = n.t === "code" ? n.v.length : n.t === "ref" ? String(n.n).length + 7 : n.t === "secret" ? n.token.length : n.t === "tag" ? n.raw.length : 1;
        while (w > 0 && queue.length > 0) {
          const c = queue[0]!;
          const take = Math.min(c.len, w);
          c.len -= take;
          w -= take;
          if (c.len === 0) queue.shift();
        }
        out.unshift(n);
      }
    }
    return [...list.slice(0, i + 1), ...out];
  };
  return walk(nodes);
}

/**
 * Markdown for assistant text, plan reviews and tool markdown views. Blocks are memoised by
 * their source, so while streaming only the last (growing) block re-renders; its newest chunks
 * fade in from omp purple behind the caret.
 */
export function Markdown({ text, streaming = false, className, imageSrc, image }: MarkdownProps) {
  // While the text streams, a last line that may still turn into a rich block's opener or closer waits for its end.
  const shown = streaming ? streamingShown(text) : text;
  const blocks = parseBlocksCached(shown);
  const fresh = useFreshChunks(shown, streaming);
  return (
    <ImageCtx value={image}>
      <ImageSrcCtx value={imageSrc}>
        <DefinedTagsCtx value={definedTags(text)}>
          <div className={cn("tf-md min-w-0 text-[13.5px] leading-[1.62] text-ink-2 max-md:leading-[1.55]", className)}>
            {blocks.map((b, i) => {
              const last = streaming && i === blocks.length - 1;
              return <BlockView key={i} block={b} src={b.src} tail={last ? <Caret /> : null} fresh={last ? fresh : NO_FRESH} />;
            })}
            {streaming && blocks.length === 0 && <Caret />}
          </div>
        </DefinedTagsCtx>
      </ImageSrcCtx>
    </ImageCtx>
  );
}

/** `lead`: what a paragraph starts with (a step's mark as copied text); other blocks have no place for it. */
const BlockView = memo(
  function BlockView({ block, tail, fresh, lead }: { block: Block; src: string; tail: ReactNode; fresh: FreshChunk[]; lead?: ReactNode }) {
    return renderBlock(block, tail, fresh, lead);
  },
  (a, b) =>
    a.src === b.src &&
    a.tail === b.tail &&
    a.fresh === b.fresh &&
    a.lead === b.lead &&
    a.block.t === b.block.t &&
    (!("open" in a.block) || !("open" in b.block) || a.block.open === b.block.open),
);

/**
 * Blocks inside a container, the caret and the newest chunks on the last one (the caret alone when it has
 * none yet); `lead` starts the first one when it is a paragraph, else stands before them.
 */
function Blocks({ blocks, tail, fresh, lead }: { blocks: Block[]; tail: ReactNode; fresh: FreshChunk[]; lead?: ReactNode }) {
  const own = blocks[0]?.t === "p" ? undefined : lead;
  return (
    <>
      {own}
      {blocks.length === 0
        ? tail
        : blocks.map((c, i) => {
            const last = i === blocks.length - 1;
            return <BlockView key={i} block={c} src={c.src} tail={last ? tail : null} fresh={last ? fresh : NO_FRESH} lead={i === 0 && !own ? lead : undefined} />;
          })}
    </>
  );
}

/** What a folded body or a tab holds, as written: what Find's query is looked for in to open it. */
const sourceOf = (blocks: Block[]): string => blocks.map((b) => b.src).join("\n");

/** A rich block's title (inline Markdown), null for none. */
const titleView = (title: string): ReactNode => (title ? <Inlines nodes={parseInline(title)} /> : null);

/** Tree nodes as drawn, the caret after the last one written (the last node's last descendant). */
function treeItems(nodes: TreeNode[], tail: ReactNode): TreeItem[] {
  return nodes.map((n, i) => {
    const end = i === nodes.length - 1 ? tail : null;
    const childTail = n.children.length > 0 ? end : null;
    const ownTail = n.children.length > 0 ? null : end;
    return {
      label: (
        <>
          <Inlines nodes={parseInline(n.label)} />
          {n.blocks.length === 0 && ownTail}
        </>
      ),
      dir: n.dir,
      body: n.blocks.length > 0 ? <Blocks blocks={n.blocks} tail={ownTail} fresh={NO_FRESH} /> : null,
      children: treeItems(n.children, childTail),
    };
  });
}

function renderBlock(b: Block, tail: ReactNode, fresh: FreshChunk[] = NO_FRESH, lead?: ReactNode): ReactNode {
  switch (b.t) {
    case "p":
      return (
        <p className="my-2 first:mt-0 last:mb-0 [overflow-wrap:anywhere] max-md:my-1.5">
          {lead}
          <Inlines nodes={markFresh(parseInline(b.text), fresh)} />
          {tail}
        </p>
      );
    case "h": {
      const size = b.level <= 1 ? "text-xl max-md:text-lg" : b.level === 2 ? "text-lg max-md:text-md" : b.level === 3 ? "text-md" : "text-base";
      return (
        <div role="heading" aria-level={b.level} className={cn("mt-4 mb-1.5 font-display font-bold tracking-tight text-ink first:mt-0 max-md:mt-3 max-md:mb-1", size)}>
          <Inlines nodes={markFresh(parseInline(b.text), fresh)} />
          {tail}
        </div>
      );
    }
    case "hr":
      return <hr className="my-4 border-0 border-t border-line-2 max-md:my-3" />;
    case "code": {
      const lang = b.lang?.toLowerCase();
      // A fence is drawn once it is closed, never per streamed token.
      if (!b.open && b.code.trim()) {
        if (lang === "mermaid" || lang === "mmd") return <MermaidFigure code={b.code} />;
        if (lang === "svg") return <SvgFigure code={b.code} />;
        if (lang === "math") return <DisplayMath tex={b.code} />;
      }
      return <CodeBlock code={b.code} lang={b.lang} open={b.open} tail={tail} />;
    }
    case "math":
      return b.open ? <CodeBlock code={b.tex} lang="math" open tail={tail} /> : <DisplayMath tex={b.tex} />;
    case "quote":
      return (
        <blockquote className="my-2 border-l-2 border-accent/50 pl-3 text-mute max-md:my-1.5 max-md:pl-2.5">
          <Blocks blocks={b.blocks} tail={tail} fresh={fresh} />
        </blockquote>
      );
    case "callout":
      return (
        <Callout kind={b.kind} title={titleView(b.title)}>
          {b.blocks.length > 0 || tail ? <Blocks blocks={b.blocks} tail={tail} fresh={fresh} /> : null}
        </Callout>
      );
    case "fold":
      return (
        <Fold title={titleView(b.title) ?? "Details"} expanded={b.expanded} writing={!b.closed && tail != null} find={sourceOf(b.blocks)}>
          {() => <Blocks blocks={b.blocks} tail={tail} fresh={fresh} />}
        </Fold>
      );
    case "group": {
      const title = titleView(b.title);
      const last = b.panels.length - 1;
      const body = (p: Panel, i: number) => <Blocks blocks={p.blocks} tail={i === last ? tail : null} fresh={i === last ? fresh : NO_FRESH} />;
      if (b.kind === "tabs") {
        return (
          <TabGroup
            title={title}
            labels={b.panels.map((p, i) => titleView(p.title) ?? `Tab ${i + 1}`)}
            finds={b.panels.map((p) => sourceOf(p.blocks))}
            writing={!b.closed && tail != null}
            panel={(i) => body(b.panels[i]!, i)}
          />
        );
      }
      const panels = b.panels.map((p, i) => ({ head: titleView(p.title), body: body(p, i) }));
      return b.kind === "columns" ? <Columns title={title} panels={panels} /> : <Cards title={title} panels={panels} />;
    }
    case "div":
      return (
        <Section title={titleView(b.title)}>
          <Blocks blocks={b.blocks} tail={tail} fresh={fresh} />
        </Section>
      );
    case "steps": {
      const last = b.items.length - 1;
      return (
        <Steps
          start={b.start}
          steps={b.items.map((s, i) => ({
            status: s.status,
            body: <Blocks blocks={s.blocks} tail={i === last ? tail : null} fresh={i === last ? fresh : NO_FRESH} lead={<StepMarkText status={s.status} />} />,
          }))}
        />
      );
    }
    case "stats":
      return (
        <Stats
          tiles={b.tiles.map((s) => ({
            value: <Inlines nodes={parseInline(s.value)} />,
            before: s.before !== undefined ? <Inlines nodes={parseInline(s.before)} /> : undefined,
            label: titleView(s.label),
            delta: s.delta,
          }))}
          tail={tail}
        />
      );
    case "tree":
      return <FileTree items={treeItems(b.nodes, tail)} />;
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag start={b.ordered ? b.start : undefined} className={cn("my-2 space-y-1 pl-5 max-md:my-1.5 max-md:space-y-0.5 max-md:pl-4", b.ordered ? "list-decimal marker:text-mute" : "list-disc marker:text-accent/80")}>
          {b.items.map((item, i) => (
            <li key={i} className={cn("pl-0.5", item.task && "-ml-5 flex list-none items-start gap-2 max-md:-ml-4")}>
              {item.task && (
                <span
                  aria-label={item.checked ? "done" : "open"}
                  className={cn(
                    "mt-[3px] grid size-4 shrink-0 place-items-center rounded-[5px] text-[10px]",
                    item.checked ? "bg-done/20 text-done" : "shadow-[inset_0_0_0_1.5px_var(--color-mute-2)]",
                  )}
                >
                  {item.checked && "✓"}
                </span>
              )}
              <div className="min-w-0 [&>p]:my-0">
                {item.blocks.map((c, j) => {
                  const last = i === b.items.length - 1 && j === item.blocks.length - 1;
                  return <BlockView key={j} block={c} src={c.src} tail={last ? tail : null} fresh={last ? fresh : NO_FRESH} />;
                })}
              </div>
            </li>
          ))}
        </Tag>
      );
    }
    case "table":
      return (
        <div className="my-3 overflow-x-auto overscroll-x-contain rounded-md well max-md:my-2">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                {b.head.map((h, i) => (
                  <th key={i} style={{ textAlign: b.align[i] }} className="border-b border-line-2 px-3 py-1.5 text-left font-bold text-ink max-md:px-2 max-md:py-1">
                    <Inlines nodes={parseInline(h)} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, i) => (
                <tr key={i} className="odd:bg-ink/[0.015]">
                  {b.head.map((_, j) => (
                    <td key={j} style={{ textAlign: b.align[j] }} className="border-b border-line px-3 py-1.5 align-top max-md:px-2 max-md:py-1">
                      <Inlines nodes={parseInline(r[j] ?? "")} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {tail}
        </div>
      );
  }
}

export function Inlines({ nodes }: { nodes: Inline[] }) {
  const session = useContext(SessionCtx);
  const defined = useContext(DefinedTagsCtx);
  // A chunk split around inline code yields two fresh pieces in one parent: suffix repeats.
  const seen = new Set<number>();
  return (
    <>
      {nodes.map((n, i) => {
        switch (n.t) {
          case "text":
            // `#12` / `!7`: chips once they resolve in the session's repository (features/refs), same metrics as the text.
            return /[#!][1-9]/.test(n.v) ? <RefsText key={i} text={n.v} /> : n.v;
          case "fresh": {
            const key = seen.has(n.key) ? `f${n.key}.${i}` : `f${n.key}`;
            seen.add(n.key);
            return (
              <span key={key} className="tf-token">
                {n.v}
              </span>
            );
          }
          case "code":
            return (
              <code key={i} className="rounded-[6px] bg-ink/[0.07] px-[5px] py-[1px] font-mono text-[0.88em] text-accent-ink shadow-[inset_0_0_0_1px_var(--color-line)]">
                {n.v}
              </code>
            );
          case "strong":
            return (
              <strong key={i} className="font-extrabold text-ink">
                <Inlines nodes={n.c} />
              </strong>
            );
          case "em":
            return (
              <em key={i}>
                <Inlines nodes={n.c} />
              </em>
            );
          case "del":
            return (
              <del key={i} className="text-mute">
                <Inlines nodes={n.c} />
              </del>
            );
          case "mark":
            return (
              <mark key={i} className="rounded-[4px] bg-[var(--md-mark,color-mix(in_srgb,var(--color-warn)_32%,transparent))] px-0.5 text-current [box-decoration-break:clone]">
                <Inlines nodes={n.c} />
              </mark>
            );
          case "link": {
            const link = linkProps(n.href);
            // Non-http(s) targets (javascript:, file:, custom handlers, relative paths) stay inert text.
            if (!link) return <Inlines key={i} nodes={n.c} />;
            const port = session ? localhostPort(link.href) : undefined;
            const text = <Inlines nodes={n.c} />;
            return (
              <span key={i}>
                <a {...link} className="font-semibold text-accent-hi underline decoration-accent/40 underline-offset-2 hover:decoration-accent-hi">
                  {n.c.some((c) => c.t === "image") ? <LinkedImageCtx value>{text}</LinkedImageCtx> : text}
                </a>
                {port != null && session && <PreviewButton hostId={session.hostId} port={port} className="mx-1 align-middle" />}
              </span>
            );
          }
          case "br":
            return <br key={i} />;
          case "math":
            return n.display ? <DisplayMath key={i} tex={n.tex} /> : <InlineMath key={i} tex={n.tex} />;
          case "image":
            return <MarkdownImage key={i} image={n} />;
          case "ref":
            return <RefChip key={i} kind={n.kind} n={n.n} />;
          case "secret":
            return <SecretChip key={i} token={n.token} name={n.name} />;
          case "tag":
            // A link reference of the tag's name makes it that reference (TeleFlock shows those as written).
            return defined.split(" ").includes(n.name) ? n.raw : <TagPill key={i} raw={n.raw} />;
        }
      })}
    </>
  );
}

function MarkdownImage({ image }: { image: ImageNode }) {
  const draw = useContext(ImageCtx);
  const resolve = useContext(ImageSrcCtx);
  if (draw) return draw(image);
  const { alt, src, width, raw } = image;
  const shown = resolve ? resolve(src) : src;
  return shown && SHOWN_IMAGE.test(shown) ? <InlineImage src={shown} alt={alt} width={width} /> : (raw ?? alt);
}
