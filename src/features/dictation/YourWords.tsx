import { ArrowRight, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, useMemo, useState } from "react";
import { Badge, Button, cn, IconButton, Input, spring, Switch, toast } from "@/design";
import { SETTINGS } from "@/features/settings/catalog";
import { SettingRow } from "@/features/settings/parts";
import { SharedLine, useSettingsSync } from "@/features/settings/sync";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { commonWordsOnly } from "./dictionaryCommon";
import { entryKey, fold, forgetAllWords, forgetEntry, isAuto, restoreEntry, saveWord, setLearning, useWords, type WordEntry, type WordsEntry, wordProblem } from "./dictionary";

/** Rows shown at first; past this many entries a field finds one. */
const SHOWN = 8;
/** So many more at a time: a long list all at once holds a phone up for seconds. */
const MORE = 200;

/** What finding an entry looks in: both sides of a word, a keep's words and term. */
const findable = (e: WordsEntry) => fold(e.kind === "word" ? `${e.heard ?? ""} ${e.written}` : `${e.said} ${e.not}`);

/**
 * Settings → Dictation → Your words (docs/architecture.md §6.16 "Your words"): the person's own dictionary on this
 * device, newest first, each correction as "heard → written" with how it was learned (by them, or from Rambler's
 * fixes) and used, the ones written in as you speak marked Replaces, keeps as such; Add (written required, what
 * dictation writes now optional), Edit, Delete with Undo, Clear all behind a confirm, and the "Learn from corrections"
 * switch. Rows only; the section around them belongs to the Dictation settings.
 */
