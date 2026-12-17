/*
 * Everyday words of English and German (and of a developer's prompts), lower case: a correction of one of them into
 * another is a rewording or grammar, never a mishearing (`./dictionaryLearn`), and a phrase of them alone is never
 * replaced by itself (`./dictionary`: "to do" must not become TODO in every sentence). Not a dictionary: the words a
 * person changes into one another while editing.
 */

const ENGLISH =
  "a about above actually add added after again against ago all almost already also always am an and another any anything anyway are around as ask asked at away back basically be because been before being below best better between both bug bugs but by call can cannot can't change changed check close code could day did didn't do does doesn't doing don't done down during each either else even ever every everything few file files find first five fix fixed for four from further get gets getting give go goes going gone good got great had has have having he hello her here hers hey hi him his how however i i'll i'm if in instead into is isn't it it's its itself just keep kind know last later least less let let's like line lines list little long look lot made make makes making many may maybe me might mine more most move much must my need needs never new next no none nor not nothing now of off often oh ok okay old on once one only open or other others our ours out over own page part please probably put quite ran rather read really remove removed right run runs said same say see seem set sets she should show since so some something sorry start started still stop such sure take test tests text than thank thanks that that's the their theirs them then there there's these they thing things think this those though three through time to too try two type uh um under until up update updated us use used user users value very view want wants was way we we're well were what what's when where whether which while who whole whom whose why will with without won't word words work would write wrote written yeah yes yet you you're your yours";

const GERMAN =
  "aber agent agenten alle allem allen aller alles als also am an ander andere anderen anderer anderes auch auf aus bei beim bin bis bist bitte da dabei dafür damit danke dann daran darauf darf darin darum das dass datei dateien dein deine deinem deinen deiner dem den denn der des dich die dies diese diesem diesen dieser dieses dir doch dort drei du durch eigentlich ein eine einem einen einer eines einfach er es etwa etwas euch euer eure fehler für gab ganz gar geben gehen geht gemacht genau gerade gern gibt gut hab habe haben hast hat hatte hatten hier hin hinter ich ihm ihn ihnen ihr ihre ihrem ihren ihrer im immer in ins irgendwie ist ja jede jedem jeden jeder jedes jetzt kann kannst kein keine keinem keinen keiner können könnte lass lassen liste mach mache machen macht mal man mehr mein meine meinem meinen meiner mich mir mit muss musst müssen nach name namen nein neu neue neuen nicht nichts noch nochmal nun nur ob oder ohne ordner problem probleme prüf prüfe schon schreib schreibe sehr sein seine seinem seinen seiner seite selbst sich sie sind so soll sollen sollte sondern sonst test teste text um und uns unser unsere unter viel viele vielleicht vom von vor war waren warum was weil weiter welche welchem welchen welcher welches wenn wer werden wert wie wieder will wir wird wirst wo wollen wurde wurden zeile zu zum zur zwei äh ähm über";

const COMMON: ReadonlySet<string> = new Set(`${ENGLISH} ${GERMAN}`.split(" "));

/** An everyday word (any case; curly apostrophes count as straight ones). */
export function isCommonWord(word: string): boolean {
  return COMMON.has(word.normalize("NFC").toLowerCase().replace(/’/g, "'"));
}

/** Every word of `phrase` is an everyday word. */
export function commonWordsOnly(phrase: string): boolean {
  const words = phrase.split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every(isCommonWord);
}
