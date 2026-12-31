// Text handling for the keyword search that stands in when vectors cannot be used.
// Persian text is written with more than one code for the same letter: queries and stored text are normalized alike.

/**
 * Arabic yeh and kaf become the Persian ones; the zero-width non-joiner becomes a space. Position by position, for
 * PostgreSQL's `translate(column, PERSIAN_FROM, PERSIAN_TO)`.
 */
export const PERSIAN_FROM = "\u064A\u0643\u200C";
export const PERSIAN_TO = "\u06CC\u06A9 ";

export const normalize = (text: string) =>
  Array.from(text.normalize("NFC"), (character) => {
    const at = PERSIAN_FROM.indexOf(character);
    return at === -1 ? character : PERSIAN_TO[at];
  })
    .join("")
    .toLowerCase();

export const words = (text: string): string[] => normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];

const STOPWORDS = new Set(
  [
    "a an and are about for from how in is it of on or our that the there this to we what which where who with do does",
    "project projects system one any me my can have has",
    "و در به از که را با برای این آن است کدام پروژه پروژه‌ها ها های ما من یک تا هم می شود چه آیا داریم دارد مربوط سیستم",
  ]
    .join(" ")
    .split(" ")
    .flatMap(words),
);

/** The words of a query that are worth searching for. */
export const searchTerms = (query: string) => [
  ...new Set(words(query).filter((word) => word.length > 1 && !STOPWORDS.has(word))),
];