export function YourWordsRows() {
  const { learn, entries } = useWords();
  const synced = useSettingsSync((s) => s.on);
  /** The entry being edited (its key), "new" while adding, else null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [rows, setRows] = useState(SHOWN);
  const [query, setQuery] = useState("");
  const sorted = useMemo(() => [...entries].sort((a, b) => b.at - a.at), [entries]);
  const many = sorted.length > SHOWN;
  const q = many ? fold(query) : "";
  const found = q ? sorted.filter((e) => findable(e).includes(q)) : sorted;
  const shown = found.slice(0, q ? Math.max(rows, MORE) : rows);
  const left = found.length - shown.length;
  const replacing = entries.filter(isAuto).length;

  const clear = async () => {
    const n = entries.length;
    const ok = await confirmAction({
      title: "Clear all your words?",
      body: `The ${n === 1 ? "entry" : `${n} entries`} ${synced ? "your devices" : "this device"} learned or you added ${n === 1 ? "goes" : "go"}${synced ? ", from your other devices too" : ""}. Dictation keeps the flock's own words, and learns yours again from your corrections and Rambler's fixes${learn ? "" : " once learning is on"}.`,
      confirmLabel: "Clear all",
      danger: true,
    });
    if (ok) {
      forgetAllWords();
      setEditing(null);
      setRows(SHOWN);
      setQuery("");
    }
  };

  return (
    <>
      <SettingRow
        id="yourWords"
        about={
          <>
            {SETTINGS.yourWords.about}
            <SharedLine />
          </>
        }
        help={<p>They help the speech recognition and Rambler spell them. One marked Replaces is written in for what was heard, as you speak.</p>}
      >
        <Button size="sm" variant="secondary" icon={<Plus />} aria-expanded={editing === "new"} onClick={() => setEditing(editing === "new" ? null : "new")}>
          Add
        </Button>
      </SettingRow>
      {editing === "new" && <WordForm onDone={() => setEditing(null)} />}
      {entries.length === 0 ? (
        editing !== "new" && (
          <p className="py-2.5 text-xs text-mute-2" data-your-words="empty">
            {learn
              ? "Nothing yet. Fix a dictated word before you send it, or send a word Rambler fixed, and it shows up here; the second time, dictation writes it for you."
              : "Nothing yet. Add a word, or turn on learning below."}
          </p>
        )
      ) : (
        <div data-your-words="list">
          {many && (
            <div className="pt-1 pb-2">
              <Input
                leading={<Search />}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query) {
                    e.preventDefault();
                    e.stopPropagation();
                    setQuery("");
                  }
                }}
                placeholder={`Find among ${sorted.length}`}
                aria-label="Find a word"
                type="search"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                boxClassName="h-9 w-64 max-md:w-full"
              />
            </div>
          )}
          {q && found.length === 0 && <p className="py-2.5 text-xs text-mute-2">None of your words has “{query.trim()}”.</p>}
          <ul className="flex flex-col divide-y divide-line">
            <AnimatePresence initial={false}>
              {shown.map((e) => {
                const key = entryKey(e);
                return editing === key && e.kind === "word" ? (
                  <li key={key}>
                    <WordForm entry={e} onDone={() => setEditing(null)} />
                  </li>
                ) : (
                  <EntryRow key={key} entry={e} onEdit={e.kind === "word" ? () => setEditing(key) : undefined} />
                );
              })}
            </AnimatePresence>
          </ul>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2 pb-2.5 text-2xs text-mute">
            <span>
              {entries.length === 1 ? "1 entry" : `${entries.length} entries`}
              {replacing > 0 && ` · ${replacing} written in as you speak`}
            </span>
            {many && (left > 0 || !q) && (
              <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setRows(left > 0 ? shown.length + MORE : SHOWN)}>
                {left === 0 ? "Show fewer" : left > MORE ? `Show ${MORE} more` : `Show all ${found.length}`}
              </Button>
            )}
            <Button size="sm" variant="ghost" className="ml-auto h-7 px-2 text-mute hover:text-error" onClick={() => void clear()}>
              Clear all
            </Button>
          </div>
        </div>
      )}
      <SettingRow id="learnWords" help={<p>Sending a word Rambler fixed, and putting back one it replaced, are remembered too.</p>}>
        <Switch checked={learn} onCheckedChange={setLearning} label="Learn from corrections" />
      </SettingRow>
    </>
  );
}

/** How a word came to be (added by hand, corrected, or from Rambler's fixes alone) and what it does, in a few words. */
function wordNote(e: WordEntry): string {
  const times = e.learned === 1 ? "once" : `${e.learned}×`;
  const how = [
    e.manual ? "Added by you" : e.rambler ? `Fixed by Rambler ${times}` : `Corrected ${times}`,
    e.used > 0 && `written ${e.used === 1 ? "once" : `${e.used}×`}`,
    e.reverted > 0 && `put back ${e.reverted === 1 ? "once" : `${e.reverted}×`}`,
  ].filter(Boolean);
  const next = isAuto(e)
    ? null
    : !e.heard
      ? "helps dictation spell it"
      : e.manual
        ? "edit and save it to write it in again"
        : commonWordsOnly(e.heard)
          ? "everyday words: never written in by itself"
          : e.learned - e.reverted === 1
            ? "once more and dictation writes it for you"
            : null;
  return [...how, next].filter(Boolean).join(" · ");
}

const rowMotion = {
  layout: true,
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, x: 24, transition: { duration: 0.15 } },
  transition: spring.smooth,
} as const;

