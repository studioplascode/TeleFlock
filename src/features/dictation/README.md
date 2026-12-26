# `features/dictation` — on-device dictation and Rambler

The app core's on-device speech recognition (`dictation.*`; docs/architecture.md §6.16) and Rambler, dictation
tidied into a prompt by a model on the host (`ai.complete` task `ramble`; §3.8, §6.10). The mic's sources live with
the composer: `useDictation` (`features/session/composer`) picks the app core's engine once a speech model is chosen,
else Android's recognizer or the Web Speech API; where neither is there (Linux's WebKitGTK window) the engine keeps the
mic, whose tap before a model is chosen says where to get one (`needsModel`); a session keeps its engine until it ends
(`engineInUse`).

On-device engine:
- `store.ts`: `useDictationModels`, the app core's `DictationState` (`dictation.models`, then every
  `AppEvent::Dictation`; `missing` when the core has none: `unsupported` from builds without the engine,
  `unknown_method` before 0.9.0; the Android app has the engine and says `supported` false with the reason where it
  can't run), the routing of `AppEvent::DictationSession` events to whoever started each session
  (`onDictationSession`), `chosenModel` and `newSessionId` (random: tabs sharing a devserver never collide).
- `deviceSession.ts`: `DeviceSession`, one listening session: events under the page's id, listened to before
  `dictation.start` is sent so none is lost; a stop or cancel while the start is on its way is sent once it answered.