function EntryRow({ entry, onEdit }: { entry: WordsEntry; onEdit: (() => void) | undefined }) {
  const name = entry.kind === "word" ? (entry.heard ? `${entry.heard} → ${entry.written}` : entry.written) : `the keep of ${entry.said}`;
  const remove = () => {
    forgetEntry(entryKey(entry));
    toast({ title: `Forgot ${entry.kind === "word" ? `“${name}”` : `keeping “${entry.said}”`}`, action: { label: "Undo", onClick: () => restoreEntry(entry) }, duration: 6_000 });
  };
  return (
    <motion.li {...rowMotion} className="flex items-center gap-3 py-2.5" data-entry={entry.kind}>
      <div className="min-w-0 flex-1">
        {entry.kind === "word" ? (
          <>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm">
              {entry.heard && (
                <>
                  <span className="text-mute [overflow-wrap:anywhere]">{entry.heard}</span>
                  <ArrowRight aria-label="written as" className="size-3.5 shrink-0 text-mute-2" />
                </>
              )}
              <span className="font-bold text-ink [overflow-wrap:anywhere]">{entry.written}</span>
              {isAuto(entry) && (
                <Badge tone="accent" className="ml-0.5" title="Written in for what dictation heard, as you speak">
                  Replaces
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-2xs text-mute">{wordNote(entry)}</p>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm">
              <span className="font-bold text-ink [overflow-wrap:anywhere]">{entry.said}</span>
              <Badge className="ml-0.5" title="You put this back where Rambler had written a term: Rambler keeps it as said">
                Kept as said
              </Badge>
            </div>
            <p className="mt-0.5 text-2xs text-mute [overflow-wrap:anywhere]">
              Rambler doesn't write <span className="font-mono text-ink-2">{entry.not}</span> for it
            </p>
          </>
        )}
      </div>
      <div className="flex shrink-0 touch-hit-cluster gap-0.5">
        {onEdit && (
          <IconButton label={`Edit ${name}`} size="sm" onClick={onEdit}>
            <Pencil />
          </IconButton>
        )}
        <IconButton label={entry.kind === "word" ? `Delete ${name}` : `Forget ${name}`} size="sm" variant="ghost" onClick={remove}>
          <Trash2 />
        </IconButton>
      </div>
    </motion.li>
  );
}

/** Add a word, or edit `entry`: what dictation writes now (optional) and how to write it. */
function WordForm({ entry, onDone }: { entry?: WordEntry; onDone(): void }) {
  const [heard, setHeard] = useState(entry?.heard ?? "");
  const [written, setWritten] = useState(entry?.written ?? "");
  const [tried, setTried] = useState(false);
  const problem = wordProblem(written, heard);
  const save = () => {
    setTried(true);
    if (problem) return;
    if (saveWord(written, heard, entry ? entryKey(entry) : undefined)) onDone();
  };
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDone();
    }
  };
  const field = { autoCapitalize: "none", autoCorrect: "off", autoComplete: "off", spellCheck: false, onKeyDown: keys } as const;
  return (
    <div className="py-3 max-md:py-2.5" data-your-words="form">
      <div className="flex flex-wrap items-end gap-x-2 gap-y-2">
        <label className="flex min-w-0 flex-1 basis-44 flex-col gap-1">
          <span className="text-2xs font-bold text-mute">Heard as (optional)</span>
          <Input {...field} autoFocus value={heard} placeholder="Rambla" aria-describedby="tf-your-words-hint" onChange={(e) => setHeard(e.target.value)} />
        </label>
        <ArrowRight aria-hidden className="mb-3 size-4 shrink-0 text-mute-2 max-sm:hidden" />
        <label className="flex min-w-0 flex-1 basis-44 flex-col gap-1">
          <span className="text-2xs font-bold text-mute">Write as</span>
          <Input {...field} value={written} placeholder="Rambler" invalid={tried && problem !== null} aria-describedby="tf-your-words-hint" onChange={(e) => setWritten(e.target.value)} />
        </label>
        <div className="flex shrink-0 gap-2 max-md:w-full max-md:justify-end">
          <Button variant="ghost" onClick={onDone}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!written.trim()} onClick={save}>
            {entry ? "Save" : "Add"}
          </Button>
        </div>
      </div>
      <p id="tf-your-words-hint" className={cn("mt-1.5 text-2xs", tried && problem ? "font-semibold text-error" : "text-mute")}>
        {tried && problem
          ? problem
          : heard.trim()
            ? "Dictation writes it this way whenever it hears that, with any speech recognition, and Rambler is told."
            : "Without what it is heard as, the word helps the speech recognition and Rambler spell it."}
      </p>
    </div>
  );
}