- `models.ts`: what Settings shows and decides: the model **On this device** picks, the one that takes over after a
  delete (as the app core decides it), download percent, the languages the chosen model can be told and what it
  hears with the current choice (`heardLanguage`, tf-dictation's `Model::language_for` in TypeScript).
- `DictationSettings.tsx`: Settings → Dictation: what blocks the microphone when something does (`MicAccessRow`,
  below), System / On this device, the language, the microphone (listed when the page opens; a chosen one that isn't
  connected stays by name), the models (the recommended one and those that are here or on their way, the others behind
  "5 more"; size, languages, Recommended, "Slow for live dictation", what each is good at behind its "?"; download with
  progress, cancel, resume, Retry with the error; Use; delete with a confirm that names the takeover), then
  `<RamblerRows/>` and `<YourWordsRows/>`. A core without speech models gets one row that says what listens instead; one
  whose engine can't run here (`unavailable`, the Android app) says why. On a phone (`device` `phone`) the sizes
  are on the buttons, downloads of 300 MB or more get a Wi-Fi hint (`wifiHint`, `navigator.connection`), and Android
  picks the microphone.

Microphone blocked (§6.16 "Microphone access"): Windows' and macOS' privacy settings and Android's permission never ask
again once refused, and WebView2 (the Windows window's speech recognition) remembers its own Block for good.
- `micAccess.ts`: what to say and which button undoes it (`micBlock`, `refusedBlock` after a start refused with
  `permission`, `androidMicBlock`): "Windows blocks the microphone for TeleFlock." with **Open Windows settings**
  (`ms-settings:privacy-microphone`), macOS with **Open System Settings** (its Microphone pane), Android with **Open
  Android settings** (the app's info), the window's Block with **Allow the microphone**. The app core's engine only
  minds the system's setting (`scope` `engine`); the window's speech recognition minds both (`window`). Linux keeps no
  such setting: a device's refusal stays its error.
- `useMicAccess.ts`: reads it (`dictation.microphoneAccess`; the Android app asks the plugin's `microphone_permission`,
  which never prompts), runs the button (`dictation.openMicrophoneSettings`, `dictation.allowWindowMicrophone`, the
  plugin's `open_app_settings`) and checks again right after it and whenever the window comes back to the front
  (`focus`, `visibilitychange`), so the notice goes once the switch is on and the next tap listens, without a restart.
  `useMicBlockNotice` is a text box's notice after a refused tap; `useMicAccess` is Settings' row.
- `MicBlocked.tsx`: the notice above a text box (`useRamblerDictation`'s `panel`, so the session composer, Dispatch,
  the ask card and Quick answer all show it), with the button and Hide.

Rambler (the logic in `@/core/rambler`, `rambler.test.ts`; the call, `suggestRamble`, and its system prompt in
`@/core/ai`; the user message and what is taken from the answer in `@/core/ramblePrompt`: `ramblePrompt`,
`parseRamble`, and `parseRambleFixes`: the speech-recognition slips the model says it fixed, a `<fixes>` block after
the prompt, which the result carries as `fixes`, unchecked):
- `useRamblerDictation.tsx`: the hook every text box uses instead of `useDictation`. With Rambler off (Settings →
  Dictation) it is the plain dictation; on, it routes utterances to a `Rambler` session, which sends nothing while
  the person speaks (it only keeps the host's worker for the session's role warm: `ai.prewarm` at the start, then
  every minute). When the dictation ends (Stop, the engine ending it, the field closing) the session makes its one
  call over the whole transcript and waits as long as the model works on it; the box is filled once (one undoable
  edit), and the hook returns the `panel` to render above the box. **Use as dictated** / **Cancel** stop the call
  meanwhile (the words go in now, or nowhere until "Use as dictated" on the strip); the late rewrite is dropped.
- `rambleContext.ts`: what the model is told besides the transcript (docs/architecture.md §6.10 "What it is told"), for
  the box's target (`VocabTarget`): from the host the newest exchange of the agent's session or subagent, or Dispatch's
  repository in short (`session.dictationContext`, hosts ≥ 0.10.3; else the rows the app holds, a subagent's
  `session.subagentDigest`), a `/btw` conversation's own turns; from the app the agent's work, the question or plan that
  waits, the replies and follow-ups on offer, the vocabulary with fresh host words, the person's corrections and keeps,
  and what the box holds. Fetched when the mic goes on and off (`primeContext`), waited for 3 s at most; a box without a
  target gets the person's words and its draft (`wordsContext`). `ramblePrompt` bounds it: 10 000 characters in all.
- `DictatedField.tsx`: a field with the microphone for whatever isn't a composer, and `useFieldText`, whose send waits
  for the words still on their way.
- `RamblerCard.tsx`: the card while dictating (the transcript as heard, the words being heard in italics) and
  tidying (who tidies, what the call does, the time it has taken; **Use as dictated**, **Cancel**), the strip after
  the fill (**Use raw transcript** / **Undo**, or why the words were kept as dictated) and the one after a cancel;
  `tone="sun"` for the ask card's sunset background.
- `tidying.ts`: the tidying card's words (`tidyingStatus`: "Tidying with smol (gpt-6-luna:max) · thinking", and
  `elapsedClock`).
- `edit.ts`: `replaceRange` (an `insertText` edit on a focused box so Ctrl+Z works, else a draft write).

Flock vocabulary (docs/architecture.md §6.16 "Hotwords", §3.47):
- `vocabulary.ts`: the ranked words of a text box's target (`VocabTarget`: an agent, with the subagent, side
  conversation or question the words go to, or Dispatch's repository on its host): the person's own words first (Your words, below), the target's names, the host's files and identifiers
  (`session.vocabulary`, fetched while the box shows and kept 20 s; hosts before 0.10.0 are skipped for 10 min),
  terms typed lately on this device (`rememberTerms` on send), the flock's agent and host names and slash commands,
  by turns, at most 300 (`buildVocabulary`). The desktop engine gets `hotwordsOf` at `dictation.start` (Parakeet
  hotwords), Android `biasingOf` (`EXTRA_BIASING_STRINGS`, spoken words), Rambler all of it (`rambleContext.ts`,
  above); a box without a target gets the person's words alone (`wordsVocabulary`).
- `replacements.ts`: finds the vocabulary terms a Rambler rewrite holds where the transcript had other words, and the
  words that were said (`findReplacements` with the call's own vocabulary, `rambleTerms`), the slips it says it fixed
  that check out (`findFixes`: the transcript has the heard words, the rewrite the written term outside the
  vocabulary's marks, and `ramblerTeaches` takes the pair; `rambleReplacements` is both, in order), where the person's
  own words still are in a rewrite (`findYours`), puts them back (`revertAll`) and follows them through later edits
  (`followReplacements`).
- `ReplacementMarks.tsx` (`useReplacementMarks`, returned as `useRamblerDictation(…).marks`): a faint dotted
  underline under each replaced term (Rambler's terms and fixes, and the person's own words'), drawn in a second
  mirror of the text area next to the references' one (`useMirrorBox`, `Textarea`'s `backdrop`; the pointer handlers
  are merged with the references'). The pointer on one shows "Heard “…”. Click to put it back"; a mouse click puts
  it back (one edit, Ctrl+Z takes it back) and, while learning is on, Rambler keeps it as said next time (a keep) or,
  for one of the person's words, counts it against that word; one of Rambler's left as written can join Your words
  when the box is sent. A tap only places the caret (no hover on a phone to say what it would do; "Use raw transcript"
  swaps the whole fill).
  The fill with replacements is two edits, the words as said and then the terms over them, so one Ctrl+Z puts back
  what was said and a second one empties the fill. One-line fields (`DictatedField` without `multiline`, such as
  "Other…") are inputs: they get the vocabulary and the two-step fill (Ctrl+Z), no underline. On the ask card's sunset
  the underline is light (`tone`).

Your words (docs/architecture.md §6.16 "Your words"): the person's own dictionary on this device, learned from their
corrections of dictated text and from Rambler's replacements they sent as written, and added in Settings; every
source and Rambler on or off. Settings sync (§6.44), where it is on, shares it with all their other devices.
- `dictionary.ts`: the list (`tf.dictation.words` v1 in localStorage, checked on every read, at most 1 000 entries,
  `?demo` keeps its own) of words ("Rambla → Rambler", or a word alone; `rambler` on one Rambler alone taught, until
  the person's own correction or a save by hand makes it theirs) and keeps ("draft slots dot ts" stays as said,
  not `@src/core/draftSlots.ts`; a Rambler fix against one teaches nothing); when a word replaces by itself (`isAuto`:
  added by hand, or the same correction learned on two sends more often than put back; never a learned phrase of
  everyday words); the replacement step (`replaceWords`: whole words, any case, Unicode, the written word as written)
  that `useRamblerDictation` runs on every final and on the words being recognised; what leads the vocabulary
  (`wordsForVocabulary`) and Rambler's `<corrections>` (`wordsForRambler`); `useWords` for Settings and the hook.
- `dictionaryLearn.ts`: what a send teaches (`lessonOf`): each dictated stretch aligned word by word with the sent
  text (local alignment, so typing around and inside it is skipped), the differences of up to 6 words between
  common words, and `judge`: a mishearing (sounds alike, or written as a term) rather than a rewording, an addition,
  another form of a word, or a change of numbers, spacing, punctuation or case. Rambler's replacements the sent text
  still has as written where the stretch had them are `stayed`; `ramblerTeaches` says which of them, and of the slips
  Rambler reports, may teach: within the bounds, not a change of case alone, no file reference with a path
  (`@src/x.ts`: the repository's vocabulary brings it back there), and a mishearing by `judge`.
- `dictionaryLedger.ts`: what dictation put into each box (by draft key, in memory, bounded) and `lessonFor`, which
  the session composer, Dispatch and the answers of questions (`inbox/given.ts` `giveAnswer`) call when they send: learned
  once the send was delivered (the person's corrections, and Rambler's replacements sent as written, each pair once,
  none of a pair put back by typing or by its mark), one toast with Undo for a correction that now replaces by itself
  and for Rambler's new words.
- `dictionaryCommon.ts`: everyday English and German words (a correction between them is a rewording).
- `YourWords.tsx`: Settings → Dictation → Your words (after Rambler's rows): the list, newest first, with Replaces and
  Kept as said ("Fixed by Rambler once" on one Rambler taught), Add / Edit, Delete with Undo, Clear all behind a
  confirm, a find field past 8 entries, and the "Learn from corrections" switch (the person's and Rambler's).

Surfaces: session `Composer`, `DispatchComposer` (Rambler's context: the thread's repository, none for a chat),
and `DictatedField` for every other field: an answer in one's own words (`inbox/AnswerFields.tsx`: "Other…", a text
question, a card's note, in `AskCard` and `QuickAnswer`; `autoAnswer/DecidedForYou.tsx`, `beforeYouGo/AskSection.tsx`),
the box that messages a subagent (`SubagentViewer`) and the btw card's question and follow-up (`BtwPanel`); Rambler is
told that subagent's exchange, the session's, or the side conversation's own turns.
- `DictatedField.tsx`: a `Textarea` (`multiline`) or an `Input` with the mic beside the text (`mute`: none), Rambler's
  card or strip above and a recognizer's error with Open settings under it. The words being heard show after the text
  until they are in it, and typing meanwhile never takes them for typed. Esc stops the mic before it does anything else,
  a dialog around the field included. The hook lives in the field: one that closes, or whose question goes (keyed by its
  draft), ends the session, and what was said lands in its draft. `sent` stops the mic when an answer is on its way.
- `useFieldText` (same file): its card's send. `take(by, send)` stops the mic, waits for the words (`settle()`) and sends
  once, the last control pressed if several were (`held` is the one that spins); nothing goes when some words won't come,
  and `drop()` calls it off (another answer, the field closed). A tidying the person walked away from still goes.
- `voice.ts` (`createVoiceGate`, tested): who waits for whom. `settled(stop)` is true once the last word is in, false
  after Cancel, a recognizer that gave up, or a field that went away in the middle of a word.

Demo: `src/core/demo/dictation.ts` (`?demo`): the real catalog, downloads of a few seconds (progress, cancel, resume),
sessions that hear a canned English or German ramble; an Android user agent gets the Android app's answers
(Parakeet recommended with `navigator.deviceMemory` 8, else Canary); `?demo&engine=unavailable`: the engine can't
run here; `?demo&model=chosen`: the recommended model is installed and chosen from the start. The ramble says the
demo worktree's names as words ("draft slots dot ts", "dispatch composer"); the forge host answers
`session.vocabulary` (`src/core/demo/vocabulary.ts`) and the demo Rambler model spells them from the prompt's
`<vocabulary>` (`@src/core/draftSlots.ts`, `DispatchComposer`), so the fill shows both underlined. The ramble's
"Rambla" the demo model writes as Rambler and reports in `<fixes>` (unless a keep says otherwise), so it is underlined
too, and sending the fill adds "Rambla → Rambler" and "dispatch composer → DispatchComposer" to the demo's Your words
as Rambler's (the file path stays out). The forge host answers `session.dictationContext` too (its sessions, subagents
and waiting plans; a repository from `src/core/demo/repoDigest.ts`). studio-pc plays a host before 0.10.0
(`unknown_method`). `?demo&mic=denied`:
Windows blocks the microphone (macOS on a Mac user agent), with Parakeet chosen so a composer's mic is there: a tap
shows the notice, Settings shows the row, and Open Windows settings stands for turning the switch on there.
`?demo&mic=webview`: the window's own Block, lifted by Allow the microphone.

Lab: `scripts/lab/dictation/context.ts <lab>`, on a lab started with `scripts/lab/rambler/slow.sh <lab>`: a scratch
repository with an omp agent in it, then one Rambler call as the session composer makes it (through tf-devserver,
tf-hostd and omp to the Rambler lab's mock). It checks the host's vocabulary and newest exchange, the prompt's
`<target>`, `<conversation>`, `<vocabulary>` and transcript, that the mock got the whole prompt, and the `@path` rule on the result; the report is
`/tmp/tf-lab-<lab>/logs/context.json`. The mock (`scripts/lab/rambler/mock.ts`) writes the slips it knows ("Rambla",
"tea of host") as meant and lists them in a `<fixes>` block.

Tests: `bun test src/features/dictation src/core/demo/dictation.test.ts src/core/demo/vocabulary.test.ts src/features/session/composer/useDictation.test.ts src/core/rambler.test.ts src/core/ai.test.ts src/core/ramblePrompt.test.ts src/core/exchange.test.ts` (Your words: `dictionary.test.ts`, `dictionaryLearn.test.ts`, `dictionaryLedger.test.ts`).
